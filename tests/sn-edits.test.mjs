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
    if (method === 'PATCH') d = { ...d, ...fields };
    if (method === 'POST') d = { ...timeline, Id: 100 + requests.length };
    if (pathname.endsWith('/DeleteBatch')) d = { __count: fields.paths.length, results: fields.paths.map(Id => ({ Id })), errors: [] };
    const query = searchParams.get('query');
    if (query) {
      let results = rows;
      if (pathname.endsWith('/MediaLibrary') || query.includes('ParentId:')) results = [];
      else if (query.startsWith('+(Id:')) results = [timeline, ...rows].filter(row => query.includes('Id:' + row.Id));
      else if (query.includes('TypeIs:GenericContent')) results = [timeline, ...rows];
      d = { results, __count: results.length };
    }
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

test('a long order sends only changed positions and checkpoints a full reversal', async () => {
  const { rows, run, requests } = fixture();
  for (let i = 7; i <= 52; i++) rows.push({ ...rows[0], Id: 10 + i, Position: i });
  const ids = rows.map(row => row.Id);
  [ids[0], ids[51]] = [ids[51], ids[0]];
  assert.equal((await run([{ ...order, ids }])).ok, true);
  assert.equal(requests.filter(r => r.method === 'PATCH').length, 2);
  const reverse = { ...order, ids: rows.map(row => row.Id).reverse() };
  const key = randomUUID(), checkpoint = await run([reverse], key);
  assert.equal(checkpoint.remaining, 2);
  assert.deepEqual(checkpoint.completed, []);
  assert.deepEqual(await run(undefined, key), checkpoint);
  const changes = requests.filter(r => r.method === 'PATCH').slice(2);
  assert.equal(changes.length, 50);
  for (const { pathname, fields } of changes) rows.find(row => pathname.endsWith('(' + row.Id + ')')).Position = fields.Position;
  const final = await run([reverse]);
  assert.equal(final.remaining, undefined);
  assert.deepEqual(final.completed, [{ index: 0, result: { id: 10 } }]);
  assert.equal(requests.filter(r => r.method === 'PATCH').length, 54);
});

test('description and cover fills check current fields, stored selection and scopes', async () => {
  const { run, context, timeline, requests } = fixture();
  const description = { action: 'fill-description', targetId: 10, description: 'First' };
  const cover = { action: 'fill-cover', targetId: 10, mimeType: 'image/png', bytesBase64: 'iVBORw0KGgo=' };
  timeline.Description = 'Existing';
  assert.equal((await run([description])).error.code, 'already_filled');
  assert.equal((await run([cover])).error.code, 'scope_denied');
  context.scopes.push('covers:write');
  timeline.CoverImageUrl = '';
  for (const binary of [undefined, {}, { __mediaresource: {} }, { __mediaresource: { content_type: 'image/png' } }]) {
    timeline.CoverImageBin = binary;
    assert.equal((await run([cover])).error.code, 'already_filled');
  }
  timeline.CoverImageBin = null;
  timeline.CoverImageUrl = 'https://example.test/cover.png';
  assert.equal((await run([cover])).error.code, 'already_filled');
  timeline.CoverImageUrl = null;
  for (const selection of [{ blocked: true }, { root: { value: { activeSetId: 27 } } }]) {
    context.repo.images.selection = async () => selection;
    assert.equal((await run([cover])).error.code, 'already_filled');
  }
  assert.ok(requests.every(r => r.method === 'GET'));
  timeline.Description = ' ';
  assert.equal((await run([description])).ok, true);
  assert.deepEqual(requests.at(-1).fields, { Description: 'First' });
});

const remove = row => ({ action: 'delete', targetId: row.Id, path: row.Path, type: row.Type });

