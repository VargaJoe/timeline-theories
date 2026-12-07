import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import test from 'node:test';
import { StockRepository } from '../client/api/stock-repository.mjs';
import { IMAGE_PROTOCOL } from '../client/api/image-assets.mjs';
import { DomainError } from '../client/domain/content.mjs';

const root = '/Root/Content/BulkSnapshotFixture';
const tick = () => new Promise(resolve => setImmediate(resolve));
const observe = promise => promise.then(value => ({ value }), error => ({ error }));
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function content(Id) {
  return { Id, Type: 'TimelineEntry', ParentId: 99, Name: 'entry' + Id, Path: root + '/Timelines/timeline/entry' + Id,
    DisplayName: 'Entry ' + Id, EntryLabel: ['mainstory'], MediaItem: { Id: 500 + Id, Title: 'separately projected' },
    ModificationDate: '2026-12-01T00:00:00Z', Version: 'V1.0', UnlistedSecret: 'not a snapshot field' };
}
function fixture(ids = [1, 2, 3]) {
  const rows = new Map(ids.map(id => [id, content(id)])), exact = [], queries = [];
  const repo = new StockRepository({ projectRoot: root, repositoryUrl: 'https://bulk.fixture.invalid' }, { mode: 'Bearer', value: 'caller' });
  repo.collection = async (path, query) => { queries.push({ path, query }); return { results: [...rows.values()].reverse().map(row => structuredClone(row)) }; };
  repo.api = async (id, operation, options) => {
    assert.equal(operation, null); assert.equal(options.query.$expand, 'AllowedChildTypes,MediaItem'); exact.push(id);
    if (!rows.has(id)) throw new DomainError('target_unavailable', 'Missing exact content.', 404);
    return structuredClone(rows.get(id));
  };
  return { repo, rows, exact, queries };
}

test('one bulk owner read retains complete snapshots, requested order, duplicates and independent values', async () => {
  const ids = [3, 1, 3, 2], before = fixture(), after = fixture();
  const baseline = await Promise.all(ids.map(id => before.repo.read(id))), values = await after.repo.readMany(ids);
  assert.deepEqual(values, baseline); assert.deepEqual(values.map(row => row.Id), ids); assert.deepEqual(after.exact, []);
  assert.equal(after.queries.length, 1); const { path, query } = after.queries[0];
  assert.equal(path, root); assert.equal(query.$expand, 'AllowedChildTypes,MediaItem'); assert.equal(query.metadata, 'no'); assert.equal(query.$top, 3);
  assert.match(query.query, /\+\(Id:3 Id:1 Id:2\)/); assert.equal(Object.hasOwn(query, '$select'), false);
  assert.equal(values[0].MediaItem, 503); assert.equal(Object.hasOwn(values[0], 'UnlistedSecret'), false);
  values[0].EntryLabel.push('other'); assert.deepEqual(values[2].EntryLabel, ['mainstory']);
});

test('index omissions use an exact caller read, including content newly missing from the index', async () => {
  const f = fixture(); f.repo.collection = async () => ({ results: [content(3), content(1)] });
  const values = await f.repo.readMany([3, 2, 1]); assert.deepEqual(values.map(row => row.Id), [3, 2, 1]); assert.deepEqual(f.exact, [2]);
});

for (const [status, code] of [[400, 'backend_failure'], [403, 'backend_denied'], [404, 'target_unavailable'], [413, 'target_limit'], [502, 'repository_limit'], [502, 'backend_contract']]) {
  test(`bulk query ${code}/${status} falls back to exact reads without widening target access`, async () => {
    const f = fixture(); f.repo.collection = async () => { throw new DomainError(code, 'Bulk query unavailable.', status); };
    assert.deepEqual((await f.repo.readMany([2, 1])).map(row => row.Id), [2, 1]); assert.deepEqual(f.exact, [2, 1]);
  });
}

for (const results of [[content(1), content(1)], [content(1), content(999)], [null]]) test('malformed or foreign bulk rows are discarded before exact fallback', async () => {
  const f = fixture(); f.repo.collection = async () => ({ results });
  assert.deepEqual((await f.repo.readMany([1, 2])).map(row => row.Id), [1, 2]); assert.deepEqual(f.exact, [1, 2]);
});

test('a bulk omission of See-only/Open-denied content remains an exact HTTP403 failure with no partial result', async () => {
  const f = fixture(), denied = new DomainError('backend_denied', 'Open denied.', 403);
  f.repo.collection = async () => ({ results: [content(1)] });
  f.repo.api = async id => { assert.equal(id, 2); throw denied; };
  const result = await observe(f.repo.readMany([1, 2])); assert.equal(result.error, denied); assert.equal(Object.hasOwn(result, 'value'), false);
});

test('oversized query URLs use exact reads without dispatching the unsupported query', async () => {
  const f = fixture(); f.repo.paths.root = '/Root/Content/' + 'x'.repeat(16000);
  f.repo.read = async Id => ({ Id }); f.repo.collection = async () => { assert.fail('oversized query dispatched'); };
  assert.deepEqual(await f.repo.readMany([2, 1]), [{ Id: 2 }, { Id: 1 }]);
});

