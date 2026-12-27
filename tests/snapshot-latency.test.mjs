import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from '../client/node_modules/typescript/lib/typescript.js';
import { StockRepository } from '../client/api/stock-repository.mjs';
import { DomainError } from '../client/domain/content.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const root = '/Root/Content/SnapshotFixture';
const missing = () => new DomainError('target_unavailable', 'Absent fixture storage.', 404);
function stockFixture(dispatch, fields = {}) {
  const owner = { Id: 10, ParentId: 2, Name: 'media', Path: root + '/MediaLibrary/media', Type: 'MediaItem',
    ModificationDate: '2026-12-01T00:00:00Z', Version: 'V1.0', Title: 'Preserved original',
    CoverImageBin: { __mediaresource: { content_type: 'image/png', media_src: 'original', media_etag: 'etag' } }, AllowedChildTypes: { results: [] }, ...fields };
  const repo = new StockRepository({ projectRoot: root, repositoryUrl: 'https://snapshot.fixture.invalid' }, { mode: 'Bearer', value: 'fixture-caller' });
  const calls = [];
  const send = async label => {
    assert.deepEqual(repo.credential, { mode: 'Bearer', value: 'fixture-caller' });
    calls.push(label); await dispatch(label);
  };
  repo.api = async (target, operation, options) => {
    assert.equal(operation, null, 'only exact caller reads are used');
    if (typeof target === 'number') {
      assert.equal(target, 10); assert.equal(options.query.$expand, 'AllowedChildTypes,MediaItem'); assert.equal(Object.hasOwn(options.query, '$select'), false);
      await send('full'); return structuredClone(owner);
    }
    assert.ok([owner.Path + '/(images)', owner.Path + '/_images'].includes(target));
    await send(target.endsWith('/(images)') ? 'canonical' : 'legacy'); throw missing();
  };
  repo.request = async (url, options) => {
    assert.equal(url, repo.binaryUrl(owner.Id)); assert.deepEqual(options, { method: 'HEAD', maxBytes: 0 });
    await send('head'); return { headers: { 'content-length': '64' } };
  };
  return { repo, calls, step: send };
}

async function readInControlledWaves(serialControl) {
  const waiting = [], waves = [], headFinished = deferred();
  const { repo, step } = stockFixture(label => {
    const gate = deferred(); waiting.push({ label, gate }); return gate.promise;
  });
  const request = repo.request.bind(repo);
  repo.request = async (...args) => { try { return await request(...args); } finally { headFinished.resolve(); } };
  if (serialControl) {
    // Restore the previous header GET and HEAD-before-selection dependencies.
    const api = repo.api.bind(repo);
    repo.api = async (...args) => { if (typeof args[0] === 'number') await step('header'); return api(...args); };
    const selection = repo.images.selection.bind(repo.images);
    repo.images.selection = async owner => { await headFinished.promise; return selection(owner); };
    const node = repo.images.node.bind(repo.images), canonicalFinished = deferred();
    repo.images.node = async target => {
      if (target.endsWith('/_images')) await canonicalFinished.promise;
      try { return await node(target); }
      finally { if (target.endsWith('/(images)')) canonicalFinished.resolve(); }
    };
  }
  let complete = false;
  const read = repo.read(10).finally(() => { complete = true; });
  for (let wave = 0; !complete && wave < 8; wave++) {
    await tick();
    if (complete) break;
    const active = waiting.splice(0); waves.push(active.map(item => item.label));
    for (const item of active) item.gate.resolve();
  }
  assert.equal(complete, true, 'the controlled read must finish within its bounded dependency graph');
  return { snapshot: await read, waves };
}