test('recycle validates paths, scope, overlapping targets and grouped IDs before DeleteBatch', async () => {
  const { context, run, timeline, rows, requests } = fixture();
  const command = remove(timeline);
  assert.equal((await run([{ ...command, path: command.path + '-other' }])).error.code, 'invalid_target');
  assert.equal((await run([command, remove(rows[0])])).error.code, 'invalid_target');
  assert.equal((await run([command, command])).error.code, 'duplicate_edit');
  context.scopes = ['content:read', 'timelines:write'];
  assert.equal((await run([command])).error.code, 'scope_denied');
  assert.ok(requests.every(r => r.method === 'GET'));
  context.scopes.push('entries:write');
  const batch = rows.map(remove), key = randomUUID();
  const receipt = await run(batch, key);
  assert.deepEqual(receipt.completed.map(item => item.result.id), rows.map(row => row.Id));
  assert.deepEqual(await run(batch, key), receipt);
  assert.equal(requests.filter(r => r.method === 'POST').length, 1);
  assert.match(requests.at(-1).pathname, /DeleteBatch$/);
  assert.deepEqual(requests.at(-1).fields, { paths: rows.map(row => row.Id), permanent: false });
});

test('incomplete child counts and conflicting delete receipts fail closed', async () => {
  const { context, rows, requests, run } = fixture();
  const request = context.repo.request;
  let incomplete = true;
  context.repo.request = async (...args) => {
    const response = await request(...args);
    const { d } = JSON.parse(response.bytes);
    if (incomplete && requests.at(-1).searchParams.get('query')?.includes('ParentId:')) d.__count = 1;
    if (requests.at(-1).pathname.endsWith('/DeleteBatch')) d.errors.push({ content: d.results[0] });
    return { ...response, bytes: Buffer.from(JSON.stringify({ d })) };
  };
  assert.equal((await run([remove(rows[0])])).error.code, 'incomplete_inventory');
  assert.ok(requests.every(r => r.method === 'GET'));
  incomplete = false;
  const result = await run([remove(rows[0])]);
  assert.equal(result.status, 207);
  assert.deepEqual(result.completed, []);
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

test('direct metadata fills validate scopes and present values before one SN Client patch', async () => {
  const { context, rows, run, requests } = fixture();
  const work = { Id: 41, Type: 'MediaItem', Path: context.repo.paths.media + '/film', Name: 'film',
    Description: '', Year: 2001, CoverImageUrl: '', CoverImageBin: null };
  rows.push(work);
  context.scopes.push('media:write');
  const fill = fields => run([{ action: 'fill-metadata', targetId: work.Id,
    proposal: { fields, sources: [{ url: 'https://www.wikidata.org/wiki/Q1', confidence: 0.6, note: 'Title' }] } }]);
  assert.equal((await fill({ Description: 'Intro' })).error.code, 'scope_denied');
  context.scopes.push('metadata:write');
  assert.equal((await fill({ Year: 1998 })).error.code, 'already_filled');
  assert.equal((await fill({ Name: 'renamed' })).error.code, 'invalid_input');
  work.CoverImageBin = { __mediaresource: { content_type: 'image/png' } };
  assert.equal((await fill({ CoverImageUrl: 'https://example.com/art.png' })).error.code, 'already_filled');
  assert.equal(requests.filter(row => row.method === 'PATCH').length, 0);
  assert.equal((await fill({ Description: 'Intro' })).ok, true);
  assert.deepEqual(requests.filter(row => row.method === 'PATCH').map(row => row.fields), [{ Description: 'Intro' }]);
});

test('reviewed entry edits verify every revision in one collection before patching', async () => {
  const { context, requests, rows, run } = fixture();
  rows.length = 2;
  for (const row of rows) Object.assign(row, { Name: String(row.Id), Version: 'V1.0', ModificationDate: '2021-01-01' });
  const commands = await Promise.all(rows.map(async row => ({
    action: 'update', targetId: row.Id, fields: { Importance: 'essential' },
    expectedRevision: (await context.repo.snapshot(row.Id, row)).revision,
  })));
  rows[1].Version = 'V2.0';
  assert.equal((await run(commands)).error.code, 'revision_conflict');
  assert.equal(requests.some(r => r.method === 'PATCH'), false);
  rows[1].Version = 'V1.0';
  requests.length = 0;
  assert.equal((await run(commands)).ok, true);
  assert.equal(requests.filter(r => r.searchParams.has('query')).length, 1);
  assert.match(requests[0].searchParams.get('query'), /Id:11 Id:12/);
  assert.equal(requests.filter(r => r.method === 'PATCH').length, 2);
});
