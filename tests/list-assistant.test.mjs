import { execute } from '../scripts/assistant.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { connect, matchFilm, timelineName, order } from '../scripts/list-assistant.mjs';

test('combine resolves global ranks without media reads and batches only unique fallback dates', async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({
    Id: 1000 + i, MediaItem: i + 1, Position: i + 1, ReleaseOrderPosition: i + 2,
  }));
  const last = [
    { Id: 2000, MediaItem: 101, Position: 1, ReleaseOrderPosition: 1, ArcGroup: 'Meeting' },
    { Id: 2001, MediaItem: 1, Position: 2, ReleaseOrderPosition: 102, ArcGroup: 'Meeting' },
  ];
  const reads = [];
  const site = {
    lookup: async Name => ({ Id: Name === 'left' ? 1 : 2, Name }),
    link: row => 'https://example.org/timelines/' + row.Name,
    entries: async id => id === 1 ? first : last,
    readMany: async ids => {
      reads.push(ids);
      return ids.map(Id => ({ Id, ReleaseDate: Id === 1 ? '2000-01-01' : '2001-01-01' }));
    },
  };
  const task = { action: 'combine', order: 'release', link: 'left', with: 'right', arc: 'Meeting' };
  assert.deepEqual((await execute(site, task)).items.map(item => item.id), [2000, 2001]);
  assert.deepEqual(reads, []);
  // Collision outside the selected arc must still switch the entire view to dates.
  first[0].ReleaseOrderPosition = 1;
  assert.deepEqual((await execute(site, task)).items.map(item => item.id), [2001, 2000]);
  assert.deepEqual(reads, [first.map(e => e.MediaItem), [101]]);
  delete task.arc;
  const full = await execute(site, task);
  assert.equal(full.items.length, 102);
  assert.deepEqual(full.items.slice(0, 2).map(item => item.id), [1000, 2001]);
  site.readMany = async () => [];
  await assert.rejects(execute(site, task), /Unexpected media snapshots/);
});

async function assistant(t, edits, reply) {
  const config = { baseUrl: 'https://app.test/api/v1', repository: 'https://cms.test', authority: 'https://auth.test', project: '/Root/Content/lists' };
  const writes = [], receipts = [];
  t.mock.method(https, 'request', (url, init, respond) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.end = body => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      const key = init.headers['Idempotency-Key'];
      const value = body ? reply(key, writes.push({ path: url.pathname, body: JSON.parse(body), key })) :
        { ...config, authentication: { scopedCredentials: true }, operations: ['edits'], edits };
      respond(res);
      res.emit('data', Buffer.from(JSON.stringify(value)));
      res.emit('end');
      req.emit('close');
    };
    return req;
  });
  const site = await connect(config, 'tta_' + 'a'.repeat(43), receipt => receipts.push(receipt));
  return { site, writes, receipts };
}

test('recycling never falls back to saved plan deletion on an older server', async t => {
  const { site, writes, receipts } = await assistant(t, {}, () => ({}));
  await assert.rejects(site.commit([{ action: 'delete', type: 'Timeline', targetId: 7, path: '/test' }]), /Recycling/);
  assert.equal(writes.length, 0);
  assert.equal(receipts.length, 0);
});

test('a bulk entry recycle uses independent groups and stops on an uncertain reply', async t => {
  const commands = Array.from({ length: 16 }, (_, i) => ({
    action: 'delete', targetId: i + 1, type: 'TimelineEntry', path: '/list/' + (i + 1),
  }));
  const { site, writes, receipts } = await assistant(t, { deleteBatch: true }, (key, n) => ({
    ok: true, planId: key, completed: commands.slice((n - 1) * 5, n * 5)
      .map((command, index) => ({ index, result: { id: command.targetId, deleted: n !== 2 } })),
  }));
  await assert.rejects(site.commit([...commands, commands[0]]), /once/);
  assert.equal(writes.length, 0);
  await assert.rejects(site.commit(commands), /saved receipt/);
  assert.deepEqual(writes.map(r => r.body.commands.length), [5, 5]);
  assert.equal(new Set(receipts.map(r => r.key)).size, 2);
});

