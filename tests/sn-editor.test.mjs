import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from '../client/node_modules/typescript/lib/typescript.js';

const file = path => new URL('../client/' + path, import.meta.url);
const url = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const base = '/Root/Content/demo';
const parent = base + '/Timelines';
const path = parent + '/example';
const environment = { authType: 'SNAuth', mode: 'm0-local', projectRoot: base, writable: true, repositoryUrl: 'https://cms.invalid' };
const timeline = { id: '17', name: 'example', displayName: 'Old', description: 'Unchanged', sort_order: 'release', revision: 'old' };
const entry = { id: '91', path: path + '/e', name: 'e', displayName: 'Example', timelineId: 17,
  position: 1, notes: 'Old', chronologicalDate: '2000-05-01T10:00:00Z', mediaItem: { Id: 2 } };
const draft = { position: 1, chronologicalDate: '2000-05-01T10:00', chronologicalDescription: '', notes: 'Old', entryLabel: 'mainstory', importance: 'essential' };
const timelineRow = { Id: 17, Type: 'Timeline', Name: 'example', Path: path, DisplayName: 'New', Description: 'Other edit', SortOrder: ['release'] };
const entryRow = { Id: 91, Type: 'TimelineEntry', Name: 'e', Path: entry.path, DisplayName: 'Example', Position: 1, Notes: '', ChronologicalDate: null };
const calls = [];
let dispatch;
const http = async (input, init) => {
  const request = new Request(input, init);
  const body = request.body ? await request.json() : undefined;
  calls.push({ method: request.method, body, auth: request.headers.get('authorization') });
  const result = await dispatch(body, request);
  return Response.json({ d: result });
};
globalThis.window = { location: { origin: 'https://app.invalid' }, fetch: http };
globalThis.fetch = http;

