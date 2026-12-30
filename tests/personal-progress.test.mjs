import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { personalProgress } from '../client/api/progress.mjs';
import { Store } from '../client/api/store.mjs';
import { DomainError } from '../client/domain/content.mjs';
import { startBlobFixture } from './helpers/netlify-blobs-fixture.mjs';

// Real Blobs SDK + loopback storage. The only repository methods available to
// the handler are the caller's timeline/entry reads, never a CMS writer.
let fixture;
before(async () => { fixture = await startBlobFixture(); });
after(async () => { await fixture?.close(); });

const scopes = ['content:read', 'progress:read', 'progress:write'];
const rejects = (promise, code) => assert.rejects(promise, error => error.code === code);
const patch = (expectedVersion, ...changes) => ({ expectedVersion, changes });

function setup(ids = [12, 11, 13]) {
  const config = {
    repositoryUrl: 'https://fixture.invalid', authority: 'https://auth.fixture.invalid',
    projectRoot: '/Root/' + randomUUID(), blobOptions: fixture.blobOptions, readOnly: false,
  };
  const store = new Store(config);
  const state = { ids, allowed: true, checks: 0, pages: [] };
  const repo = {
    config,
    async read(id, options) {
      if (!state.allowed) throw new DomainError('permission_denied', 'Unavailable.', 403);
      assert.equal(options.expectedType, 'Timeline');
      return { Id: id, Type: 'Timeline', Path: config.projectRoot + '/Timelines/t' + id };
    },
    async collection(path, query) {
      assert.match(query.query, /TypeIs:TimelineEntry \+Hidden:0/);
      assert.equal(query.$orderby, 'Position,Id');
      assert.equal(query.$top, 100);
      state.pages.push(query.$skip);
      const entries = path.endsWith('/t1') ? state.ids : [20];
      assert.equal(query.$select, 'Id,ParentId,Type');
      const results = entries.slice(query.$skip, query.$skip + 100).map(Id => ({
        Id, Type: 'TimelineEntry', ParentId: state.parent ?? (Id === 20 ? 2 : 1),
      }));
      return { results, __count: entries.length };
    },
  };
  const session = {
    identity: { Id: 41 }, credential: { mode: 'Bearer' }, scopes, repo, principal: 'session:41',
    async check() {
      state.checks++;
      if (state.revokeAt === state.checks) throw new DomainError('credential_revoked', 'Unavailable.', 401);
    },
  };
  const run = (input, overrides = {}, id = 1) => personalProgress({ ...session, ...overrides }, store, id, input);
  return { run, state, config, session, store };
}

test('one identity resumes across grants and sessions, with independent ratings and dated completions for repeated works', async () => {
  const { run, session, config } = setup();
  const empty = { timelineId: 1, version: 0, items: [], completed: 0, total: 3, nextEntryId: 12 };
  assert.deepEqual(await run(), empty);
  const result = await run(patch(0, { entryId: 12, status: 'watched', rating: 5 }, { entryId: 11, status: 'watched' }),
    { principal: 'grant:fixture', grant: { id: 'fixture' } });
  assert.equal(result.completed, 2);
  assert.equal(result.nextEntryId, 13);
  assert.ok(Number.isFinite(Date.parse(result.items[0].completedAt)));
  assert.deepEqual(await personalProgress(session, new Store(config), 1), result);
  assert.deepEqual(await run(undefined, { identity: { Id: 77 } }), empty);
  assert.deepEqual(await run(undefined, {}, 2), { ...empty, timelineId: 2, total: 1, nextEntryId: 20 });
  const otherProject = new Store({ ...config, projectRoot: config.projectRoot + '-other' });
  assert.deepEqual(await personalProgress(session, otherProject, 1), empty);
  const completed = await run(patch(1, { entryId: 11, rating: 3 }, { entryId: 13, status: 'read' }));
  assert.equal(completed.items[1].completedAt, result.items[1].completedAt);
  assert.equal(completed.items[0].rating, 5);
  assert.equal(completed.nextEntryId, null);
  const cleared = await run(patch(2, { entryId: 12, status: null, rating: null }, { entryId: 11, status: null }));
  assert.equal(cleared.nextEntryId, 12);
  assert.equal(cleared.completed, 1);
  assert.deepEqual(cleared.items[0], { entryId: 11, status: null, completedAt: null, rating: 3 });
});

