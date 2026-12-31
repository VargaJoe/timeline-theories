import { BOOK_CONTENT_TYPE, MEDIA_ITEM_CONTENT_TYPE, TIMELINE_CONTENT_TYPE, TIMELINE_ENTRY_CONTENT_TYPE } from '../contentTypes';
import { safeName } from '../domain/content.mjs';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { singleChoice } from './contentValues';
import { captureOperationContext, reader } from './displayRepository';
import { readPresentations } from './cardReader';
import type { TimelineEntry, MediaItemRef } from './timelineEntryService';
import type { Timeline } from './timelineService';

const pageSize = 100;
type CmsContent = { Id: number; Name: string; Path: string; Type: string; DisplayName: string } & Record<string, unknown>;
type Media = CmsContent & Pick<MediaItemRef, 'CoverImageBin' | 'ReleaseDate' | 'PublicationYear'> & { Year?: number; MediaType?: string | string[] };
type Entry = CmsContent & {
  MediaItem?: Media | Media[] | null;
  Position: number;
  ChronologicalDate?: string;
  ReleaseOrderPosition?: number;
  ArcGroup?: string;
  IsOptional?: boolean;
  Notes?: string;
};
export type TimelineHeader = CmsContent & { CoverImageUrl?: string; Description?: string; CreationDate?: string; SortOrder?: string | string[]; TimelineType?: string | string[] };

export async function readTimeline(name: string, signal: AbortSignal): Promise<Timeline> {
  const path = `${timelinesPath}/${safeName(name)}`;
  signal.throwIfAborted();
  const { d } = await reader.load<TimelineHeader>({
    idOrPath: path,
    oDataOptions: {
      metadata: 'no',
      select: ['Id', 'Name', 'Path', 'Type', 'DisplayName', 'Description', 'CoverImageUrl', 'SortOrder', 'CreationDate', 'TimelineType'],
    },
    requestInit: { signal },
  });
  signal.throwIfAborted();
  if (d.Type !== TIMELINE_CONTENT_TYPE || d.Path?.toLowerCase() !== path.toLowerCase() || !Number.isSafeInteger(d.Id)) {
    throw new Error('Invalid timeline response.');
  }
  return {
    id: String(d.Id),
    name: d.Name,
    displayName: d.DisplayName || name,
    description: d.Description,
    coverImageUrl: d.CoverImageUrl,
    sort_order: singleChoice(d.SortOrder)?.trim().toLowerCase() === 'release' ? 'release' : 'chronological',
    created_at: d.CreationDate,
    timelineType: singleChoice(d.TimelineType) || 'chronological',
  };
}

// Missing, redacted and out-of-library references must not hide a readable occurrence.
function expandedMedia(value: Entry['MediaItem']): Media | null {
  const media = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
  if (!media || typeof media !== 'object' ||
      !Number.isSafeInteger(media.Id) || media.Id <= 0 ||
      (media.Type !== MEDIA_ITEM_CONTENT_TYPE && media.Type !== BOOK_CONTENT_TYPE) ||
      typeof media.Name !== 'string' || !media.Name ||
      typeof media.Path !== 'string' || !media.Path.startsWith(mediaLibraryPath + '/') ||
      !media.Path.endsWith('/' + media.Name)) return null;
  return media;
}

export async function* readTimelineEntryPages(
  timeline: Timeline, signal: AbortSignal, onCover?: (image: Timeline['image']) => void,
): AsyncGenerator<TimelineEntry[]> {
  const check = captureOperationContext();
  const path = `${timelinesPath}/${safeName(timeline.name)}`;
  // SortOrder labels the editorial sequence. Only publisher series override Position.
  const orderby = timeline.timelineType === 'publisher-series' ? ['MediaItem/PublicationYear', 'Id'] : ['Position', 'Id'];
  for (let skip = 0; ; ) {
    check();
    signal.throwIfAborted();
    const { d } = await reader.loadCollection<Entry>({
      path,
      oDataOptions: {
        metadata: 'no',
        query: `+TypeIs:${TIMELINE_ENTRY_CONTENT_TYPE} +Hidden:0`,
        select: [
          'Id', 'Path', 'Type', 'Name', 'Position', 'DisplayName', 'Notes', 'ArcGroup', 'IsOptional', 'ChronologicalDate', 'ReleaseOrderPosition',
          'MediaItem/Id', 'MediaItem/Name', 'MediaItem/DisplayName', 'MediaItem/Path', 'MediaItem/Type', 'MediaItem/CoverImageBin',
          'MediaItem/ReleaseDate', 'MediaItem/PublicationYear', 'MediaItem/Year', 'MediaItem/MediaType',
        ],
        expand: ['MediaItem'],
        orderby, top: pageSize, skip,
      },
      requestInit: { signal },
    });
    signal.throwIfAborted();
    const total = d.__count == null ? undefined : Number(d.__count);
    if (!d.results.length) {
      if (total !== undefined && skip < total) throw new Error('Incomplete timeline entries.');
    }
    const entries = d.results.map((row: Entry) => {
      if (row.Type !== TIMELINE_ENTRY_CONTENT_TYPE || row.Path !== path + '/' + row.Name || !Number.isSafeInteger(row.Id)) {
        throw new Error('Invalid timeline entry.');
      }
      return {
        id: String(row.Id),
        displayName: row.DisplayName,
        mediaItem: expandedMedia(row.MediaItem),
        timelineId: Number(timeline.id),
        position: Number(row.Position),
        chronologicalDate: row.ChronologicalDate,
        releaseOrderPosition: row.ReleaseOrderPosition,
        arcGroup: row.ArcGroup,
        isOptional: row.IsOptional,
        notes: row.Notes,
      };
    });
    const owners = entries.flatMap(entry => entry.mediaItem ? [entry.mediaItem] : []);
    // Include the timeline in the first batch of image owners, even on an empty list.
    const cover = !skip && onCover ? { Id: Number(timeline.id), Name: timeline.name, Path: path, Type: TIMELINE_CONTENT_TYPE } : undefined;
    const images = await readPresentations(owners, 'media', signal, cover).catch(() => null);
    check();
    signal.throwIfAborted();
    if (cover) onCover?.(images ? images.get(cover.Id) : { state: 'blocked' });
    if (!entries.length) return;
    yield entries.map(({ mediaItem: media, ...entry }) => ({
      ...entry,
      mediaItem: media && {
        Id: media.Id,
        Name: media.Name,
        DisplayName: media.DisplayName || media.Name,
        CoverImageBin: media.CoverImageBin,
        MediaType: media.Type === BOOK_CONTENT_TYPE ? 'book' :
          Array.isArray(media.MediaType) ? media.MediaType[0] : media.MediaType,
        ReleaseDate: media.ReleaseDate,
        PublicationYear: media.PublicationYear || media.Year,
        // Keep the text readable on an image query failure without guessing a fallback.
        image: images ? images.get(media.Id) : { state: 'blocked' as const },
      },
    }));
    skip += d.results.length;
    if (total !== undefined ? skip >= total : d.results.length < pageSize) return;
  }
}