test('one exact GET and parallel image discovery reduce five controlled round trips to two with identical snapshots', async () => {
  const before = await readInControlledWaves(true), after = await readInControlledWaves(false);
  assert.deepEqual(before.waves, [['header'], ['full'], ['head'], ['canonical'], ['legacy']]);
  assert.deepEqual(after.waves, [['full'], ['head', 'canonical', 'legacy']]);
  assert.deepEqual(after.snapshot, before.snapshot);
  assert.equal(after.snapshot.CoverImageBin.Size, 64); assert.deepEqual(after.snapshot.image, { state: 'legacy' });
});

for (const firstFailure of ['head', 'canonical']) test(`snapshot ${firstFailure} failure drains the other branch and preserves HEAD-first errors`, async () => {
  const head = deferred(), canonical = deferred(), headError = new DomainError('backend_denied', 'HEAD denied.', 403),
    storageError = new DomainError('backend_failure', 'Storage failed.', 502);
  const f = stockFixture(label => label === 'head' ? head.promise : label === 'canonical' ? canonical.promise : undefined);
  let complete = false;
  const outcome = f.repo.read(10).then(value => ({ value }), error => ({ error })).finally(() => { complete = true; });
  await tick(); assert.deepEqual(f.calls, ['full', 'head', 'canonical', 'legacy']);
  if (firstFailure === 'head') head.reject(headError); else canonical.reject(storageError);
  await tick(); assert.equal(complete, false, 'a failed branch cannot abandon dispatched reads');
  if (firstFailure === 'head') canonical.reject(storageError); else head.reject(headError);
  assert.equal((await outcome).error, headError); assert.equal(f.calls.includes('legacy'), true);
});

test('denied canonical storage remains blocked despite the speculative legacy probe', async () => {
  const f = stockFixture(label => { if (label === 'canonical') throw new DomainError('backend_denied', 'Storage denied.', 403); });
  const snapshot = await f.repo.read(10);
  assert.deepEqual(snapshot.image, { state: 'blocked' }); assert.equal(snapshot.ImageStorageEnabled, true);
  assert.equal(f.calls.includes('legacy'), true); assert.equal(snapshot.CoverImageBin.Size, 64);
  const internal = await f.repo.read(10, { image: false }); assert.equal(internal.revision, snapshot.revision); assert.equal(Object.hasOwn(internal, 'image'), false);
});

test('a HEAD denial also drains presentation work already started after storage discovery', async () => {
  const head = deferred(), presentation = deferred(), denied = new DomainError('backend_denied', 'HEAD denied.', 403);
  const f = stockFixture(label => label === 'head' ? head.promise : undefined);
  let presentationStarted = false, complete = false;
  f.repo.images.presentation = async () => { presentationStarted = true; return presentation.promise; };
  const outcome = observe(f.repo.read(10)).finally(() => { complete = true; });
  await tick(); assert.equal(presentationStarted, true); head.reject(denied);
  await tick(); assert.equal(complete, false);
  presentation.reject(new DomainError('backend_failure', 'Presentation failed.', 502));
  assert.equal((await outcome).error, denied);
});

test('one exact entry GET preserves the expanded reference and excludes unknown repository fields', async () => {
  const f = stockFixture(() => {}, { Type: 'TimelineEntry', Path: root + '/Timelines/timeline/entry', CoverImageBin: null,
    MediaItem: { Id: 20, Title: 'Reference title stays private to its own projection' }, ExtraField: 'not public' });
  const value = await f.repo.read(10);
  assert.deepEqual(f.calls, ['full']); assert.equal(value.MediaItem, 20); assert.equal(Object.hasOwn(value, 'ExtraField'), false);
  assert.equal(Object.hasOwn(value, 'CoverImageBin'), false); assert.equal(Object.hasOwn(value, 'image'), false);
});

