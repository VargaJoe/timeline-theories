import { acknowledgeNativeCommands, applyNativeCommands, nativeCoverPayload, nativeRequest, nativeSnapshots } from './nativeApi';
import type { NativeApplyResult, NativeCommand, NativeCoverPayload, NativeSnapshot } from './nativeApi';
import { singleChoice } from './contentValues';
import { metadataDiff, suggestedMetadata } from '../domain/content.mjs';
import { assertOperations, captureOperationContext } from './sensenet';
import { resizeImageToDefault } from './mediaLibraryService';
import type { MediaItem } from './mediaLibraryService';

export type MetadataSelection = { Id: number; scanned?: (id: number) => NativeSnapshot | undefined };

// Rate limiting interfaces
export interface RateLimitInfo {
  isLimited: boolean;
  retryAfter?: number; // seconds to wait
  remaining?: number;
  resetTime?: Date;
  source: DataSourceType;
}

export interface ApiError extends Error {
  status?: number;
  rateLimitInfo?: RateLimitInfo;
}

export interface MetadataSource { url: string; note: string; confidence: number; }
export interface MetadataProposal extends Record<string, unknown> { fields: Record<string, unknown>; sources: MetadataSource[]; }

export interface MediaUpdateData {
  title?: string;
  year?: number;
  description?: string;
  coverImageUrl?: string;
  releaseDate?: string;
  author?: string;
  publisher?: string;
  runtime?: number;
  genres?: string[];
  source?: string; // Which source was used for the data
  sources?: MetadataSource[];
  _binaryCoverImageUploaded?: boolean; // Internal flag for binary upload
}

type PreviewMedia = Pick<MediaItem, 'Id' | 'Type' | 'DisplayName' | 'Description' | 'Title' | 'Subtitle' | 'Year' | 'MediaType' | 'ExternalLinks' | 'CoverImageUrl' | 'Author' | 'Publisher' | 'PublicationYear' | 'ReleaseDate'> & { CoverImageBin?: unknown; HasSelectedCover?: boolean };

export interface MediaUpdateResult {
  mediaItem: PreviewMedia;
  updateData: MediaUpdateData | null;
  error?: string;
  hasChanges: boolean;
  proposal?: MetadataProposal;
  expectedRevision?: string;
  overwrite?: boolean;
  binaryCoverUrl?: string;
  binaryCover?: NativeCoverPayload;
}

export interface UpdateOptions {
  updateTitles: boolean;
  updateDescriptions: boolean;
  updateCoverImages: boolean;
  onlyMissing: boolean; // true = only update empty fields, false = overwrite all
  bookSources?: ('openlibrary' | 'googlebooks')[];
  preferredSources: DataSourceType[]; // Order of preferred sources
}

// Supported data sources
export const DataSource = {
  IMDB: 'imdb',
  TVDB: 'tvdb', 
  WIKIDATA: 'wikidata',
  TVMAZE: 'tvmaze',
  TMDB: 'tmdb',
  TRAKT: 'trakt',
  OMDB: 'omdb'
} as const;

export type DataSourceType = typeof DataSource[keyof typeof DataSource];

// Interface for enhanced progress reporting with API status
export interface BulkUpdateProgress {
  current: number;
  total: number;
  currentItem: string;
  apiStatus?: {
    source: string;
    status: 'active' | 'rate-limited' | 'failed';
    message?: string;
    retryAfter?: number;
  };
}

// Type for enhanced progress callback
export type ProgressCallback = (progress: BulkUpdateProgress) => void;

export class MediaUpdateService {
  private static rateLimitState: Map<DataSourceType, RateLimitInfo> = new Map();

