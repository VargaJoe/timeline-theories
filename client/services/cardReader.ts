import { reader, captureOperationContext } from './displayRepository';
import { repositoryUrl } from '../configuration';
import { timelinesPath, mediaLibraryPath, projectRoot } from '../projectPaths';
import type { ImageDescriptor, ImageVariant } from '../utils/imageVariants';

type Row = Record<string, unknown> & { Id: number; Name: string; Path: string; Type: string };
type CardPage = {
  path: string; query: string; select: string[]; orderby: string[]; top: number;
  skip?: number; signal?: AbortSignal; kind: 'timeline' | 'media'; filtered?: boolean;
  literalTitle?: string;
};

const imageFields = ['Id', 'Path', 'Name', 'Type', 'ParentId', 'Description', 'Binary'];
const rootNames = ['(images)', '_images'];

// client-core 4.2 drops boolean false from its serialized options. Keep the
// workaround local to queries that need the reserved system folder.
const systemFolders = { enableautofilters: 'false' as unknown as boolean };

function related(ids: string) {
  // Include reserved-name collisions so that presentation can reject them.
  const roots = '+Name:("(images)" "_images") +ParentId:' + ids;
  // Only return the storage pointer and files. The intermediate Folder contains
  // the editor recipe and must never be selected by a display query.
  const files = '+TypeIs:File +ParentId:{{+TypeIs:Folder +ParentId:{{+(TypeIs:SystemFolder TypeIs:Folder) ' + roots + '}}}}';
  return '(' + roots + ') OR (' + files + ')';
}

function presentation(owner: Row, rows: Row[], kind: CardPage['kind']): ImageDescriptor | undefined {
  const root = rootNames.map(name => rows.find(row => row.ParentId === owner.Id && row.Name === name &&
    row.Path === owner.Path + '/' + name)).find(Boolean);
  if (!root) return undefined;
  const blocked = { state: 'blocked' } as const;
  if (root.Type !== (root.Name === '(images)' ? 'SystemFolder' : 'Folder')) return blocked;
  let pointer;
  try { pointer = JSON.parse(String(root.Description)); } catch { return blocked; }
  if (pointer?.protocol !== 'timeline-image-assets-v1' || pointer.projectPath !== projectRoot ||
    pointer.ownerId !== owner.Id) return blocked;
  const { activeSetId, generationId } = pointer;
  if (activeSetId === null && generationId === null) return undefined;
  if (!Number.isSafeInteger(activeSetId) || typeof generationId !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(generationId)) return blocked;
  const variants: ImageVariant[] = [];
  for (const file of rows) {
    if (file.Type !== 'File' || file.ParentId !== activeSetId ||
      file.Path !== root.Path + '/' + generationId + '/' + file.Name) continue;
    const match = /^w([1-9]\d{0,3})\.(webp|png)$/.exec(file.Name);
    const binary = file.Binary as { __mediaresource?: { media_src?: string } } | undefined;
    const src = binary?.__mediaresource?.media_src;
    if (!match || !src) continue;
    let url: URL;
    try { url = new URL(src, repositoryUrl); } catch { continue; }
    if (url.origin !== repositoryUrl || url.username || url.password ||
      url.pathname.toLowerCase() !== '/binaryhandler.ashx' || Number(url.searchParams.get('nodeid')) !== file.Id ||
      url.searchParams.get('propertyname') !== 'Binary') continue;
    const width = Number(match[1]);
    variants.push({ name: 'w' + width, width, height: kind === 'timeline' ? width / 2 : width, url: url.href });
  }
  return variants.length ? { state: 'active', variants, generationId } : { state: 'missing' };
}