for (const [label, fields, options, code] of [
  ['different numeric ID', { Id: 11 }, {}, 'revision_conflict'],
  ['unknown type', { Type: 'UntrustedType' }, {}, 'project_boundary'],
  ['outside path', { Path: '/Root/Content/Other/MediaLibrary/media' }, {}, 'project_boundary'],
  ['wrong expected type', {}, { expectedType: 'Timeline' }, 'project_boundary'],
  ['missing ID even for a parent root', { Id: undefined, Type: 'Folder', Path: root }, { parent: true }, 'invalid_target'],
  ['invalid parent type', {}, { parent: true }, 'invalid_parent'],
]) test(`single-GET snapshots reject ${label} before binary or storage reads`, async () => {
  const f = stockFixture(() => {}, fields);
  await assert.rejects(f.repo.read(10, options), error => error.code === code);
  assert.deepEqual(f.calls, ['full']);
});

test('single-GET parent snapshots preserve only container headers and version stamps', async () => {
  const f = stockFixture(() => {}, { Type: 'Folder', Path: root, CoverImageBin: null, Title: 'not a parent snapshot field' });
  const value = await f.repo.read(10, { parent: true });
  assert.deepEqual(f.calls, ['full']); assert.equal(value.Id, 10); assert.equal(value.Type, 'Folder'); assert.equal(value.Path, root);
  assert.equal(Object.hasOwn(value, 'Title'), false); assert.equal(Object.hasOwn(value, 'image'), false);
});

test('exact content denial is propagated without probing a binary or either storage path', async () => {
  const denied = new DomainError('backend_denied', 'Exact content denied.', 403), f = stockFixture(label => { if (label === 'full') throw denied; });
  await assert.rejects(f.repo.read(10), error => error === denied); assert.deepEqual(f.calls, ['full']);
});

function listFixture(ids) {
  const repo = new StockRepository({ projectRoot: root, repositoryUrl: 'https://snapshot.fixture.invalid' }, { mode: 'Bearer', value: 'fixture-caller' });
  const started = [], gates = new Map(), collections = []; let active = 0, peak = 0;
  repo.collection = async (path, query) => { collections.push({ path, query }); return { results: ids.map(Id => ({ Id })) }; };
  repo.read = async id => {
    started.push(id); active++; peak = Math.max(peak, active); const gate = deferred(); gates.set(id, gate);
    try { await gate.promise; return { Id: id }; } finally { active--; }
  };
  return { repo, started, gates, collections, active: () => active, peak: () => peak };
}

test('native lists bound complete reads to four and retain page order despite out-of-order completions', async () => {
  const ids = [15, 11, 14, 12, 13, 16], f = listFixture(ids), read = f.repo.list('MediaItem', { skip: 10, top: 6, search: 'title' });
  await tick(); assert.deepEqual(f.started, ids.slice(0, 4)); assert.equal(f.active(), 4);
  f.gates.get(11).resolve(); await tick(); assert.deepEqual(f.started, ids.slice(0, 5));
  f.gates.get(14).resolve(); await tick(); assert.deepEqual(f.started, ids);
  for (const id of [16, 13, 12, 15]) f.gates.get(id).resolve();
  const result = await read; assert.deepEqual(result.items.map(row => row.Id), ids); assert.equal(f.peak(), 4); assert.equal(f.active(), 0);
  assert.deepEqual(result.page, { skip: 10, top: 6, nextSkip: 16 });
  assert.equal(f.collections[0].path, root + '/MediaLibrary'); assert.equal(f.collections[0].query.$select, 'Id');
});

test('31 native list entries require eight controlled read waves instead of 31 serial reads', async () => {
  const ids = Array.from({ length: 31 }, (_, index) => index + 1), f = listFixture(ids), waves = [];
  let complete = false; const read = f.repo.list('TimelineEntry', { top: 31 }).finally(() => { complete = true; });
  for (let wave = 0; !complete && wave < 10; wave++) {
    await tick(); if (complete) break;
    const pending = [...f.gates.entries()].filter(([, gate]) => !gate.released); waves.push(pending.map(([id]) => id));
    for (const [, gate] of pending.reverse()) { gate.released = true; gate.resolve(); }
  }
  assert.equal(complete, true); assert.deepEqual(waves.map(wave => wave.length), [4, 4, 4, 4, 4, 4, 4, 3]);
  assert.deepEqual((await read).items.map(row => row.Id), ids); assert.equal(f.peak(), 4);
});

