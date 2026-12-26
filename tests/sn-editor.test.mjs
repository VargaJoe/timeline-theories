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
  const body = await request.json();
  calls.push({ method: request.method, body, auth: request.headers.get('authorization') });
  const result = await dispatch(body);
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
  const editor = await import(compile('services/snEditor.ts', {
    '@sensenet/client-core': sdk, '../configuration': config, '../domain/content.mjs': file('domain/content.mjs').href,
    '../projectPaths': compile('projectPaths.ts', { './configuration': config }),
    './displayRepository': display, './authConfigService': provider, './nativeApi': api, './contentValues': compile('services/contentValues.ts'),
  }, flag));
  const auth = await import(display);
  auth.setRepositoryAccessToken('editor');
  return { ...editor, ...auth, ...await import(provider), ...await import(api) };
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
  assert.equal(saved.needsOrderBaseline, true);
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

test('entry mutations enforce project membership and leave deletes to the coordinated path', async () => {
  const editor = await setup();
  assert.equal(editor.removeEntry, undefined);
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
