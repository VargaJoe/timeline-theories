import { Repository } from '@sensenet/client-core';
import type { Repository as SnRepository } from '@sensenet/client-core/types';
import { environment, repositoryUrl } from '../configuration';
import { assertId, safeName, validateFields } from '../domain/content.mjs';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { captureOperationContext, sessionToken } from './displayRepository';
import { resolvedAuthType } from './authConfigService';
import { forgetNativeSnapshot } from './nativeApi';
import { emptyEntryDate, readEntryDate, singleChoice } from './contentValues';
import type { Timeline } from './timelineService';
import type { TimelineEntry } from './timelineEntryService';
import type { MediaItem } from './mediaLibraryService';

// Single-editor sites can opt back into coordinated writes at build time.
export const directEditor = () => environment.writable && resolvedAuthType === 'SNAuth' &&
  import.meta.env.VITE_SN_CLIENT_EDITOR !== 'false';

export class UnconfirmedWrite extends Error {
  constructor() {
    super('Could not confirm the change. Copy your edits and reload to check the saved content before trying again.');
  }
}

type Row = { Id: number; Name: string; Path: string; Type: string; DisplayName: string };
type TimelineRow = Row & { Description?: string; SortOrder?: string | string[] };
type EntryRow = Row & {
  Position: number; ChronologicalDate?: string | null; ChronologicalDescription?: string;
  Notes?: string; EntryLabel?: string | string[]; Importance?: string | string[];
};
const identity: (keyof Row)[] = ['Id', 'Name', 'Path', 'Type', 'DisplayName'];
const requestInit: RequestInit = { redirect: 'error' };

async function write<T>(perform: (client: SnRepository) => Promise<T>, id?: number): Promise<T> {
  const token = sessionToken();
  if (!directEditor() || !token) throw new Error('Sign in to a writable SNAuth repository first.');
  const check = captureOperationContext();
  const client: SnRepository = new Repository({ repositoryUrl });
  const send = client.fetch.bind(client);
  client.fetch = async (input: RequestInfo, init?: RequestInit) => {
    if (typeof input !== 'string' || new URL(input).origin !== repositoryUrl ||
        (init?.method !== 'POST' && init?.method !== 'PATCH')) throw new Error('Unexpected editor request.');
    await client.awaitReadyState();
    check();
    client.configuration.token = token;
    return send(input, { ...init, redirect: 'error' }, false);
  };
  try {
    const result = await perform(client);
    check();
    return result;
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode;
    if (status === 401 || status === 403) throw new Error('Access denied. Check your session and permissions.');
    if (status === 400 || status === 409) throw new Error('The repository rejected the change. Check the values and name.');
    throw new UnconfirmedWrite();
  } finally {
    if (id && sessionToken() === token) forgetNativeSnapshot(id);
    client.dispose();
  }
}

function verify(row: Row, type: string, parent: string, name: string, id?: number) {
  assertId(row.Id);
  if ((id !== undefined && row.Id !== id) || row.Type !== type || row.Name !== name ||
      row.Path !== parent + '/' + name || !row.DisplayName) throw new UnconfirmedWrite();
}

function verifyChanges(row: TimelineRow | EntryRow, content: Record<string, unknown>) {
  for (const [field, expected] of Object.entries(content)) {
    const actual: unknown = Reflect.get(row, field);
    if (field === 'ChronologicalDate') {
      if (entryDateInput(readEntryDate(actual)) !== entryDateInput(readEntryDate(expected))) throw new UnconfirmedWrite();
      continue;
    }
    const value = Array.isArray(actual) ? singleChoice(actual) : actual;
    if ((value ?? '') !== expected) throw new UnconfirmedWrite();
  }
}

export async function saveTimeline(timeline: Timeline, title: string, description: string, sort: string): Promise<Timeline> {
  const id = assertId(Number(timeline.id));
  const name = safeName(timeline.name);
  if (!title.trim()) throw new Error('A title is required.');
  const changes = {
    DisplayName: title !== timeline.displayName ? title : undefined,
    Description: description !== (timeline.description || '') ? description : undefined,
    SortOrder: sort !== timeline.sort_order ? sort : undefined,
  };
  if (Object.values(changes).every(value => value === undefined)) return timeline;
  const content = validateFields('Timeline', changes);
  return write(async client => {
    const { d } = await client.patch<TimelineRow>({ idOrPath: id, content, requestInit,
      oDataOptions: { metadata: 'no', select: [...identity, 'Description', 'SortOrder'] } });
    verify(d, 'Timeline', timelinesPath, name, id);
    verifyChanges(d, content);
    return { ...timeline, revision: undefined, displayName: d.DisplayName, description: d.Description || '',
      sort_order: singleChoice(d.SortOrder) || 'chronological' };
  }, id);
}