for (const status of [403, 404]) test(`native lists skip HTTP ${status} races without exposing rows or changing successful order`, async () => {
  const f = listFixture([1, 2, 3, 4, 5, 6]), failure = new DomainError('fixture_denial', 'Row became unreadable.', status);
  const read = f.repo.list('MediaItem', { top: 6 }); await tick(); f.gates.get(2).reject(failure); await tick();
  assert.deepEqual(f.started, [1, 2, 3, 4, 5]); f.gates.get(5).resolve(); await tick();
  assert.deepEqual(f.started, [1, 2, 3, 4, 5, 6]);
  for (const id of [6, 4, 3, 1]) f.gates.get(id).resolve();
  const result = await read; assert.deepEqual(result.items.map(row => row.Id), [1, 3, 4, 5, 6]);
  assert.equal(result.items.some(row => row.Id === 2), false); assert.equal(f.peak(), 4); assert.equal(f.active(), 0);
  assert.deepEqual(result.page, { skip: 0, top: 6, nextSkip: 6 });
});

test('native list HTTP 502 failure drains started reads and returns no partial list', async () => {
  const status = 502;
  const f = listFixture([1, 2, 3, 4, 5, 6]), failure = new DomainError('fixture_failure', 'Exact read failed.', status);
  let complete = false; const result = observe(f.repo.list('MediaItem')).finally(() => { complete = true; });
  await tick(); f.gates.get(2).reject(failure); await tick();
  assert.equal(complete, false); assert.deepEqual(f.started, [1, 2, 3, 4]);
  for (const id of [1, 3, 4]) f.gates.get(id).resolve();
  const outcome = await result; assert.equal(outcome.error, failure); assert.equal(Object.hasOwn(outcome, 'value'), false);
  assert.deepEqual(f.started, [1, 2, 3, 4]); assert.equal(f.active(), 0);
});

test('native list failures retain earliest input precedence after all started workers finish', async () => {
  const f = listFixture([1, 2, 3, 4, 5]), first = new DomainError('backend_failure', 'First input failed.', 502), later = new DomainError('repository_transport', 'Later input failed.', 503);
  const result = observe(f.repo.list('MediaItem')); await tick(); f.gates.get(2).reject(later); await tick();
  f.gates.get(1).reject(first); f.gates.get(3).resolve(); f.gates.get(4).resolve();
  assert.equal((await result).error, first); assert.deepEqual(f.started, [1, 2, 3, 4]);
});

test('native lists validate all returned IDs before any exact content read', async () => {
  const f = listFixture([1, null, 3]);
  await assert.rejects(f.repo.list('MediaItem'), error => error.code === 'invalid_target'); assert.deepEqual(f.started, []);
});

const source = fs.readFileSync(new URL('../client/services/nativeApi.ts', import.meta.url), 'utf8')
  .replace("import { environment } from '../configuration';", 'const environment=globalThis.__snapshotLatencyEnvironment;')
  .replace(/import\.meta\.env\.[A-Z_]+/g, 'undefined');