test('private progress requires live content access and distinct scopes, including after a prior successful save', async () => {
  const { run, state, config } = setup();
  const update = patch(0, { entryId: 12, status: 'watched' });
  await rejects(run(undefined, { credential: null, identity: { Id: 0 } }), 'invalid_credential');
  for (const required of scopes) {
    await rejects(run(update, { scopes: scopes.filter(scope => scope !== required) }), 'scope_denied');
  }
  await rejects(run(undefined, { scopes: ['content:read'] }), 'scope_denied');
  config.readOnly = true;
  await rejects(run(update), 'read_only');
  config.readOnly = false;
  state.revokeAt = 2;
  await rejects(run(update), 'credential_revoked');
  assert.equal((await run()).version, 0);
  await run(update);
  state.allowed = false;
  await rejects(run(), 'permission_denied');
  state.allowed = true;
  state.ids = [13, 11];
  assert.deepEqual((await run()).items, []);
  await rejects(run(patch(1, { entryId: 12, rating: 5 })), 'progress_entry_unavailable');
  await run(patch(1, { entryId: 13, rating: 2 }));
  state.ids.push(12);
  assert.equal((await run()).completed, 1);
  state.parent = 9;
  await rejects(run(), 'progress_membership_changed');
});

test('invalid batches, stale updates and concurrent writers leave the current record intact', async () => {
  const { run, store, session } = setup();
  const change = { entryId: 11, status: 'read' };
  for (const bad of [patch(0), patch(0, change, change), patch(0, { entryId: 11 }), patch(0, { ...change, status: 'finished' }),
    patch(0, { ...change, rating: 6 }), patch(0, { ...change, rating: '4' }), patch(0, { ...change, completedAt: 'fake' }),
    { ...patch(0, change), identity: 77 }, patch(-1, change), patch(0, ...Array(101).fill(change))]) {
    await rejects(run(bad), 'invalid_input');
  }
  await rejects(run(patch(0, change, { entryId: 200, status: 'watched' })), 'progress_entry_unavailable');
  assert.equal((await run()).completed, 0);
  await run(patch(0, change));
  await rejects(run(patch(0, { entryId: 13, status: 'read' })), 'progress_conflict');
  // Interleave after the strong read so the actual conditional write loses.
  const stale = Object.create(store);
  stale.read = async key => {
    const snapshot = await store.read(key);
    await run(patch(1, { entryId: 11, rating: 5 }));
    return snapshot;
  };
  await rejects(personalProgress(session, stale, 1, patch(1, { entryId: 11, rating: 1 })), 'progress_conflict');
  assert.equal((await run()).items[0].rating, 5);
});

test('progress spans multiple pages and follows changed order by stable occurrence ID', async () => {
  const ids = Array.from({ length: 102 }, (_, index) => 500 + index);
  const { run, state } = setup(ids);
  const result = await run(patch(0, ...ids.slice(0, 100).map(entryId => ({ entryId, status: 'read' }))));
  assert.deepEqual(state.pages, [0, 100]);
  assert.equal(result.nextEntryId, 600);
  state.ids.reverse();
  assert.equal((await run()).nextEntryId, 601);
  state.ids[101] = 601;
  await rejects(run(), 'progress_membership_changed');
});

test('an existing progress record requires an ETag before any update', async () => {
  const { session } = setup();
  let writes = 0;
  const store = { read: async () => ({ data: { version: 1, items: [] } }), blobs: { setJSON: () => { writes++; } } };
  await rejects(personalProgress(session, store, 1, patch(1, { entryId: 12, status: 'read' })), 'progress_conflict');
  assert.equal(writes, 0);
});