type EntryDraft = Required<Pick<TimelineEntry, 'position' | 'chronologicalDate' | 'chronologicalDescription' | 'notes' | 'entryLabel' | 'importance'>>;

// The project treats unzoned editor input as UTC. datetime-local cannot display a zone.
export function entryDateInput(value?: string) {
  if (!value) return '';
  const date = new Date(/(?:Z|[+-]\d\d:\d\d)$/i.test(value) ? value : value + 'Z');
  if (!Number.isFinite(date.getTime())) return '';
  return date.toISOString().slice(0, -1).replace(/\.000$/, '').replace(/:00$/, '');
}

function entryFields(draft: EntryDraft, previous?: TimelineEntry) {
  return {
    Position: draft.position !== previous?.position ? draft.position : undefined,
    ChronologicalDate: draft.chronologicalDate !== entryDateInput(previous?.chronologicalDate) ? draft.chronologicalDate || emptyEntryDate : undefined,
    ChronologicalDescription: draft.chronologicalDescription !== (previous?.chronologicalDescription || '') ? draft.chronologicalDescription : undefined,
    Notes: draft.notes !== (previous?.notes || '') ? draft.notes : undefined,
    EntryLabel: previous && draft.entryLabel === (previous.entryLabel || 'mainstory') ? undefined : draft.entryLabel,
    Importance: previous && draft.importance === (previous.importance || 'essential') ? undefined : draft.importance,
  };
}

export async function saveEntry(timelineName: string, entry: TimelineEntry, draft: EntryDraft): Promise<TimelineEntry> {
  const parent = timelinesPath + '/' + safeName(timelineName);
  const name = safeName(entry.name);
  if (entry.path !== parent + '/' + name) throw new Error('Reload the timeline before editing this entry.');
  const id = assertId(Number(entry.id));
  const changes = entryFields(draft, entry);
  if (Object.values(changes).every(value => value === undefined)) return entry;
  const content = validateFields('TimelineEntry', changes);
  return write(async client => {
    const { d } = await client.patch<EntryRow>({ idOrPath: id, content, requestInit,
      oDataOptions: { metadata: 'no', select: [...identity, 'Position', 'ChronologicalDate',
        'ChronologicalDescription', 'Notes', 'EntryLabel', 'Importance'] } });
    verify(d, 'TimelineEntry', parent, name, id);
    const date = readEntryDate(d.ChronologicalDate);
    if (!Number.isInteger(d.Position)) throw new UnconfirmedWrite();
    verifyChanges(d, content);
    return { ...entry, revision: undefined, needsOrderBaseline: true, displayName: d.DisplayName, position: d.Position,
      chronologicalDate: date, chronologicalDescription: d.ChronologicalDescription || '',
      notes: d.Notes || '', entryLabel: singleChoice(d.EntryLabel), importance: singleChoice(d.Importance) };
  }, id);
}

function create(contentType: 'Timeline' | 'TimelineEntry', parentPath: string, fields: Record<string, unknown>) {
  const content = validateFields(contentType, fields, { create: true });
  const name = safeName(content.Name);
  return write(async client => {
    const { d } = await client.post<Row>({ parentPath, contentType, content, requestInit,
      oDataOptions: { metadata: 'no', select: identity } });
    verify(d, contentType, parentPath, name);
    return d;
  });
}

export function addTimeline(name: string, title: string, description: string, sort: string, type: string) {
  return create('Timeline', timelinesPath, { Name: name.trim(), DisplayName: title.trim(),
    Description: description, SortOrder: sort, TimelineType: type });
}

export function addEntry(timelineName: string, media: MediaItem, draft: EntryDraft) {
  if (!media.Path?.startsWith(mediaLibraryPath + '/')) throw new Error('Select an item from the project media library.');
  return create('TimelineEntry', timelinesPath + '/' + safeName(timelineName), {
    Name: 'entry-' + crypto.randomUUID(), DisplayName: media.DisplayName, MediaItem: assertId(media.Id), ...entryFields(draft),
  });
}