  /** Preference, identity validation, fallback and bounded retry run on the gateway. */
  static async fetchUpdateData(mediaItem: PreviewMedia, options?: UpdateOptions, scanned?: NativeSnapshot): Promise<MediaUpdateData | null> {
    try {
      const data = await nativeRequest<MediaUpdateData | null>('/api/v1/providers/media/lookup', {
        method: 'POST',
        body: JSON.stringify({
          mediaItem: { Id: mediaItem.Id },
          baseline: scanned && { VersionId: scanned.VersionId, ModificationDate: scanned.ModificationDate },
          preferredSources: options?.preferredSources, bookSources: options?.bookSources,
        }),
      });
      if (data?.source) this.rateLimitState.delete(data.source.toLowerCase().split(' ')[0] as DataSourceType);
      return data;
    } catch (error) {
      const apiError = error as ApiError & { source?: DataSourceType; retryAfter?: number };
      if (apiError.status === 429 && apiError.source) {
        const retryAfter = apiError.retryAfter ?? 1;
        const info: RateLimitInfo = {
          isLimited: true, source: apiError.source, retryAfter,
          resetTime: new Date(Date.now() + retryAfter * 1000),
        };
        this.rateLimitState.set(info.source, info);
        apiError.rateLimitInfo = info;
      }
      throw error;
    }
  }
  private static metadataSources(data: MediaUpdateData): MetadataSource[] {
    if (data.sources?.length) return data.sources.map(source => ({ ...source }));
    const source = data.source?.toLowerCase().split(' ')[0];
    const legacyUrls: Record<string, string> = {
      omdb: 'https://www.omdbapi.com/', imdb: 'https://www.imdb.com/',
      tmdb: 'https://www.themoviedb.org/', trakt: 'https://trakt.tv/',
    };
    if (!source || !legacyUrls[source]) throw new Error('The metadata provider did not include a source and uncertainty note');
    return [{ url: legacyUrls[source], confidence: 0.5, note: 'Legacy provider result. The adapter did not include a target URL and this metadata has not been independently verified.' }];
  }

  /** The browser and gateway use the same missing-only and protected-field rules. */
  static analyzeChanges(mediaItem: PreviewMedia, updateData: MediaUpdateData, options: UpdateOptions & { coverImageMode?: 'url' | 'binary' }): MediaUpdateData | null {
    const selected = suggestedMetadata(mediaItem, updateData, options);
    if (!Object.keys(selected).length) return null;
    const type = mediaItem.Type || (mediaItem.MediaType === 'book' ? 'BookMediaItem' : 'MediaItem');
    const result = metadataDiff({ ...mediaItem, Type: type }, { fields: selected, sources: this.metadataSources(updateData) }, { overwrite: !options.onlyMissing });
    const fields = Object.fromEntries(result.diff.map(change => [change.field, change.after]));
    const binaryConversion = options.coverImageMode === 'binary' && Object.hasOwn(result.fields, 'CoverImageUrl');
    if (!result.diff.length && !binaryConversion) return null;
    return {
      ...(typeof fields.DisplayName === 'string' ? { title: fields.DisplayName } : {}),
      ...(typeof fields.Description === 'string' ? { description: fields.Description } : {}),
      ...(typeof fields.Year === 'number' ? { year: fields.Year } : {}),
      ...(typeof fields.PublicationYear === 'number' ? { year: fields.PublicationYear } : {}),
      ...(typeof fields.Author === 'string' ? { author: fields.Author } : {}),
      ...(typeof fields.Publisher === 'string' ? { publisher: fields.Publisher } : {}),
      ...(typeof fields.ReleaseDate === 'string' ? { releaseDate: fields.ReleaseDate.slice(0, 10) } : {}),
      ...(typeof fields.CoverImageUrl === 'string' || binaryConversion ? { coverImageUrl: updateData.coverImageUrl } : {}),
      source: updateData.source,
      sources: result.sources as MetadataSource[],
    };
  }