test('recycling requires explicit confirmation for every selected ID', async t => {
  const { site, writes } = await assistant(t, { deleteBatch: true }, key => ({
    ok: true, planId: key, completed: [{ index: 0, result: { id: 7 } }],
  }));
  await assert.rejects(site.commit([{ action: 'delete', type: 'Timeline', targetId: 7, path: '/test' }]), /saved receipt/);
  assert.equal(writes.length, 1);
});

test('direct continuation needs a matching receipt, makes progress and saves distinct keys', async t => {
  const { site, writes, receipts } = await assistant(t, { orderBatches: true }, (key, n) => {
    if (n === 1) return { ok: true, planId: key, remaining: 2, completed: [] };
    if (n === 2) return { ok: true, planId: key, completed: [{ index: 0, result: { id: 7 } }] };
    return { ok: true, planId: n === 3 ? 'other' : key, remaining: n === 3 ? 2 : 51, completed: [] };
  });
  const commands = [order(7, Array.from({ length: 52 }, (_, i) => ({ Id: i + 10 })))];
  assert.deepEqual(await site.commit(commands), [7]);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].body, writes[1].body);
  assert.notEqual(writes[0].key, writes[1].key);
  await assert.rejects(site.commit(commands), /saved receipt/);
  await assert.rejects(site.commit(commands), /saved order/);
  assert.equal(writes.length, 4);
  assert.ok(writes.every((request, i) => request.path === '/api/v1/edits' && request.key === receipts[i].key));
});

test('large conditional fills stay conditional across independently receipted batches', async t => {
  const commands = Array.from({ length: 51 }, (_, i) => ({
    action: 'update', targetId: i + 1, expectedRevision: 'unused', fields: { Description: 'Intro' },
  }));
  const { site, writes } = await assistant(t, { fillMissing: true }, (key, n) => ({
    ok: true, planId: key, completed: commands.slice(n === 1 ? 0 : 26, n === 1 ? 26 : 51)
      .map((command, index) => ({ index, result: { id: command.targetId } })),
  }));
  assert.deepEqual(await site.commit(commands, { fillMissing: true }), commands.map(c => c.targetId));
  assert.equal(writes.length, 2);
  assert.ok(writes.every(row => row.body.commands.every(c => c.action === 'fill-description' && c.description === 'Intro')));
});