function compile(path, imports = {}, flag) {
  let code = fs.readFileSync(file(path), 'utf8').replace('import.meta.env.VITE_SN_CLIENT_EDITOR', JSON.stringify(flag) ?? 'undefined').replace(/import\.meta\.env\.[A-Z_]+/g, 'undefined');
  for (const [name, target] of Object.entries(imports)) code = code.replaceAll("from '" + name + "'", "from '" + target + "'");
  return url(ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
}
const sdk = file('node_modules/@sensenet/client-core/dist/cjs/index.js').href;
async function setup(profile = {}, flag) {
  calls.length = 0;
  dispatch = () => timelineRow;
  const config = url('export const environment=' + JSON.stringify({ ...environment, ...profile }) + ';export const repositoryUrl=environment.repositoryUrl;');
  const display = compile('services/displayRepository.ts', { '@sensenet/client-core': sdk, '../configuration': config });
  const api = compile('services/nativeApi.ts', { '../configuration': config });
  const provider = compile('services/authConfigService.ts', {
    '@sensenet/client-core': url("export class Repository { executeAction() { return { type: globalThis.testAuthType }; } }"),
    '../configuration': config,
  });
  const imports = {
    '@sensenet/client-core': sdk, '../configuration': config, '../domain/content.mjs': file('domain/content.mjs').href,
    '../projectPaths': compile('projectPaths.ts', { './configuration': config }),
    './displayRepository': display, './authConfigService': provider, './nativeApi': api, './contentValues': compile('services/contentValues.ts'),
  };
  const editor = compile('services/snEditor.ts', imports, flag);
  const media = compile('services/snMediaEditor.ts', { ...imports, './snEditor': editor, '../contentTypes': compile('contentTypes.ts') });
  const auth = await import(display);
  auth.setRepositoryAccessToken('editor');
  return { ...await import(editor), ...await import(media), ...auth, ...await import(provider), ...await import(api) };
}

test('timeline uses a single authenticated SDK patch, adopts concurrent untouched fields and evicts its gateway snapshot', async () => {
  const editor = await setup();
  editor.rememberNativeSnapshot({ ...timelineRow, revision: 'old' });
  assert.equal(await editor.saveTimeline(timeline, 'Old', 'Unchanged', 'release'), timeline);
  const saved = await editor.saveTimeline(timeline, 'New', 'Unchanged', 'release');
  assert.deepEqual(calls, [{ method: 'PATCH', body: { DisplayName: 'New' }, auth: 'Bearer editor' }]);
  assert.equal(saved.description, 'Other edit');
  assert.equal(saved.revision, undefined);
  assert.equal(editor.cachedNativeSnapshot(17), undefined);
  assert.equal(editor.cachedNativeSnapshot(path), undefined);
});

test('one entry patch can clear text and date while retaining the expanded media reference', async () => {
  const editor = await setup();
  dispatch = () => ({ ...entryRow, ChronologicalDate: '0001-01-01T00:00:00Z' });
  assert.equal(editor.entryDateInput('2000-05-01T11:00:00.0000000+01:00'), draft.chronologicalDate);
  assert.equal(await editor.saveEntry('example', entry, draft), entry);
  const saved = await editor.saveEntry('example', entry, { ...draft, notes: '', chronologicalDate: '' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { Notes: '', ChronologicalDate: '0001-01-01T00:00:00Z' });
  assert.equal(saved.chronologicalDate, undefined);
  dispatch = () => ({ ...entryRow, ChronologicalDate: entry.chronologicalDate });
  await assert.rejects(editor.saveEntry('example', entry, { ...draft, chronologicalDate: '' }), editor.UnconfirmedWrite);
  assert.equal(saved.mediaItem, entry.mediaItem);
});

test('a stale identity, ambiguous reply or wrong target cannot return success or trigger a second write', async () => {
  const editor = await setup();
  const save = () => editor.saveTimeline(timeline, 'New', 'Unchanged', 'release');
  dispatch = () => { editor.setRepositoryAccessToken('changed'); return timelineRow; };
  await assert.rejects(save(), editor.UnconfirmedWrite);
  dispatch = () => { throw new Error('lost response'); };
  await assert.rejects(save(), editor.UnconfirmedWrite);
  dispatch = () => ({ ...timelineRow, Id: 500 });
  await assert.rejects(save(), editor.UnconfirmedWrite);
  assert.equal(calls.length, 3);
});

test('SNAuth defaults to direct editing and honors the coordinated override in every mode', async () => {
  for (const mode of ['production', 'm0-local']) {
    assert.equal((await setup({ mode })).directEditor(), true);
    assert.equal((await setup({ mode }, 'false')).directEditor(), false);
  }
  for (const profile of [{ writable: false }, { authType: 'IdentityServer' }]) {
    const editor = await setup(profile, 'true');
    assert.equal(editor.directEditor(), false);
    await assert.rejects(editor.saveTimeline(timeline, 'New', 'Unchanged', 'release'));
    assert.equal(calls.length, 0);
  }
});

test('auto discovery enables the fast path only for the resolved SNAuth provider', async () => {
  const editor = await setup({ mode: 'production', authType: 'auto' });
  assert.equal(editor.directEditor(), false);
  try {
    for (const type of ['SNAuth', 'IdentityServer']) {
      globalThis.testAuthType = type;
      await editor.getAuthConfig(environment.repositoryUrl);
      assert.equal(editor.directEditor(), type === 'SNAuth');
    }
  } finally { delete globalThis.testAuthType; }
});

test('session replacement before SDK dispatch cancels the HTTP request', async () => {
  const editor = await setup();
  const write = editor.saveTimeline(timeline, 'New', 'Unchanged', 'release');
  editor.setRepositoryAccessToken('replacement');
  await assert.rejects(write, editor.UnconfirmedWrite);
  assert.equal(calls.length, 0);
});

test('entry mutations enforce project membership', async () => {
  const editor = await setup();
  assert.throws(() => editor.addEntry('example', { Id: 2, Path: '/other/project' }, draft));
  await assert.rejects(editor.saveEntry('elsewhere', entry, draft));
  assert.equal(calls.length, 0);
});

test('a successful HTTP response must confirm the changed fields', async () => {
  const editor = await setup();
  dispatch = () => ({ ...timelineRow, DisplayName: 'Old' });
  await assert.rejects(editor.saveTimeline(timeline, 'New', 'Unchanged', 'release'), editor.UnconfirmedWrite);
  dispatch = () => ({ ...entryRow, Notes: 'Old' });
  await assert.rejects(editor.saveEntry('example', entry, { ...draft, notes: 'New' }), editor.UnconfirmedWrite);
  await assert.rejects(editor.saveEntry('example', entry, { ...draft, position: 14 }), editor.UnconfirmedWrite);
  assert.equal(calls.length, 3);
});

test('create operations send a single POST each and keep the selected media id', async () => {
  const editor = await setup();
  await editor.addTimeline('example', 'New', '', 'release', 'chronological');
  dispatch = body => ({ ...entryRow, Name: body.Name, Path: path + '/' + body.Name });
  await editor.addEntry('example', { Id: 2, Path: base + '/MediaLibrary/title', DisplayName: 'Title' }, draft);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'POST']);
  assert.equal(calls[1].body.MediaItem, 2);
});

