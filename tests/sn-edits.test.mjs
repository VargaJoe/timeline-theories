import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { edit } from '../client/api/sn-edits.mjs';
import { Store } from '../client/api/store.mjs';
import { StockRepository } from '../client/api/stock-repository.mjs';
import { DomainError } from '../client/domain/content.mjs';

function fixture() {
  const repo = new StockRepository({ repositoryUrl: 'https://cms.test', projectRoot: '/Root/Content/lists' }, { mode: 'Bearer' });
  const context = { repo, principal: 'grant:' + randomUUID(), grant: { id: randomUUID() },
    scopes: ['content:read', 'timelines:write', 'entries:write'] };
  const saved = new Map(), store = Object.assign(Object.create(Store.prototype), {
    prefix: 'test/', active: async () => true,
    blobs: {
      async getWithMetadata(key) { return saved.get(key); },
      async setJSON(key, data, options) {
        assert.equal(options.onlyIfNew, true);
        if (saved.has(key)) return { modified: false };
        saved.set(key, { data });
        return { modified: true };
      },
    },
  });
  const timeline = { Id: 10, Path: repo.paths.timelines + '/test', Type: 'Timeline', Name: 'test', ParentId: 1 };
  const rows = Array.from({ length: 6 }, (_, index) => ({
    Id: 11 + index, ParentId: 10, Path: timeline.Path + '/' + index, Type: 'TimelineEntry', Position: index + 1,
  }));
  const requests = [];
  repo.request = async (url, { method, body }) => {
    const { pathname, searchParams, origin } = new URL(url);
    assert.equal(origin, 'https://cms.test');
    if (method !== 'GET') {
      await repo.beforeWrite();
      repo.mutationDispatched = true;
    }
    const fields = body && JSON.parse(body);
    requests.push({ method, pathname, searchParams, fields });
    let d = [timeline, ...rows].find(row => pathname.endsWith('(' + row.Id + ')'));
    if (method === 'POST') d = { ...timeline, Id: 100 + requests.length };
    if (searchParams.has('query')) d = { results: pathname.endsWith('/MediaLibrary') ? [] : rows, __count: rows.length };
    return { status: 200, bytes: Buffer.from(JSON.stringify({ d })) };
  };
  const run = (commands, key = randomUUID()) => edit(context, store, { commands }, key);
  return { context, store, requests, timeline, rows, run };
}

const create = { action: 'create', type: 'Timeline', fields: { Name: 'test', DisplayName: 'Test' } };
const order = { action: 'order', timelineId: 10, ids: [11, 13, 12, 14, 15, 16] };

test('SN Client creates a list in the fixed folder with a single dispatch and a grant-bound receipt', async () => {
  const { context, run, requests } = fixture(), key = randomUUID();
  const result = await run([create], key);
  assert.equal(result.ok, true);
  assert.deepEqual(await run(undefined, key), result);
  assert.deepEqual(await run([create], key), result);
  await assert.rejects(run([create, create], key), { code: 'idempotency_conflict' });
  context.principal = 'grant:' + randomUUID();
  await assert.rejects(run(undefined, key), { code: 'edit_unconfirmed' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].pathname, '/odata.svc/Root/Content/lists/Timelines');
  assert.deepEqual(requests[0].fields, { ...create.fields, __ContentType: 'Timeline' });
});

test('one projected order query and only two position changes for a six-entry swap', async () => {
  const { run, requests } = fixture();
  assert.equal((await run([order])).ok, true);
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET', 'PATCH', 'PATCH']);
  assert.match(requests[1].searchParams.get('query'), /TypeIs:TimelineEntry/);
  assert.deepEqual(requests.slice(2).map(r => [r.pathname, r.fields]), [
    ['/odata.svc/content(13)', { Position: 2 }], ['/odata.svc/content(12)', { Position: 3 }],
  ]);
  assert.equal((await run([{ ...order, ids: [11,12,13,14,15,16] }])).ok, true);
  assert.equal(requests.filter(r => r.method === 'PATCH').length, 2);
});

test('invalid orders, unsupported fields, inaccessible media and wrong parents never dispatch a write', async () => {
  const { run, requests, rows, timeline } = fixture();
  for (const ids of [[11], [11,11], [11,12,13,14,15,100]]) {
    assert.equal((await run([{ ...order, ids }])).error.code, 'invalid_order');
  }
  rows[2].ParentId = 99;
  assert.equal((await run([order])).error.code, 'invalid_order');
  assert.equal((await run([create, { ...create, fields: { Permissions: [] } }])).error.code, 'invalid_field');
  assert.equal((await run([{ ...create, parentId: 22 }])).error.code, 'invalid_input');
  assert.equal((await run([{ ...create, type: 'TimelineEntry', parentId: 10,
    fields: { ...create.fields, MediaItem: 29 } }])).error.code, 'invalid_target');
  timeline.Path = '/Root/Content/another/Timelines/test';
  assert.equal((await run([order])).error.code, 'project_boundary');
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('duplicate targets and duplicate destinations fail before writing', async () => {
  const { run, requests } = fixture();
  const update = { action: 'update', targetId: 10, fields: { Description: 'First' } };
  assert.equal((await run([update, update])).error.code, 'duplicate_edit');
  assert.equal((await run([create, create])).error.code, 'duplicate_edit');
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('raw SenseNet path segments are encoded once for SN Client queries', async () => {
  const { run, requests, timeline } = fixture();
  timeline.Path += '#Part%20';
  assert.equal((await run([order])).ok, true);
  assert.equal(requests[1].pathname, '/odata.svc/Root/Content/lists/Timelines/test%23Part%2520');
});

test('read-only, missing grant, missing scope and revoked grants cannot write', async () => {
  const { context, run, store, requests } = fixture();
  context.repo.config.readOnly = true;
  await assert.rejects(run([create]), { code: 'read_only' });
  context.repo.config.readOnly = false;
  assert.equal((await run([{ ...create, type: 'MediaItem' }])).error.code, 'scope_denied');
  store.active = async () => false;
  assert.equal((await run([create])).ok, false);
  context.grant = null;
  await assert.rejects(run([create]), { code: 'scoped_credential_required' });
  assert.equal(requests.length, 0);
});

test('interrupted batches preserve completed IDs and never repeat uncertain writes', async () => {
  const { run, context, requests } = fixture(), key = randomUUID();
  const send = context.repo.request;
  context.repo.request = async (...args) => {
    const response = await send(...args);
    if (requests.length === 2) throw new DomainError('repository_timeout', 'Timeout', 502);
    return response;
  };
  const commands = [create, { ...create, fields: { ...create.fields, Name: 'second' } }];
  const result = await run(commands, key);
  assert.equal(result.status, 207);
  assert.deepEqual(result.completed, [{ index: 0, result: { id: 101 } }]);
  assert.deepEqual(await run(commands, key), result);
  assert.equal(requests.length, 2);
});