let fixtureId = 0;
const snapshot = (Id, title = 'fresh') => ({ Id, Type: 'MediaItem', Path: root + '/MediaLibrary/' + Id, revision: 'sha256:' + 'a'.repeat(64), Title: title });
async function browserFixture(t) {
  const previous = { fetch: globalThis.fetch, window: globalThis.window, environment: globalThis.__snapshotLatencyEnvironment };
  t.after(() => { globalThis.fetch = previous.fetch; globalThis.window = previous.window; globalThis.__snapshotLatencyEnvironment = previous.environment; });
  globalThis.window = { location: { origin: 'https://ui.fixture.invalid' } };
  globalThis.__snapshotLatencyEnvironment = { repositoryUrl: 'https://repo.fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: root, writable: true };
  const compiled = ts.transpileModule(source + '\n// snapshot fixture ' + ++fixtureId, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const native = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
  let token = 'first-caller'; const calls = [];
  native.configureNativeAuth(() => token);
  globalThis.fetch = (url, init) => {
    const path = new URL(url).pathname, input = JSON.parse(init.body), gate = deferred(), headers = new Headers(init.headers);
    assert.ok(['/api/v1/snapshots', '/api/v1/lookup', '/api/v1/plans'].includes(path) || /^\/api\/v1\/plans\/[A-Za-z0-9_-]+\/apply$/.test(path));
    assert.equal(headers.get('x-timeline-project'), root); assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit');
    calls.push({ path, input, headers, token: headers.get('authorization'), gate }); return gate.promise;
  };
  const reply = (index, values, status = 200) => calls[index].gate.resolve(Response.json(status === 200 ? { data: values } : { error: { code: 'backend_denied', message: 'Fixture denied.' } }, { status }));
  return { native, calls, reply, setToken: value => { token = value; } };
}
const observe = promise => promise.then(value => ({ value }), error => ({ error }));

test('metadata batches skip size and presentation without changing the owner revision', async () => {
  const full = stockFixture(() => {}), lean = stockFixture(() => {});
  lean.repo.images.presentation = () => assert.fail('Unexpected presentation read');
  const owner = await full.repo.read(10);
  const [metadata] = await lean.repo.readMany([10], { image: false, binarySize: false });
  assert.equal(metadata.revision, owner.revision);
  assert.equal(metadata.Title, owner.Title);
  assert.equal(metadata.image, undefined);
  assert.equal(metadata.CoverImageBin.Size, undefined);
  assert.equal(lean.calls.includes('head'), false);
});

test('metadata batches leave pending and cached editor reads alone', async t => {
  const f = await browserFixture(t);
  const full = f.native.nativeSnapshots([1]);
  const lean = f.native.nativeSnapshots([1], { includeImages: false });
  await tick();
  assert.deepEqual(f.calls.map(call => call.input), [{ ids: [1] }, { ids: [1], includeImages: false }]);
  f.reply(0, [snapshot(1, 'editor')]); await full;
  f.reply(1, [snapshot(1, 'preview')]); assert.equal((await lean)[0].Title, 'preview');
  assert.equal(f.native.cachedNativeSnapshot(1).Title, 'editor');
});

test('overlapping snapshot batches share only unfinished IDs and retain each caller order', async t => {
  const f = await browserFixture(t), first = f.native.nativeSnapshots([2, 1, 2]), second = f.native.nativeSnapshots([1, 3]);
  await tick(); assert.deepEqual(f.calls.map(call => call.input.ids), [[2, 1], [3]]);
  f.reply(1, [snapshot(3)]); f.reply(0, [snapshot(2), snapshot(1)]);
  assert.deepEqual((await first).map(row => row.Id), [2, 1]); assert.deepEqual((await second).map(row => row.Id), [1, 3]);
  const fresh = f.native.nativeSnapshots([1]); await tick(); assert.deepEqual(f.calls[2].input.ids, [1]);
  f.reply(2, [snapshot(1, 'changed')]); assert.equal((await fresh)[0].Title, 'changed');
});

test('a shared denial is not retained and a later batch performs a fresh caller read', async t => {
  const f = await browserFixture(t), first = observe(f.native.nativeSnapshots([1])), second = observe(f.native.nativeSnapshots([1]));
  await tick(); assert.equal(f.calls.length, 1); f.reply(0, undefined, 403);
  assert.equal((await first).error.code, 'backend_denied'); assert.equal((await second).error.code, 'backend_denied');
  const retry = f.native.nativeSnapshots([1]); await tick(); assert.equal(f.calls.length, 2);
  f.reply(1, [snapshot(1)]); assert.equal((await retry)[0].Id, 1);
});

test('same-token invalidation rejects old batches and their cleanup cannot erase a newer flight', async t => {
  const f = await browserFixture(t), old = observe(f.native.nativeSnapshots([1])); await tick();
  f.native.invalidateNativeSnapshots(); const current = f.native.nativeSnapshots([1]); await tick();
  f.reply(0, [snapshot(1, 'old')]); assert.equal((await old).error.code, 'native_snapshot_invalidated');
  assert.equal(f.native.cachedNativeSnapshot(1), undefined);
  const joined = f.native.nativeSnapshots([1]); await tick(); assert.equal(f.calls.length, 2);
  f.reply(1, [snapshot(1, 'current')]);
  assert.equal((await current)[0].Title, 'current'); assert.equal((await joined)[0].Title, 'current');
});

test('a successful apply expires pre-write snapshot flights before a post-write read', async t => {
  const f = await browserFixture(t), old = observe(f.native.nativeSnapshots([1])); await tick();
  const apply = f.native.applyNativeCommands([{ action: 'update', targetId: 1, expectedRevision: snapshot(1).revision, fields: { Title: 'changed' } }]);
  await tick(); assert.equal(f.calls[1].path, '/api/v1/plans'); f.reply(1, { id: 'fixture-plan' });
  await tick(); assert.equal(f.calls[2].path, '/api/v1/plans/fixture-plan/apply');
  f.reply(2, { ok: true, completed: [{ result: { id: 1, revision: snapshot(1).revision } }] }); await apply;
  const current = f.native.nativeSnapshots([1]); await tick(); assert.equal(f.calls.length, 4);
  f.reply(0, [snapshot(1, 'old')]); assert.equal((await old).error.code, 'native_snapshot_invalidated');
  f.reply(3, [snapshot(1, 'changed')]); assert.equal((await current)[0].Title, 'changed');
});

test('apply dispatch fences an earlier lookup before its receipt is available', async t => {
  const f = await browserFixture(t), old = observe(f.native.nativeSnapshot(1, { refresh: true })); await tick();
  let finished = false;
  const apply = f.native.applyNativeCommands([{ action: 'update', targetId: 1, expectedRevision: snapshot(1).revision, fields: { Title: 'changed' } }]).finally(() => { finished = true; });
  await tick(); f.reply(1, { id: 'dispatch-boundary-plan' }); await tick();
  assert.equal(f.calls[2].path, '/api/v1/plans/dispatch-boundary-plan/apply');
  f.reply(0, snapshot(1, 'old before receipt'));
  assert.equal((await old).error?.code, 'native_snapshot_invalidated'); assert.equal(f.native.cachedNativeSnapshot(1), undefined); assert.equal(finished, false);
  f.reply(2, { ok: true, completed: [{ result: { id: 1, revision: snapshot(1).revision } }] }); await apply;
});

for (const outcome of ['partial receipt', 'uncertain transport']) test(`apply ${outcome} expires old batch and during-apply lookup flights while retaining its exact recovery key`, async t => {
  const f = await browserFixture(t), old = observe(f.native.nativeSnapshots([1])); await tick();
  const commands = [
    { action: 'update', targetId: 1, expectedRevision: snapshot(1).revision, fields: { Title: 'changed first item' } },
    { action: 'update', targetId: 2, expectedRevision: snapshot(2).revision, fields: { Title: 'second item may fail' } },
  ];
  const apply = observe(f.native.applyNativeCommands(commands)); await tick();
  f.reply(1, { id: 'exact-recovery-plan' }); await tick();
  const originalApply = f.calls[2]; assert.equal(originalApply.path, '/api/v1/plans/exact-recovery-plan/apply');
  assert.ok(originalApply.headers.get('idempotency-key'));
  const during = observe(f.native.nativeSnapshot(1, { refresh: true })); await tick(); assert.equal(f.calls[3].path, '/api/v1/lookup');
  if (outcome === 'partial receipt') {
    f.reply(2, { ok: false, completed: [{ index: 0, result: { id: 1, revision: snapshot(1).revision } }], notApplied: [1],
      error: { code: 'revision_conflict', message: 'Second mutation failed after the first completed.', status: 409 } });
  } else originalApply.gate.reject(new TypeError('Connection lost after possible dispatch.'));
  const failure = (await apply).error;
  if (outcome === 'partial receipt') { assert.equal(failure.code, 'revision_conflict'); assert.equal(failure.applyResult.completed[0].result.id, 1); }
  else { assert.equal(failure.transportFailure, true); assert.equal(failure.planId, 'exact-recovery-plan'); assert.equal(failure.recoverable, true); }

  const fresh = observe(f.native.nativeSnapshots([1])); await tick();
  const sentFreshRead = f.calls.length === 5 && f.calls[4].path === '/api/v1/snapshots';
  f.reply(0, [snapshot(1, 'old before apply')]); f.reply(3, snapshot(1, 'old during apply'));
  assert.equal((await old).error?.code, 'native_snapshot_invalidated', 'a pre-apply flight cannot publish or repopulate the cache');
  assert.equal((await during).error?.code, 'native_snapshot_invalidated', 'completion must also expire flights started during apply');
  assert.equal(f.native.cachedNativeSnapshot(1), undefined); assert.equal(sentFreshRead, true, 'the post-failure read must dispatch fresh HTTP');
  const joined = f.native.nativeSnapshots([1]); await tick(); assert.equal(f.calls.length, 5, 'old cleanup cannot remove the fresh flight');
  f.reply(4, [snapshot(1, 'fresh after failure')]);
  assert.equal((await fresh).value[0].Title, 'fresh after failure'); assert.equal((await joined)[0].Title, 'fresh after failure');

  const retry = f.native.applyNativeCommands(commands); await tick();
  assert.equal(f.calls.length, 6); assert.equal(f.calls[5].path, originalApply.path, 'recovery must reuse the saved plan');
  assert.equal(new Headers(f.calls[5].headers).get('idempotency-key'), new Headers(originalApply.headers).get('idempotency-key'), 'recovery must retain the exact key');
  f.reply(5, { ok: true, completed: [{ result: { id: 1, revision: snapshot(1).revision } }, { result: { id: 2, revision: snapshot(2).revision } }] });
  assert.equal((await retry).ok, true); assert.equal(f.calls.filter(call => call.path === '/api/v1/plans').length, 1);
});

test('an earlier identity apply failure cannot invalidate the next identity snapshot flight', async t => {
  const f = await browserFixture(t), apply = observe(f.native.applyNativeCommands([{ action: 'update', targetId: 1, expectedRevision: snapshot(1).revision, fields: { Title: 'first caller change' } }]));
  await tick(); f.reply(0, { id: 'first-caller-plan' }); await tick();
  f.setToken('second-caller'); const current = f.native.nativeSnapshots([1]); await tick();
  f.calls[1].gate.reject(new TypeError('First caller lost transport.'));
  const failure = (await apply).error; assert.equal(failure.transportFailure, true); assert.equal(failure.planId, undefined);
  const joined = f.native.nativeSnapshots([1]); await tick(); assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].token, 'Bearer second-caller'); f.reply(2, [snapshot(1, 'second caller snapshot')]);
  assert.equal((await current)[0].Title, 'second caller snapshot'); assert.equal((await joined)[0].Title, 'second caller snapshot');
});

