import { repositoryUrl } from '../configuration';
import { TIMELINE_CONTENT_TYPE, TIMELINE_ENTRY_CONTENT_TYPE, BOOK_CONTENT_TYPE, MEDIA_ITEM_CONTENT_TYPE } from '../contentTypes';
import { safeName } from '../domain/content.mjs';
import { captureOperationContext, reader } from './displayRepository';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { readCardPage } from './cardReader';
import { readEntryDate, singleChoice } from './contentValues';
import type { MediaItem } from './mediaLibraryService';

const cardFields = [
  'Id', 'Path', 'Name', 'Type', 'DisplayName', 'Title', 'Description', 'MediaType', 'Genre',
  'Year', 'CoverImageUrl', 'CoverImageBin', 'CreationDate', 'ExternalLinks',
] as const;
const detailFields = [...cardFields, 'Subtitle', 'ReleaseDate', 'Tags'] as const;
const mediaTypes = `+(TypeIs:${MEDIA_ITEM_CONTENT_TYPE} OR TypeIs:${BOOK_CONTENT_TYPE})`;

export type MediaCard = Pick<MediaItem, typeof cardFields[number] | 'image'>;
export type MediaDetail = MediaCard & Pick<MediaItem, 'Subtitle' | 'ReleaseDate' | 'Tags'>;

function mediaForDisplay(row: Record<string, unknown>): MediaDetail {
  if ((row.Type !== MEDIA_ITEM_CONTENT_TYPE && row.Type !== BOOK_CONTENT_TYPE) ||
      typeof row.Id !== 'number' || !Number.isSafeInteger(row.Id) || row.Id <= 0 ||
      typeof row.Path !== 'string' || !row.Path.startsWith(mediaLibraryPath + '/') ||
      typeof row.Name !== 'string' || !row.Name || !row.Path.endsWith('/' + row.Name)) {
    throw new Error('Invalid media library result.');
  }
  const item = row as Partial<MediaDetail>;
  return {
    Id: row.Id,
    Path: row.Path,
    Type: row.Type,
    Name: row.Name,
    DisplayName: item.DisplayName || row.Name,
    Title: item.Title,
    Subtitle: item.Subtitle,
    Description: item.Description || '',
    MediaType: singleChoice(item.MediaType) || 'other',
    Genre: singleChoice(item.Genre),
    Year: item.Year,
    ReleaseDate: readEntryDate(item.ReleaseDate),
    CoverImageBin: item.CoverImageBin,
    CoverImageUrl: item.CoverImageUrl,
    image: item.image,
    CreationDate: item.CreationDate || '',
    ExternalLinks: item.ExternalLinks,
    Tags: item.Tags,
  };
}

export async function readMediaCards(
  characterFilter: string, searchQuery: string, skip: number, top: number, signal?: AbortSignal
): Promise<MediaCard[]> {
  let query = `${mediaTypes} +Hidden:0`;
  if (characterFilter === '#') query += " +DisplayName:<'a'";
  else if (characterFilter) query += ` +DisplayName:${JSON.stringify(characterFilter.toLowerCase() + '*')}`;
  if (searchQuery.trim()) {
    const term = JSON.stringify(`*${searchQuery.toLowerCase()}*`);
    query += ` +(DisplayName:${term} OR Description:${term})`;
  }
  const rows = await readCardPage({
    kind: 'media', path: mediaLibraryPath, query, select: [...cardFields],
    orderby: ['DisplayName', 'Id'], skip, top, signal,
  });
  return rows.map(mediaForDisplay);
}

export async function readMediaItemByName(name: string, signal?: AbortSignal): Promise<MediaDetail> {
  const rows = await readCardPage({
    kind: 'media', path: mediaLibraryPath, query: `+Name:${JSON.stringify(safeName(name))} ${mediaTypes}`,
    select: [...detailFields], orderby: ['Id'], top: 2, filtered: true, signal,
  });
  if (rows.length !== 1 || rows[0].Name !== name) throw new Error('Media name is unavailable or ambiguous.');
  return mediaForDisplay(rows[0]);
}

export function getMediaCoverUrl(item: MediaCard): string {
  const binary = item.CoverImageBin?.__mediaresource;
  if (binary?.media_src && binary.content_type !== '') {
    try {
      const url = new URL(binary.media_src, repositoryUrl);
      if (url.origin === repositoryUrl && !url.username && !url.password) return url.href;
    } catch {
      // An unusable binary must not prevent the title and link from rendering.
    }
  }
  return item.CoverImageUrl || '';
}

type RelatedRow = Record<string, unknown> & { Id: number; Name: string; Path: string; Type: string };

// The cloud repository returns ParentId even when expanding Parent yields null.
// Resolve those IDs in batches and only show catalog-listed timelines.
export async function readRelatedTimelines(mediaId: number, signal: AbortSignal) {
  const check = captureOperationContext();
  const ids = new Set<number>();
  const top = 100;
  for (let skip = 0; ; ) {
    signal.throwIfAborted();
    const { d } = await reader.loadCollection<RelatedRow & { ParentId: number }>({
      path: timelinesPath, requestInit: { signal },
      oDataOptions: {
        metadata: 'no', query: '+TypeIs:' + TIMELINE_ENTRY_CONTENT_TYPE + ' +Hidden:0 +MediaItem:' + mediaId,
        select: ['Id', 'ParentId'], orderby: ['Id'], top, skip,
      },
    });
    check();
    signal.throwIfAborted();
    for (const { ParentId } of d.results) {
      if (Number.isSafeInteger(ParentId) && ParentId > 0) ids.add(ParentId);
    }
    skip += d.results.length;
    if (!d.results.length || (d.__count == null ? d.results.length < top : skip >= Number(d.__count))) break;
  }

  const parents = [...ids];
  const results: Array<RelatedRow & { DisplayName: string }> = [];
  for (let start = 0; start < parents.length; start += top) {
    const batch = parents.slice(start, start + top);
    const { d } = await reader.loadCollection<RelatedRow & { DisplayName: string; IsVisible: boolean }>({
      path: timelinesPath, requestInit: { signal },
      oDataOptions: {
        metadata: 'no', query: '+TypeIs:' + TIMELINE_CONTENT_TYPE + ' +Hidden:0 +IsVisible:true +Id:(' + batch.join(' ') + ')',
        select: ['Id', 'Name', 'Path', 'Type', 'DisplayName', 'IsVisible'], orderby: ['DisplayName', 'Id'], top,
      },
    });
    check();
    signal.throwIfAborted();
    results.push(...d.results.filter(row => row.Type === TIMELINE_CONTENT_TYPE && row.IsVisible === true &&
      batch.includes(row.Id) && row.Path === timelinesPath + '/' + row.Name));
  }
  return results;
}
