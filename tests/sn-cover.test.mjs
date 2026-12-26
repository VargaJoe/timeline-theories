import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from '../client/node_modules/typescript/lib/typescript.js';

const root = '/Root/Content/demo';
const media = { Id: 31, ParentId: 7, Type: 'MediaItem', Name: 'item', Path: root + '/MediaLibrary/item' };
const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const cover = new File([png], 'local.png', { type: 'image/png' });
const calls = [];
let owner, onRead, receipt;
async function http(input, init) {
  const request = new Request(input, init);
  calls.push(request);
  if (request.method === 'GET') {
    onRead?.();
    return Response.json({ d: owner });
  }
  return receipt ?? Response.json({ ...owner, Url: owner.Path, Length: cover.size });
}
globalThis.window = { location: { origin: 'https://app.invalid' }, fetch: http };
globalThis.fetch = http;

const file = path => new URL('../client/' + path, import.meta.url);
const url = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const config = url(`export const repositoryUrl = 'https://cms.invalid';
  export const environment = { authType: 'SNAuth', writable: true, repositoryUrl, projectRoot: '${root}' };`);
const imports = {
  '@sensenet/client-core': file('node_modules/@sensenet/client-core/dist/cjs/index.js').href,
  '../domain/content.mjs': file('domain/content.mjs').href, '../domain/exchange.mjs': file('domain/exchange.mjs').href,
  './configuration': config, '../configuration': config,
};
function compile(path) {
  let code = fs.readFileSync(file(path + '.ts'), 'utf8').replace(/import\.meta\.env\.[A-Z_]+/g, 'undefined');
  for (const [name, target] of Object.entries(imports)) code = code.replaceAll("from '" + name + "'", "from '" + target + "'");
  return url(ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
}
imports['../projectPaths'] = compile('projectPaths');
for (const name of ['displayRepository', 'authConfigService', 'nativeApi', 'contentValues', 'snEditor']) {
  imports['./' + name] = compile('services/' + name);
}
const { uploadEditorCover } = await import(compile('services/snCover'));
const { setRepositoryAccessToken } = await import(imports['./displayRepository']);
test.beforeEach(() => {
  calls.length = 0;
  owner = media;
  receipt = onRead = undefined;
  setRepositoryAccessToken('editor');
});

test('one authenticated owner read and one stock SDK multipart upload for each cover type', async () => {
  for (owner of [media, { ...media, Type: 'BookMediaItem', Path: root + '/MediaLibrary/books/item' },
    { ...media, Type: 'Timeline', Path: root + '/Timelines/item' }]) {
    calls.length = 0;
    await uploadEditorCover(31, cover, owner.Type);
    assert.deepEqual(calls.map(request => request.method), ['GET', 'POST']);
    for (const request of calls) {
      assert.equal(request.headers.get('authorization'), 'Bearer editor');
      assert.equal(request.redirect, 'error');
    }
    assert.match(calls[0].url, /\/content\(31\)\?/i);
    assert.match(calls[1].url, /\/content\(7\)\/upload$/i);
    const form = await calls[1].formData();
    assert.equal(form.get('ContentId'), '31');
    assert.equal(form.get('PropertyName'), 'CoverImageBin');
    assert.equal(form.get('ContentType'), owner.Type);
    assert.equal(form.get('Overwrite'), 'true');
    assert.equal(form.get('FileName'), owner.Name);
    assert.equal(form.get('cover.png').type, cover.type);
    assert.deepEqual(new Uint8Array(await form.get('cover.png').arrayBuffer()), png);
  }
});

test('a cover at the size limit uses one request with the owner ID, even above the SDK chunk threshold', async () => {
  const file = new File([png, new Uint8Array(10 * 1024 * 1024 - png.length)], 'large.png', { type: 'image/png' });
  receipt = Response.json({ ...media, Url: media.Path, Length: file.size });
  await uploadEditorCover(31, file, 'MediaItem');
  assert.deepEqual(calls.map(request => request.method), ['GET', 'POST']);
  const form = await calls[1].formData();
  assert.equal(form.get('ContentId'), '31');
  assert.equal(form.get('cover.png').size, file.size);
});

test('invalid images stop before a repository request', async () => {
  for (const file of [new File([], 'empty.png', { type: 'image/png' }),
    new File(['invalid'], 'wrong.png', { type: 'image/png' }),
    new File([png], 'wrong.jpg', { type: 'image/jpeg' }),
    new File([png, new Uint8Array(10 * 1024 * 1024)], 'large.png', { type: 'image/png' })]) {
    await assert.rejects(uploadEditorCover(31, file, 'MediaItem'));
  }
  assert.equal(calls.length, 0);
});

test('wrong owner, project, type, parent or changed session prevents upload', async () => {
  for (const change of [{ Id: 32 }, { Path: root + '/MediaLibrary2/item' }, { Type: 'Timeline' }, { ParentId: 0 }]) {
    owner = { ...media, ...change };
    await assert.rejects(uploadEditorCover(31, cover, 'MediaItem'));
  }
  owner = media;
  onRead = () => setRepositoryAccessToken('other');
  await assert.rejects(uploadEditorCover(31, cover, 'MediaItem'), /context changed/);
  assert.ok(calls.every(request => request.method === 'GET'));
});

test('mismatched or denied upload is not reported as saved or retried', async () => {
  receipt = Response.json({ ...media, Url: media.Path, Length: cover.size, Id: 32 });
  await assert.rejects(uploadEditorCover(31, cover, 'MediaItem'), /Could not confirm/);
  receipt = Response.json({}, { status: 403 });
  await assert.rejects(uploadEditorCover(31, cover, 'MediaItem'), /Access denied/);
  assert.deepEqual(calls.map(request => request.method), ['GET', 'POST', 'GET', 'POST']);
});