  /** Check the entire batch before the first provider request, including preview. */
  static async processBulkUpdate(
    mediaItems: MetadataSelection[],
    options: UpdateOptions & { coverImageMode?: 'url' | 'binary' },
    onProgress?: ProgressCallback,
    isPreview: boolean = true
  ): Promise<MediaUpdateResult[]> {
    const checkContext = captureOperationContext();
    const ids = [...new Set(mediaItems.map(item => item.Id))];
    const selectedOptions = { ...options, preferredSources: [...options.preferredSources] };
    const operations = ids.flatMap(target => [
      { target, action: 'update' as const },
      ...(selectedOptions.updateCoverImages && selectedOptions.coverImageMode === 'binary' ? [{ target, action: 'upload' as const }] : []),
    ]);
    // The data quality report already read this revision. The direct lookup
    // checks Edit on the server. Keep batch and binary upload preflights.
    const scanned = isPreview && mediaItems.length === 1 ? mediaItems[0].scanned?.(ids[0]) : undefined;
    if (scanned && (scanned.Id !== ids[0] || !scanned.revision)) throw new Error('Refresh the data quality report.');
    if (!scanned || operations.length > 1) await assertOperations(operations);
    checkContext();
    const snapshots = scanned ? [scanned] : await nativeSnapshots(ids, { includeImages: false });
    checkContext();
    const results: MediaUpdateResult[] = [];
    // The preview and the approved command must describe the same CMS values.
    for (const [index, snapshot] of snapshots.entries()) {
      checkContext();
      if (snapshot.Type !== 'MediaItem' && snapshot.Type !== 'BookMediaItem') throw new Error('Expected a media item for the preview.');
      const mediaItem: PreviewMedia = {
        Id: snapshot.Id, Type: snapshot.Type, DisplayName: String(snapshot.DisplayName ?? snapshot.Name),
        Description: String(snapshot.Description ?? ''), Year: typeof snapshot.Year === 'number' ? snapshot.Year : snapshot.Year === null ? 0 : undefined,
        Title: typeof snapshot.Title === 'string' ? snapshot.Title : undefined,
        Subtitle: typeof snapshot.Subtitle === 'string' ? snapshot.Subtitle : undefined,
        ExternalLinks: typeof snapshot.ExternalLinks === 'string' ? snapshot.ExternalLinks : undefined,
        Author: typeof snapshot.Author === 'string' ? snapshot.Author : undefined,
        Publisher: typeof snapshot.Publisher === 'string' ? snapshot.Publisher : undefined,
        PublicationYear: typeof snapshot.PublicationYear === 'number' ? snapshot.PublicationYear : undefined,
        ReleaseDate: typeof snapshot.ReleaseDate === 'string' ? snapshot.ReleaseDate : undefined,
        CoverImageBin: snapshot.CoverImageBin, HasSelectedCover: snapshot.HasSelectedCover === true,
        CoverImageUrl: typeof snapshot.CoverImageUrl === 'string' ? snapshot.CoverImageUrl : undefined,
        MediaType: singleChoice(snapshot.MediaType as string | string[]) || 'other',
      };
      const progress: BulkUpdateProgress = { current: index + 1, total: snapshots.length, currentItem: mediaItem.DisplayName || 'Unknown' };
      onProgress?.(progress);
      try {
        const updateData = await this.fetchUpdateData(mediaItem, selectedOptions, scanned);
        checkContext();
        if (!updateData) { results.push({ mediaItem, updateData: null, hasChanges: false, error: 'No data found' }); continue; }
        if (updateData.source) {
          progress.apiStatus = { source: updateData.source, status: 'active', message: `Successfully fetched from ${updateData.source}` };
          onProgress?.(progress);
        }
        const changes = this.analyzeChanges(mediaItem, updateData, selectedOptions);
        if (!changes) { results.push({ mediaItem, updateData: null, hasChanges: false }); continue; }
        const fields = suggestedMetadata(mediaItem, changes, selectedOptions);
        const binaryCoverUrl = selectedOptions.coverImageMode === 'binary' ? changes.coverImageUrl : undefined;
        const binaryCover = binaryCoverUrl ? await nativeCoverPayload(await resizeImageToDefault(binaryCoverUrl), 'cover.jpg') : undefined;
        checkContext();
        if (binaryCoverUrl) fields.CoverImageUrl = '';
        results.push({
          mediaItem, updateData: changes, hasChanges: true,
          expectedRevision: snapshot.revision, overwrite: !selectedOptions.onlyMissing,
          proposal: { fields, sources: changes.sources! }, binaryCoverUrl, binaryCover,
        });
      } catch (error) {
        checkContext();
        const apiError = error as ApiError;
        progress.apiStatus = {
          source: 'API', status: apiError.status === 429 ? 'rate-limited' : 'failed',
          message: error instanceof Error ? error.message : 'Metadata request failed',
          retryAfter: apiError.rateLimitInfo?.retryAfter,
        };
        onProgress?.(progress);
        results.push({ mediaItem, updateData: null, error: progress.apiStatus.message, hasChanges: false });
      }
    }
    if (isPreview) return results;
    const approved = results.filter(result => result.hasChanges);
    const applied = await this.applyApprovedUpdates(approved, onProgress);
    const finalById = new Map(applied.map(result => [result.mediaItem.Id, result]));
    return results.map(result => finalById.get(result.mediaItem.Id) || result);
  }