const mediaRow = { Id: 57, Name: 'media', Type: 'MediaItem', Path: base + '/MediaLibrary/media',
  DisplayName: 'Media', MediaType: ['movie'], Genre: ['drama'], Description: 'Existing' };

test('media dates distinguish unset fields from historical values', async () => {
  const editor = await setup();
  for (const ReleaseDate of ['0001-01-01T00:00:00', '0001-01-01T00:00:00.000', '0001-01-01T00:00:00Z']) {
    dispatch = () => ({ ...mediaRow, ReleaseDate, ChronologicalDate: '0001-01-02T00:00:00' });
    const saved = await editor.readMediaForEdit(mediaRow);
    assert.equal(saved.ReleaseDate, undefined);
    assert.equal(saved.ChronologicalDate, '0001-01-02T00:00:00');
  }
});

test('one projected SDK read and one sparse patch retain media identity and cover presentation', async () => {
  const editor = await setup();
  const original = { ...mediaRow, image: { state: 'blocked' } };
  const selects = [];
  dispatch = (body, request) => {
    selects.push(new URL(request.url).searchParams.get('$select'));
    return { ...mediaRow, ...body, MediaType: ['movie'], Description: 'Another field' };
  };
  const item = await editor.readMediaForEdit(original);
  assert.equal(item.MediaType, 'movie');
  assert.equal(item.Genre, 'drama');
  const saved = await editor.saveMedia(item, { DisplayName: 'New', ReleaseDate: '2002-01-03' });
  assert.equal(saved.Description, 'Another field');
  assert.equal(saved.image, original.image);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'PATCH']);
  assert.ok(calls.every(call => call.auth === 'Bearer editor'));
  assert.deepEqual(calls[1].body, { DisplayName: 'New', ReleaseDate: '2002-01-03T00:00:00Z' });
  for (const select of selects) {
    assert.match(select, /MediaType/);
    assert.doesNotMatch(select, /Year|SeriesName|Author|Publisher|CreatedBy/);
  }
});

test('media creation uses each CTD directly and filters hidden defaults from other forms', async () => {
  const editor = await setup();
  const draft = { DisplayName: 'Media', Description: 'A title', Author: 'Writer', PublicationYear: 2001,
    MediaType: 'Book', Genre: 'SciFi', ReleaseDate: '', SeriesName: '', Rating: 0 };
  dispatch = body => ({ ...mediaRow, ...body, Type: body.__ContentType, MediaType: [body.MediaType], Genre: [body.Genre] });
  const book = await editor.createMedia(draft, 'media');
  assert.equal(book.Type, 'BookMediaItem');
  assert.equal(book.PublicationYear, 2001);
  assert.equal(book.MediaType, 'book');
  assert.equal(book.Genre, 'scifi');
  assert.equal(book.Rating, 0);
  const show = await editor.createMedia({ ...draft, MediaType: 'Show' }, 'media');
  assert.equal(show.Type, 'MediaItem');
  assert.equal(show.MediaType, 'tvseries');
  assert.deepEqual(calls.map(call => call.method), ['POST', 'POST']);
  assert.equal(calls[0].body.Author, 'Writer');
  assert.equal(calls[0].body.SeriesName, undefined);
  assert.equal(calls[1].body.Author, undefined);
  assert.equal(calls[1].body.PublicationYear, undefined);
});