test('identity changes and a return to the original token cannot reuse an earlier snapshot flight', async t => {
  const f = await browserFixture(t), first = observe(f.native.nativeSnapshots([1])); await tick();
  f.setToken('second-caller'); const second = observe(f.native.nativeSnapshots([1])); await tick();
  f.setToken('first-caller'); const third = f.native.nativeSnapshots([1]); await tick();
  assert.deepEqual(f.calls.map(call => call.token), ['Bearer first-caller', 'Bearer second-caller', 'Bearer first-caller']);
  f.reply(0, [snapshot(1, 'first-old')]); f.reply(1, [snapshot(1, 'second-old')]);
  assert.equal((await first).error.code, 'native_snapshot_invalidated'); assert.equal((await second).error.code, 'identity_changed');
  assert.equal(f.native.cachedNativeSnapshot(1), undefined);
  f.reply(2, [snapshot(1, 'current')]); assert.equal((await third)[0].Title, 'current');
});

test('lookup flights share normalized targets but retain parent mode and refresh semantics', async t => {
  const f = await browserFixture(t), first = f.native.nativeSnapshot(1, { refresh: true }), second = f.native.nativeSnapshot('1', { refresh: true }), parent = f.native.nativeSnapshot(1, { parent: true, refresh: true });
  await tick(); assert.equal(f.calls.length, 2); assert.equal(f.calls[1].input.parent, true);
  f.reply(0, snapshot(1)); f.reply(1, snapshot(1)); await Promise.all([first, second, parent]);
  const refreshed = f.native.nativeSnapshot(1, { refresh: true }); await tick(); assert.equal(f.calls.length, 3);
  f.reply(2, snapshot(1, 'changed')); assert.equal((await refreshed).Title, 'changed');
});

