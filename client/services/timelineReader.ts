import { reader, captureOperationContext } from './displayRepository';
import { readCardPage } from './cardReader';
import { getMediaCoverUrl, type MediaCard } from './mediaReader';
import { timelinesPath, mediaLibraryPath } from '../projectPaths';
import { TIMELINE_CONTENT_TYPE } from '../contentTypes';
import type { Timeline } from './timelineService';

export async function getTimelines(includePrivate: boolean, filter: string, skip: number, top: number,
  sort: 'alphabetical' | 'created_desc', signal: AbortSignal, search = ''): Promise<Timeline[]> {
  let query = '+TypeIs:' + TIMELINE_CONTENT_TYPE + ' +Hidden:0';
  if (!includePrivate) query += ' +IsVisible:true';
  const title = search.trim().toLowerCase();
  // Only literal words enter CQL. For titles containing punctuation or query
  // operators, narrow candidates with the longest word and match the rest literally.
  const word = title.match(/[\p{L}\p{M}\p{N}]+/gu)?.reduce((a, b) => a.length >= b.length ? a : b);
  if (title) {
    if (word) query += ' +DisplayName:' + JSON.stringify('*' + word.slice(0, 200) + '*');
  } else if (filter === '#') query += " +DisplayName:<'a'";
  else if (filter) query += ' +DisplayName:' + JSON.stringify(filter.toLowerCase() + '*');
  const rows = await readCardPage({
    kind: 'timeline', path: timelinesPath, query, skip, top, signal, filtered: !!filter || !!word,
    literalTitle: word === title && title.length <= 200 ? undefined : title,
    select: ['Id', 'Name', 'Path', 'Type', 'DisplayName', 'Description', 'SortOrder',
      'CreationDate', 'CoverImageUrl', 'IsVisible', 'TimelineType'],
    orderby: [sort === 'created_desc' ? 'CreationDate desc' : 'DisplayName', 'Id'],
  });
  return rows.map(row => {
    const order = Array.isArray(row.SortOrder) ? row.SortOrder[0] : row.SortOrder;
    return {
      id: String(row.Id), name: String(row.Name), displayName: String(row.DisplayName || row.Name),
      description: String(row.Description || ''), sort_order: typeof order === 'string' ? order : 'chronological',
      created_at: String(row.CreationDate || ''), isVisible: row.IsVisible === true,
      timelineType: String(row.TimelineType || 'chronological'),
      coverImageUrl: typeof row.CoverImageUrl === 'string' ? row.CoverImageUrl : undefined,
      image: row.image as Timeline['image'],
    };
  });
}

// One page of references for all legacy cards. A long first timeline must
// not consume the four slots of the next one.
export async function getTimelineMediaCovers(cards: Timeline[], signal: AbortSignal): Promise<Record<string, string[]>> {
  const targets = cards.filter(card => !card.coverImageUrl && (!card.image || card.image.state === 'legacy'));
  const groups = new Map(targets.map(card => [Number(card.id), card.name]));
  const covers: Record<string, string[]> = Object.fromEntries(targets.map(card => [card.id, []]));
  if (!groups.size) return covers;
  let ids = [...groups.keys()];
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid timeline identifiers');
  const check = captureOperationContext();
  type Entry = { Id: number; Name: string; Path: string; Type: string; ParentId: number;
    MediaItem?: (MediaCard & { Path: string; Type: string }) | (MediaCard & { Path: string; Type: string })[] } & Record<string, unknown>;
  const inspected = new Map<number, number>();
  let skip = 0;
  do {
    signal.throwIfAborted();
    const page = await reader.loadCollection<Entry>({ path: timelinesPath, requestInit: { signal }, oDataOptions: {
      query: '+TypeIs:TimelineEntry +Hidden:0 +ParentId:(' + ids.join(' ') + ')',
      select: ['Id', 'Name', 'Path', 'Type', 'ParentId', 'Position', 'MediaItem/Id', 'MediaItem/Type', 'MediaItem/Path',
        'MediaItem/CoverImageUrl', 'MediaItem/CoverImageBin'],
      expand: ['MediaItem'], metadata: 'no', orderby: ['ParentId', 'Position', 'Id'], top: 100, skip,
    } }).catch(error => {
      if (!inspected.size) throw error;
      return null;
    });
    check();
    signal.throwIfAborted();
    if (!page) break;
    const { d } = page;
    for (const entry of d.results) {
      const group = covers[entry.ParentId];
      if (!groups.has(entry.ParentId) || entry.Type !== 'TimelineEntry' ||
        entry.Path !== timelinesPath + '/' + groups.get(entry.ParentId) + '/' + entry.Name) throw new Error('Invalid timeline entry');
      const count = (inspected.get(entry.ParentId) ?? 0) + 1;
      inspected.set(entry.ParentId, count);
      if (group.length >= 4 || count > 50) continue;
      const media = Array.isArray(entry.MediaItem) ? entry.MediaItem[0] : entry.MediaItem;
      if (!media || !media.Path?.startsWith(mediaLibraryPath + '/') || !['MediaItem', 'BookMediaItem'].includes(media.Type)) continue;
      const url = getMediaCoverUrl(media);
      if (url && !group.includes(url)) group.push(url);
    }
    if (!d.results.length || (d.__count == null ? d.results.length < 100 : skip + d.results.length >= Number(d.__count))) break;
    // ParentId is the primary sort key. Only the last group can continue
    // across pages. Once it is full, omit its remaining entries entirely.
    const last = d.results[d.results.length - 1].ParentId;
    const seen = inspected.get(last)!;
    const resume = covers[last].length < 4 && seen < 50;
    ids = ids.filter(id => !inspected.has(id) || (resume && id === last));
    skip = resume ? seen : 0;
  } while (ids.length);
  return covers;
}
