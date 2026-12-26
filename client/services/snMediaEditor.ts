import { BOOK_CONTENT_TYPE, MEDIA_ITEM_CONTENT_TYPE } from '../contentTypes';
import { assertId, safeName, validateFields } from '../domain/content.mjs';
import { mediaLibraryPath } from '../projectPaths';
import { emptyEntryDate, readEntryDate, singleChoice } from './contentValues';
import { reader } from './displayRepository';
import type { CreateMediaItemRequest, MediaItem } from './mediaLibraryService';
import { UnconfirmedWrite, verifyChanges, withEditorClient } from './snEditor';

type Target = Pick<MediaItem, 'Id' | 'Name' | 'Path' | 'Type' | 'image'>;
type MediaRow = Omit<MediaItem, 'Genre' | 'MediaType'> & {
  Type: string; Path: string; Genre?: string | string[]; MediaType?: string | string[];
};

// The deployed MediaItem CTD has no Year or SeriesName fields.
const fields = ['DisplayName', 'Title', 'Subtitle', 'Description', 'MediaType', 'ReleaseDate',
  'ChronologicalDate', 'CoverImageUrl', 'Duration', 'Genre', 'Rating', 'ExternalLinks', 'Tags'] as const;
const bookFields = ['Author', 'Publisher', 'ISBN', 'PublicationYear', 'BookSeriesNumber'] as const;

function options(type: string) {
  const select: (keyof MediaRow)[] = ['Id', 'Name', 'Type', 'Path', 'CreationDate', 'CoverImageBin', ...fields];
  if (type === BOOK_CONTENT_TYPE) select.push(...bookFields);
  return { metadata: 'no' as const, select };
}

function targetType(target: Target) {
  assertId(target.Id);
  const name = safeName(target.Name);
  if ((target.Type !== MEDIA_ITEM_CONTENT_TYPE && target.Type !== BOOK_CONTENT_TYPE) ||
      !target.Path?.startsWith(mediaLibraryPath + '/') || !target.Path.endsWith('/' + name)) {
    throw new Error('Reload the media library before editing this item.');
  }
  return target.Type;
}

function media(row: MediaRow, original?: Target): MediaItem {
  targetType(row);
  if (!row.DisplayName || (original && (row.Id !== original.Id || row.Name !== original.Name ||
      row.Type !== original.Type || row.Path !== original.Path))) throw new UnconfirmedWrite();
  return { ...row, image: original?.image, MediaType: singleChoice(row.MediaType) || 'other',
    Genre: singleChoice(row.Genre), ReleaseDate: readEntryDate(row.ReleaseDate),
    ChronologicalDate: readEntryDate(row.ChronologicalDate), Description: row.Description || '',
    CreatedBy: { DisplayName: 'Unknown' } };
}

function contentFields(type: string, data: Partial<CreateMediaItemRequest>, name?: string) {
  const create = name !== undefined;
  const content: Record<string, unknown> = create ? { Name: name } : {};
  for (const field of [...fields, ...bookFields]) {
    if (create && type !== BOOK_CONTENT_TYPE && bookFields.some(key => key === field)) continue;
    const value = data[field];
    if (value === undefined || (create && value === '')) continue;
    if (field === 'MediaType' || field === 'Genre') {
      const choice = String(value).toLowerCase();
      const aliases: Record<string, string> = { show: 'tvseries', season: 'tvseason', episode: 'tvepisode' };
      content[field] = field === 'MediaType' && Object.hasOwn(aliases, choice) ? aliases[choice] : choice;
    } else if (field === 'ReleaseDate' || field === 'ChronologicalDate') {
      content[field] = value || emptyEntryDate;
    } else {
      content[field] = value;
    }
  }
  if (data.DisplayName !== undefined && !data.DisplayName.trim()) throw new Error('A title is required.');
  return validateFields(type, content, { create });
}

export async function readMediaForEdit(original: Target): Promise<MediaItem> {
  const type = targetType(original);
  const { d } = await reader.load<MediaRow>({ idOrPath: original.Id, oDataOptions: options(type),
    requestInit: { cache: 'no-store' } });
  return media(d, original);
}

export function createMedia(data: CreateMediaItemRequest, name: string) {
  const contentType = data.MediaType.toLowerCase() === 'book' ? BOOK_CONTENT_TYPE : MEDIA_ITEM_CONTENT_TYPE;
  const content = contentFields(contentType, data, name);
  return withEditorClient(async client => {
    const { d } = await client.post<MediaRow>({ parentPath: mediaLibraryPath, contentType, content,
      oDataOptions: options(contentType) });
    if (d.Type !== contentType || d.Path !== mediaLibraryPath + '/' + name) throw new UnconfirmedWrite();
    verifyChanges(d, content);
    return media(d);
  });
}

export function saveMedia(original: Target, changes: Partial<CreateMediaItemRequest>) {
  const type = targetType(original);
  const content = contentFields(type, changes);
  return withEditorClient(async client => {
    const { d } = await client.patch<MediaRow>({ idOrPath: original.Id, content, oDataOptions: options(type) });
    verifyChanges(d, content);
    return media(d, original);
  }, original.Id);
}