test('a continuation link stays on the configured timeline route', () => {
  const base = 'https://example.test/api/v1';
  assert.equal(timelineName('https://example.test/timelines/my-list?order=story', base), 'my-list');
  for (const url of ['https://example.test/timelines/x?with=y', 'https://other.test/timelines/x', 'https://example.test/timelines/a%2Fb',
    'https://example.test/media-library/film', 'https://example.test/timelines/x%5Cy']) {
    assert.throws(() => timelineName(url, base));
  }
});
test('film matching distinguishes release dates and stops on uncertain identity', () => {
  const movie = { Id: 12, Type: 'MediaItem', DisplayName: 'Echo', MediaType: ['movie'], ReleaseDate: '2002-10-10' };
  const brief = { title: 'echo', year: 2002 };
  assert.equal(matchFilm([movie, { ...movie, Id: 15, ReleaseDate: '1971-02-02' }], brief), 12);
  assert.throws(() => matchFilm([movie, { ...movie, Id: 14 }], brief), /Ambiguous/);
  assert.throws(() => matchFilm([{ ...movie, ReleaseDate: null }], brief), /Ambiguous/);
  assert.equal(matchFilm([{ ...movie, MediaType: 'book' }], brief), undefined);
  assert.equal(matchFilm([movie], { title: 'Echo', releaseDate: '2001-01-01' }), undefined);
  assert.throws(() => matchFilm([movie], { ...brief, releaseDate: '2001-01-01' }), /conflicting/);
  assert.throws(() => matchFilm([{ ...movie, ReleaseDate: '0001-01-01' }], brief), /Ambiguous/);
});
test('stale notes after reorder require a fresh read before another edit', async () => {
  const calls = [];
  const first = { Id: 2, Notes: 'Intro' }, last = { Id: 3, Notes: 'Finale' };
  const site = {
    lookup: async () => ({ Id: 10 }),
    entries: async () => calls.length ? [last, { ...first, Notes: 'Revised' }] : [first, last],
    commit: async commands => calls.push(...commands),
  };
  await assert.rejects(execute(site, { action: 'edit', order: [3,2], notes: { 2: 'Afterword' } }), /changed note/);
  assert.deepEqual(calls.map(item => item.action), ['order']);
});
test('a long direct reorder checks the current note before writing another change', async () => {
  const calls = [];
  const rows = Array.from({ length: 52 }, (_, i) => ({ Id: i + 2, Notes: 'Intro' }));
  const site = {
    lookup: async () => ({ Id: 1 }), direct: () => true,
    entries: async () => calls.length ? [{ ...rows.at(-1), Notes: 'Revised' }, ...rows.slice(0, -1).reverse()] : rows,
    commit: async commands => calls.push(...commands),
  };
  await assert.rejects(execute(site, { action: 'edit', order: rows.map(row => row.Id).reverse(),
    notes: { 53: 'Replacement' } }), /changed note/);
  assert.deepEqual(calls.map(command => command.action), ['order']);
});

test('the delete task sends the exact target without requesting another snapshot', async () => {
  const row = { Id: 9, Type: 'Timeline', Path: '/Root/Content/lists/Timelines/test' };
  const writes = [];
  const site = { commit: async commands => { writes.push(...commands); return [9]; } };
  const task = { action: 'delete', targetId: 9, path: row.Path, type: row.Type };
  await assert.rejects(execute(site, { ...task, path: undefined }), /selected ID/);
  await assert.rejects(execute(site, { ...task, type: undefined }), /selected ID/);
  assert.deepEqual(await execute(site, task), { deleted: [9] });
  assert.deepEqual(writes, [task]);
});

test('a reorder targets distinct occurrences of one film', () => {
  const rows = [6, 5].map(Id => ({ Id, MediaItem: 4, revision: 'v' + Id }));
  assert.deepEqual(order(3, rows).entries, [{ id: 6, revision: 'v6' }, { id: 5, revision: 'v5' }]);
});

test('catalog maintenance leaves unknown binary lengths untouched', async () => {
  const commands = [];
  const site = {
    lookup: async () => ({ Id: 2, CoverImageBin: { Size: null }, image: { state: 'legacy' } }),
    commit: async batch => commands.push(...batch),
  };
  await execute(site, { action: 'fill-covers', lists: [{ link: 'existing' }] });
  assert.equal(commands.length, 0);
});

test('reviewed entry updates carry their original revisions and metadata fills use direct edits', async t => {
  const { site, writes } = await assistant(t, { reviewedEntries: true, fillMetadata: true }, key => ({
    ok: true, planId: key, completed: [{ index: 0, result: { id: 21 } }],
  }));
  const command = { action: 'update', targetId: 21, fields: { Importance: 'important' }, expectedRevision: 'reviewed' };
  await site.commit([command], { reviewedEntries: true });
  assert.deepEqual(writes[0].body.commands, [command]);
  const proposal = { fields: { Description: 'Intro' }, sources: [{ url: 'https://example.org', confidence: 0.9, note: 'Work' }] };
  await site.commit([{ action: 'metadata', overwrite: false, targetId: 21, proposal }]);
  assert.deepEqual(writes[1].body.commands, [{ action: 'fill-metadata', targetId: 21, proposal }]);
});