test('invalidating a pending lookup prevents it from repopulating the editor cache', async t => {
  const f = await browserFixture(t), old = observe(f.native.nativeSnapshot(1, { refresh: true })); await tick();
  f.native.invalidateNativeSnapshots(); f.reply(0, snapshot(1, 'old'));
  assert.equal((await old).error.code, 'native_snapshot_invalidated'); assert.equal(f.native.cachedNativeSnapshot(1), undefined);
});

test('large batches keep the existing 100-ID sequential boundary while sharing queued IDs', async t => {
  const f = await browserFixture(t), ids = Array.from({ length: 101 }, (_, index) => index + 1), all = f.native.nativeSnapshots(ids), last = f.native.nativeSnapshots([101]);
  await tick(); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].input.ids.length, 100);
  f.reply(0, ids.slice(0, 100).map(id => snapshot(id))); await tick();
  assert.equal(f.calls.length, 2); assert.deepEqual(f.calls[1].input.ids, [101]);
  f.reply(1, [snapshot(101)]); assert.deepEqual((await all).map(row => row.Id), ids); assert.equal((await last)[0].Id, 101);
});

test('a failed chunk stops queued batches, rejects joined readers and permits a fresh retry', async t => {
  const f = await browserFixture(t), ids = Array.from({ length: 101 }, (_, index) => index + 1), all = observe(f.native.nativeSnapshots(ids)), last = observe(f.native.nativeSnapshots([101]));
  await tick(); f.reply(0, undefined, 403);
  assert.equal((await all).error.code, 'backend_denied'); assert.equal((await last).error.code, 'backend_denied'); assert.equal(f.calls.length, 1);
  const retry = f.native.nativeSnapshots([101]); await tick(); assert.equal(f.calls.length, 2);
  f.reply(1, [snapshot(101)]); assert.equal((await retry)[0].Id, 101);
});

test('a malformed batch cannot be assigned to different requested IDs or cached', async t => {
  const f = await browserFixture(t), read = observe(f.native.nativeSnapshots([1, 2])); await tick();
  f.reply(0, [snapshot(2), snapshot(1)]); assert.equal((await read).error.code, 'native_snapshot_batch_invalid');
  assert.equal(f.native.cachedNativeSnapshot(1), undefined); assert.equal(f.native.cachedNativeSnapshot(2), undefined);
  const retry = f.native.nativeSnapshots([1, 2]); await tick(); assert.equal(f.calls.length, 2);
  f.reply(1, [snapshot(1), snapshot(2)]); assert.deepEqual((await retry).map(row => row.Id), [1, 2]);
});