export async function readCardPage(options: CardPage): Promise<Record<string, unknown>[]> {
  const { kind, path, select, query, orderby, top, skip = 0, signal } = options;
  if (path !== (kind === 'timeline' ? timelinesPath : mediaLibraryPath)) throw new Error('Invalid card collection');
  const check = captureOperationContext();
  const assertCurrent = () => { check(); signal?.throwIfAborted(); };
  const owners = (kind === 'timeline' ? '+InFolder:' : '+InTree:') + JSON.stringify(path) + ' ' + query;
  const ownerTypes = kind === 'timeline' ? ['Timeline'] : ['MediaItem', 'BookMediaItem'];
  const isOwner = (row: Row) => ownerTypes.includes(row.Type) && typeof row.Path === 'string' &&
    (kind === 'timeline' ? row.Path === path + '/' + row.Name : row.Path.startsWith(path + '/') && row.Path.endsWith('/' + row.Name)) &&
    Number.isSafeInteger(row.Id) && row.Id > 0;
  const requestInit = { signal };
  assertCurrent();

  const matchesTitle = (row: Row) => !options.literalTitle ||
    String(row.DisplayName || row.Name).toLowerCase().includes(options.literalTitle);
  // Mixed rows and owner pages have different cardinalities. For a narrow
  // filter, one bounded response usually contains the entire result.
  if (options.filtered && !skip) {
    const ids = '{{' + owners + '}}';
    const { d } = await reader.loadCollection<Row>({ path, requestInit, oDataOptions: {
      ...systemFolders, metadata: 'no', select: [...select, ...imageFields], orderby,
      query: 'Id:' + ids + ' OR ' + related(ids), top: 100,
    } });
    assertCurrent();
    if (Number(d.__count) === d.results.length || (d.__count == null && d.results.length < 100)) {
      return d.results.filter(row => isOwner(row) && matchesTitle(row)).slice(0, top)
        .map(row => ({ ...row, image: presentation(row, d.results, kind) }));
    }
  }

  // Apply literal phrase matching before paging results. Read only titles
  // while scanning candidates, then load full cards for the requested page.
  let pageQuery = owners;
  if (options.literalTitle) {
    const ids: number[] = [];
    const seen = new Set<number>();
    let matched = 0;
    while (ids.length < top) {
      const { d } = await reader.loadCollection<Row>({ path, requestInit, oDataOptions: {
        query: owners, metadata: 'no', orderby, select: ['Id', 'Name', 'Path', 'Type', 'DisplayName'],
        top: 100, skip: seen.size,
      } });
      assertCurrent();
      for (const row of d.results) {
        if (!isOwner(row) || seen.has(row.Id)) throw new Error('Invalid title search page');
        seen.add(row.Id);
        if (matchesTitle(row) && matched++ >= skip) ids.push(row.Id);
        if (ids.length === top) break;
      }
      if (d.__count == null ? d.results.length < 100 : seen.size >= Number(d.__count)) break;
      if (!d.results.length) throw new Error('Incomplete title search page');
    }
    if (!ids.length) return [];
    pageQuery += ' +Id:(' + ids.join(' ') + ')';
  }
  const { d } = await reader.loadCollection<Row>({ path, requestInit, oDataOptions: {
    query: pageQuery, metadata: 'no', orderby, select, top, skip: options.literalTitle ? 0 : skip,
  } });
  assertCurrent();
  if (!d.results.every(row => isOwner(row) && matchesTitle(row))) throw new Error('Unexpected card outside the requested collection');
  const images = await readPresentations(d.results, kind, signal);
  assertCurrent();
  return d.results.map(row => ({ ...row, image: images.get(row.Id) }));
}

// Reuse the expanded owners on timeline entries. Only the image rows need
// another collection read, even when several entries reference the same item.
export async function readPresentations(owners: Row[], kind: CardPage['kind'], signal?: AbortSignal, timeline?: Row) {
  const unique = new Map(owners.map(owner => [owner.Id, owner]));
  if (timeline) unique.set(timeline.Id, timeline);
  const images = new Map<number, ImageDescriptor | undefined>();
  if (!unique.size) return images;
  const check = captureOperationContext();
  const path = timeline ? projectRoot : kind === 'timeline' ? timelinesPath : mediaLibraryPath;
  const files: Row[] = [];
  const imageQuery = related('(' + [...unique.keys()].join(' ') + ')');
  for (;;) {
    signal?.throwIfAborted();
    const page = await reader.loadCollection<Row>({ path, requestInit: { signal }, oDataOptions: {
      ...systemFolders, query: imageQuery, metadata: 'no', select: imageFields,
      orderby: ['Id'], top: 100, skip: files.length,
    } });
    check();
    signal?.throwIfAborted();
    const rows = page.d.results;
    if (rows.length && files.length && rows[0].Id <= files[files.length - 1].Id) throw new Error('Invalid image page');
    files.push(...rows);
    if (page.d.__count == null ? rows.length < 100 : files.length >= Number(page.d.__count)) break;
    if (!rows.length) throw new Error('Incomplete image page');
  }
  for (const owner of unique.values()) images.set(owner.Id, presentation(owner, files, owner === timeline ? 'timeline' : kind));
  return images;
}