test('bulk batches validate every ID before dispatch, and empty/singleton batches need no collection', async () => {
  const f = fixture(); assert.deepEqual(await f.repo.readMany([]), []); assert.equal((await f.repo.readMany([2]))[0].Id, 2);
  assert.equal(f.queries.length, 0); assert.deepEqual(f.exact, [2]);
  for (const ids of [[1, 0], Array(101).fill(1), null]) await assert.rejects(f.repo.readMany(ids), DomainError);
  assert.equal(f.queries.length, 0); assert.deepEqual(f.exact, [2]);
});

test('bulk projection retains the existing scope and version contract', async () => {
  for (const [fields, code] of [[{ Path: '/Root/Content/Other/Timelines/item' }, 'project_boundary'], [{ Type: 'ForeignType' }, 'project_boundary'], [{ Version: null }, 'backend_revision_unavailable']]) {
    const f = fixture([1, 2]); Object.assign(f.rows.get(2), fields);
    await assert.rejects(f.repo.readMany([1, 2]), error => error.code === code);
  }
});

test('bulk reads drain the eight started snapshots and retain earliest input failure without partial output', async () => {
  const ids = Array.from({ length: 10 }, (_, i) => i + 1), f = fixture(ids), gates = new Map(), started = [];
  f.repo.snapshot = async id => { started.push(id); const gate = deferred(); gates.set(id, gate); return gate.promise; };
  let complete = false; const result = observe(f.repo.readMany(ids)).finally(() => { complete = true; });
  await tick(); assert.deepEqual(started, ids.slice(0, 8));
  gates.get(5).reject(new DomainError('backend_failure', 'Later input.', 502)); await tick(); assert.equal(complete, false);
  const first = new DomainError('backend_denied', 'Earlier input.', 403); gates.get(2).reject(first); await tick(); assert.equal(complete, false);
  for (const id of [1, 3, 4, 6, 7, 8]) gates.get(id).resolve({ Id: id });
  const outcome = await result; assert.equal(outcome.error, first); assert.equal(Object.hasOwn(outcome, 'value'), false); assert.deepEqual(started, ids.slice(0, 8));
});

test('an aborted bulk query cannot start exact fallbacks', async () => {
  const f = fixture(), controller = new AbortController(); f.repo.config.signal = controller.signal;
  f.repo.collection = async () => { controller.abort(); throw new DomainError('function_deadline', 'Expired.', 409); };
  await assert.rejects(f.repo.readMany([1, 2]), error => error.code === 'function_deadline'); assert.deepEqual(f.exact, []);
});

function storageFixture() {
  const f = fixture(), owner = { Id: 10, Path: root + '/MediaLibrary/media' }, calls = [];
  const row = name => ({ Id: name === '(images)' ? 11 : 12, ParentId: owner.Id, Name: name, Path: owner.Path + '/' + name,
    Type: name === '(images)' ? 'SystemFolder' : 'Folder', IsSystemContent: name === '(images)',
    Description: JSON.stringify({ protocol: IMAGE_PROTOCOL, projectPath: root, ownerId: owner.Id, activeSetId: null, generationId: null, selectionRevision: 'b4656ae5-c006-4cdf-acbb-6d3bacf13989' }) });
  f.repo.images.node = async path => { calls.push(path); return row(path.endsWith('/(images)') ? '(images)' : '_images'); };
  return { ...f, owner, row, calls };
}

test('canonical denial drains an accessible legacy probe and remains blocked', async () => {
  const f = storageFixture(), legacy = deferred(), denied = new DomainError('backend_denied', 'Canonical Open denied.', 403);
  f.repo.images.node = async path => { f.calls.push(path); if (path.endsWith('/(images)')) throw denied; return legacy.promise; };
  let complete = false; const result = f.repo.images.selection(f.owner).finally(() => { complete = true; });
  await tick(); assert.equal(f.calls.length, 2); assert.equal(complete, false); legacy.resolve(f.row('_images'));
  assert.deepEqual(await result, { stamp: 'blocked', blocked: true });
});

test('successful canonical storage ignores but drains a failed speculative legacy probe', async () => {
  const f = storageFixture(), legacy = deferred(); f.repo.images.node = async path => path.endsWith('/(images)') ? f.row('(images)') : legacy.promise;
  let complete = false; const result = f.repo.images.storage(f.owner).finally(() => { complete = true; });
  await tick(); assert.equal(complete, false); legacy.reject(new DomainError('repository_transport', 'Unused legacy failed.', 502));
  assert.equal((await result).Name, '(images)');
});