  /** Apply exactly the reviewed proposal. Provider metadata is never fetched again here. */
  static async applyApprovedUpdates(results: MediaUpdateResult[], onProgress?: ProgressCallback): Promise<MediaUpdateResult[]> {
    const checkContext = captureOperationContext();
    const approved = results.filter(result => result.hasChanges).map(result => ({
      ...result, mediaItem: { ...result.mediaItem },
      proposal: result.proposal ? structuredClone(result.proposal) : undefined,
      updateData: result.updateData ? structuredClone(result.updateData) : null,
      binaryCover: result.binaryCover ? structuredClone(result.binaryCover) : undefined,
    }));
    if (!approved.length) return [];
    for (const result of approved) {
      if (!result.proposal || !result.expectedRevision) throw new Error('Metadata has no reviewed proposal and revision; generate a new preview');
      if (result.binaryCoverUrl && !result.binaryCover) throw new Error('The binary cover has no reviewed image bytes; generate a new preview');
      const type = result.mediaItem.Type || (result.mediaItem.MediaType === 'book' ? 'BookMediaItem' : 'MediaItem');
      metadataDiff({ ...result.mediaItem, Type: type }, result.proposal, { overwrite: result.overwrite === true });
    }
    await assertOperations(approved.flatMap(result => [
      { target: result.mediaItem.Id, action: 'update' as const },
      ...(result.binaryCoverUrl ? [{ target: result.mediaItem.Id, action: 'upload' as const }] : []),
    ]));
    checkContext();
    const commands: NativeCommand[] = [];
    for (const [index, result] of approved.entries()) {
      checkContext();
      onProgress?.({ current: index + 1, total: approved.length, currentItem: result.mediaItem.DisplayName });
      const cover = result.binaryCover;
      checkContext();
      commands.push({ action: 'metadata', targetId: result.mediaItem.Id, expectedRevision: result.expectedRevision,
        proposal: result.proposal, overwrite: result.overwrite === true, ...(cover ? { cover } : {}) });
    }
    let receipt: NativeApplyResult;
    try { receipt = await applyNativeCommands(commands, checkContext); }
    catch (error) {
      const partial = (error as { applyResult?: NativeApplyResult }).applyResult;
      if (!partial) throw error;
      receipt = partial;
    }
    checkContext();
    const completedIds = new Set(receipt.completed.map(item => item.result.id));
    const message = typeof receipt.error === 'string' ? receipt.error : receipt.error?.message || 'Metadata was not applied';
    const finalResults = approved.map(result => completedIds.has(result.mediaItem.Id) ? {
      ...result, error: undefined, updateData: result.updateData ? { ...result.updateData, ...(result.binaryCoverUrl ? { _binaryCoverImageUploaded: true } : {}) } : null,
    } : { ...result, hasChanges: false, error: message });
    if (receipt.ok) acknowledgeNativeCommands(commands);
    return finalResults;
  }
  static getRateLimitStatus(): Map<DataSourceType, RateLimitInfo> {
    return new Map(this.rateLimitState);
  }
}