test('invalid media edits fail before dispatch and missing change confirmations never retry', async () => {
  const editor = await setup();
  assert.throws(() => editor.saveMedia(mediaRow, { Author: 'Not a book' }));
  assert.throws(() => editor.saveMedia({ ...mediaRow, Path: '/other/media' }, { Title: 'Other' }));
  assert.throws(() => editor.saveMedia(mediaRow, { ReleaseDate: '2019-02-29' }));
  assert.equal(calls.length, 0);
  dispatch = () => mediaRow;
  await assert.rejects(editor.saveMedia(mediaRow, { DisplayName: 'Missing' }), editor.UnconfirmedWrite);
  dispatch = () => ({ ...mediaRow, Id: 53, DisplayName: 'New' });
  await assert.rejects(editor.saveMedia(mediaRow, { DisplayName: 'New' }), editor.UnconfirmedWrite);
  assert.equal(calls.length, 2);
});

test('order changes only moved positions and leaves an unchanged order alone', async () => {
  const editor = await setup();
  const second = { ...entry, name: 'b', path: path + '/b', id: '92', position: 2 };
  const last = { ...entry, name: 'c', path: path + '/c', id: '93', position: 3 };
  dispatch = (body, request) => ({ Id: Number(request.url.match(/content\((\d+)\)/i)[1]), ...body });
  const result = await editor.saveEditorOrder('example', [second, entry, last]);
  assert.deepEqual(result.map(item => item.position), [1, 2, 3]);
  assert.equal(result[2], last);
  await editor.saveEditorOrder('example', result);
  assert.deepEqual(calls.map(c => [c.method, c.body]), [['PATCH', { Position: 1 }], ['PATCH', { Position: 2 }]]);
  await assert.rejects(editor.saveEditorOrder('example', [second, second]));
  await assert.rejects(editor.saveEditorOrder('elsewhere', [second]));
  assert.equal(calls.length, 2);
});

test('a partial order save stops before sending another group', async () => {
  const editor = await setup();
  dispatch = () => ({ Id: 91, Position: 99 });
  const entries = Array.from({ length: 5 }, (_, i) => ({ ...entry, id: String(91 + i), position: 0 }));
  await assert.rejects(editor.saveEditorOrder('example', entries), editor.UnconfirmedWrite);
  assert.equal(calls.length, 4);
  assert.equal(entries[0].position, 0);
});

test('delete checks the target, uses non-permanent SDK deletion and checks batch errors', async () => {
  const editor = await setup();
  const target = { id: 91, type: 'TimelineEntry', path: entry.path };
  dispatch = (body, request) => request.method === 'GET' ? entryRow : { results: [{ Id: 91 }], errors: [] };
  await assert.rejects(editor.deleteEditorContent({ ...target, path: path + '/other' }));
  assert.equal(calls.length, 1);
  await editor.deleteEditorContent(target);
  assert.deepEqual(calls.at(-1).body, { paths: [91], permanent: false });
  dispatch = (body, request) => request.method === 'GET' ? entryRow : { results: [], errors: [{}] };
  await assert.rejects(editor.deleteEditorContent(target), editor.UnconfirmedWrite);
});

test('a media reference blocks deletion even when its entry is hidden', async () => {
  const editor = await setup();
  const target = { id: 22, type: 'MediaItem', path: base + '/MediaLibrary/movie' };
  dispatch = (_, request) => {
    const params = new URL(request.url).searchParams;
    if (!params.has('query')) return { Id: 22, Type: target.type, Path: target.path };
    assert.match(params.get('query'), /\+MediaItem:22 .*AUTOFILTERS:OFF.*LIFESPAN:OFF/);
    assert.equal(params.get('$top'), '1');
    return { results: [{ Id: 91 }] };
  };
  await assert.rejects(editor.deleteEditorContent(target), /from its timelines/);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET']);
});