test('canonical failures retain priority over legacy failures and canonical-only reads dispatch no legacy request', async () => {
  const f = storageFixture(), canonical = new DomainError('backend_failure', 'Canonical failed.', 502), legacy = new DomainError('backend_denied', 'Legacy denied.', 403);
  f.repo.images.node = async path => { f.calls.push(path); throw path.endsWith('/(images)') ? canonical : legacy; };
  await assert.rejects(f.repo.images.storage(f.owner), error => error === canonical); assert.equal(f.calls.length, 2);
  f.calls.length = 0; await assert.rejects(f.repo.images.storage(f.owner, { canonicalOnly: true }), error => error === canonical); assert.equal(f.calls.length, 1);
});

test('only canonical404 enables legacy selection; double404 retains the cached absence result', async () => {
  const f = storageFixture(), missing = new DomainError('target_unavailable', 'Missing.', 404);
  f.repo.images.node = async path => { f.calls.push(path); if (path.endsWith('/(images)')) throw missing; return f.row('_images'); };
  assert.equal((await f.repo.images.storage(f.owner)).Name, '_images');
  f.repo.images.invalidate(f.owner.Id); f.repo.images.node = async path => { f.calls.push(path); throw missing; };
  assert.equal(await f.repo.images.storage(f.owner), null); const count = f.calls.length;
  assert.equal(await f.repo.images.storage(f.owner), null); assert.equal(f.calls.length, count);
});

function mockTransport(t) {
  const pending = []; let active = 0, peak = 0, dispatched = 0;
  t.mock.method(https, 'request', (target, options, callback) => {
    const req = new EventEmitter(); req.setTimeout = () => req; req.destroy = error => req.emit('error', error);
    req.end = () => {
      dispatched++; active++; peak = Math.max(peak, active);
      pending.push(error => {
        active--;
        if (error) { req.emit('error', error); return; }
        const response = new EventEmitter(); response.statusCode = 200; response.headers = {};
        callback(response); response.emit('data', Buffer.from(JSON.stringify({ d: { Id: Number(target.pathname.match(/\((\d+)\)/)?.[1] || 1) } }))); response.emit('end');
      });
    };
    return req;
  });
  return { pending, active: () => active, peak: () => peak, dispatched: () => dispatched };
}

test('an invocation bounds real transport dispatch to16 across owner, anonymous and inventory reads', async t => {
  const transport = mockTransport(t), repo = new StockRepository({ repositoryUrl: 'https://limit.fixture.invalid', projectRoot: root, inventoryCredential: { mode: 'ApiKey', value: 'inventory' } }, { mode: 'Bearer', value: 'owner' });
  const inventory = repo.inventory(), reads = [];
  for (let id = 1; id <= 12; id++) reads.push(repo.api(id), inventory.api(id), repo.anonymousRead(id));
  const result = Promise.all(reads); await tick(); assert.equal(transport.active(), 16); assert.equal(transport.dispatched(), 16);
  while (transport.pending.length) { for (const finish of transport.pending.splice(0)) finish(); await tick(); }
  assert.equal((await result).length, 36); assert.equal(transport.peak(), 16); assert.equal(transport.dispatched(), 36);
});

test('queued transport checks cancellation before dispatch and released failures cannot leak a slot', async t => {
  const transport = mockTransport(t), controller = new AbortController(), repo = new StockRepository({ repositoryUrl: 'https://limit.fixture.invalid', projectRoot: root, signal: controller.signal }, null);
  const result = Promise.allSettled(Array.from({ length: 20 }, (_, i) => repo.api(i + 1))); await tick(); assert.equal(transport.dispatched(), 16);
  controller.abort(); for (const finish of transport.pending.splice(0)) finish(new DomainError('repository_transport', 'Interrupted.', 502));
  const outcomes = await result; assert.equal(transport.dispatched(), 16); assert.equal(outcomes.filter(row => row.reason?.code === 'function_deadline').length, 4);
  repo.config.signal = undefined; const retry = repo.api(100); await tick(); assert.equal(transport.dispatched(), 17); transport.pending.shift()(); assert.equal((await retry).Id, 100);
});

test('a saturated read queue cannot delay a mutation after its beforeWrite guard or bypass a rejected guard', async t => {
  const transport = mockTransport(t), repo = new StockRepository({ repositoryUrl: 'https://limit.fixture.invalid', projectRoot: root }, { mode: 'Bearer', value: 'owner' });
  const reads = Promise.all(Array.from({ length: 16 }, (_, i) => repo.api(i + 1))); await tick(); assert.equal(transport.dispatched(), 16);
  let guards = 0;
  repo.beforeWrite = async () => { guards++; throw new DomainError('credential_revoked', 'Current grant revoked.', 401); };
  await assert.rejects(repo.api(100, null, { method: 'PATCH', body: { Title: 'blocked' } }), error => error.code === 'credential_revoked');
  assert.equal(guards, 1); assert.equal(transport.dispatched(), 16);
  repo.beforeWrite = async () => { guards++; };
  const write = repo.api(100, null, { method: 'PATCH', body: { Title: 'authorized' } }); await tick();
  assert.equal(guards, 2); assert.equal(transport.dispatched(), 17, 'the mutation is not queued after its guard');
  for (const finish of transport.pending.splice(0)) finish(); await reads; assert.equal((await write).Id, 100);
});
