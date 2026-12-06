import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store, hash, pendingMutationScope } from '../client/api/store.mjs';
import { Coordinator } from '../client/api/coordinator.mjs';
import { MutationJournal } from '../client/api/journal.mjs';
import { imageOperationId } from '../client/api/image-assets.mjs';
import { mutationScope, currentMutationScope, mergeScopes } from '../client/api/mutation-scopes.mjs';
import { startBlobFixture } from './helpers/netlify-blobs-fixture.mjs';

// Actual SDK + HTTP + disk state/CAS. No repository connection or native write.
let blobs;
before(async () => { blobs = await startBlobFixture(); });
after(async () => { await blobs.close(); });
const revision = 'sha256:' + 'a'.repeat(64);
const globalScope = { version: 1, resources: [{ key: 'project', mode: 'write' }] };
const recoveryRequired = error => error.code === 'pending_recovery_required' && error.details?.blockedBeforeWrite === true;

function fixture() {
  const config = { repositoryUrl: 'https://repository.fixture.invalid', authority: 'https://authority.fixture.invalid',
    projectRoot: '/Root/Content/' + randomUUID(), blobOptions: blobs.blobOptions };
  return { config, store: new Store(config), coordinator: new Coordinator(config) };
}
function draft(config, principal, ownerId = 100, generationId = randomUUID()) {
  const owner = { Id: ownerId, ParentId: 10, Type: 'Timeline', Name: 'item-' + ownerId,
    Path: `${config.projectRoot}/Timelines/item-${ownerId}`, revision };
  const manifest = { schemaVersion: 1, kind: 'timeline-composite', projectPath: config.projectRoot, ownerId, generationId,
    sourceIds: [200], sourceStamps: [{ id: 200, stamp: 'b'.repeat(64) }],
    recipe: { template: 'poster-strip-v1', sourceIds: [200] }, variants: [] };
  const key = `${generationId}:draft`;
  const payload = { operationId: imageOperationId(principal, key, 'image-draft'), action: 'image-draft', targetId: ownerId,
    generationId, expectedRevision: revision, manifest };
  payload.requestHash = hash(payload);
  return { principal, key, payload, before: { owner, root: null } };
}
function selection(config, principal, ownerId = 100) {
  const owner = draft(config, principal, ownerId).before.owner, setId = 402;
  const payload = { operationId: randomUUID(), action: 'cover-presentation', type: 'Timeline', targetId: ownerId,
    expectedRevision: revision, setId, presentation: { setId, generationId: randomUUID(), manifestHash: 'c'.repeat(64),
      sourceStamps: [{ id: 200, stamp: 'b'.repeat(64) }] } };
  payload.requestHash = hash(payload);
  return { principal, payload, before: { snapshot: owner, root: { Id: 401, Path: owner.Path + '/(images)' } } };
}
const slot = operation => hash({ principal: operation.principal, id: operation.payload.operationId });
const rowFor = (operation, extra = {}) => ({ principal: operation.principal, operation_id: operation.payload.operationId,
  request_hash: operation.payload.requestHash, payload: JSON.stringify(operation.payload), before_state: JSON.stringify(operation.before),
  state: 'pending', result: null, started: 1796500000000, ...extra });
const rawHolder = (record, requestId) => record.data.owners?.[requestId] ?? (record.data.owner?.requestId === requestId ? record.data.owner : null);
async function seedOriginal(f, { scoped = false, corruptScope = false } = {}) {
  const original = draft(f.config, 'session:42:original');
  if (!scoped) delete original.before.root;
  let scope = scoped ? mutationScope(original.payload, original.before) : undefined;
  if (corruptScope) scope = { ...scope, resources: scope.resources.filter(resource => resource.key !== 'node:200') };
  const row = rowFor(original, scope ? { scope } : {});
  await f.store.immutable('pending-mutations', { version: 1, entries: { [slot(original)]: row } });
  const holder = { requestId: randomUUID(), identity: 42, principal: original.principal, nonce: randomUUID(),
    startedAt: '2026-11-16T21:46:56.623Z', operationId: original.payload.operationId, ...(scope ? { scope } : {}) };
  await f.store.immutable(`writer-requests/${holder.requestId}`, holder);
  await f.store.immutable('writer', { binding: f.coordinator.binding, state: 'held', owner: scoped ? null : holder,
    ...(scoped ? { owners: { [holder.requestId]: holder } } : {}), transition: randomUUID() });
  return { original, row, holder };
}
async function acquire(f, operation, identity) {
  return f.coordinator.acquire({ requestId: randomUUID(), identity, principal: operation.principal,
    operationId: operation.payload.operationId, scope: currentMutationScope(operation.payload, operation.before) });
}
async function assertBoundary(f, operation) {
  const journal = new MutationJournal(f.store, operation.principal, {});
  await journal.assertRecoveryBoundary([operation.payload], currentMutationScope(operation.payload, operation.before));
}
async function assertOriginalUnchanged(f, saved, { held = true } = {}) {
  assert.equal(hash(await f.store.mutationRow(saved.original.principal, saved.original.payload.operationId)), hash(saved.row));
  assert.equal(hash((await f.store.read(`writer-requests/${saved.holder.requestId}`)).data), hash(saved.holder));
  if (held) assert.equal(hash(rawHolder(await f.coordinator.record(), saved.holder.requestId)), hash(saved.holder));
  assert.equal(await f.store.read(`mutation-receipts/${slot(saved.original)}`), null);
}

for (const scoped of [false, true]) {
  test(`foreign same-owner staging and selection preserve ${scoped ? 'PR72 v1 scoped' : 'legacy unscoped'} original records`, async () => {
    const f = fixture(), saved = await seedOriginal(f, { scoped });
    assert.equal(pendingMutationScope(saved.row).version, 2);
    const editor = draft(f.config, 'session:99:current');
    await assertBoundary(f, editor);
    const holder = await acquire(f, editor, 99);
    assert.equal((await f.store.prepareMutation(editor.principal, editor.payload, editor.before)).created, true);
    await assertOriginalUnchanged(f, saved);
    await f.coordinator.assertHeld(saved.holder);
    // Controlled receipt stands for this test editor's acknowledged draft; it
    // does not synthesize a receipt for the foreign original operation.
    await f.store.completeMutation(editor.principal, editor.payload, { id: 100, setId: 402 });
    await f.coordinator.releaseOwned(holder);
    await assertOriginalUnchanged(f, saved);

    const activation = selection(f.config, editor.principal);
    await assertBoundary(f, activation);
    const activating = await acquire(f, activation, 99);
    assert.equal((await f.store.prepareMutation(activation.principal, activation.payload, activation.before)).created, true);
    await assertOriginalUnchanged(f, saved);
    await f.coordinator.assertHeld(saved.holder);
    // Exact original raw guard/release remains usable, including after another
    // holder changes the shared index. It must not release the active editor.
    await f.coordinator.releaseOwned(saved.holder);
    await f.coordinator.assertHeld(activating);
    await f.store.completeMutation(activation.principal, activation.payload, { id: 100, setId: 402 });
    await f.coordinator.releaseOwned(activating);
    await assertOriginalUnchanged(f, saved, { held: false });
    assert.equal((await f.store.pendingMutations()).length, 1);
  });

  test(`legacy publication cannot be shadowed by a delayed ${scoped ? 'PR72 v1 scoped' : 'legacy unscoped'} canonical creator`, async () => {
    const f = fixture(), saved = await seedOriginal(f, { scoped });
    const staging = draft(f.config, 'session:99:current');
    staging.before.root = { Id: 401, Path: staging.before.owner.Path + '/_images' };
    const activation = selection(f.config, staging.principal);
    activation.before.root = { Id: 401, Path: activation.before.snapshot.Path + '/_images' };
    for (const operation of [staging, activation]) {
      await assert.rejects(assertBoundary(f, operation), recoveryRequired);
      await assert.rejects(f.store.prepareMutation(operation.principal, operation.payload, operation.before), recoveryRequired);
      await assert.rejects(acquire(f, operation, 99), error => error.code === 'coordinator_busy');
      assert.equal(await f.store.mutationRow(operation.principal, operation.payload.operationId), null);
      await assertOriginalUnchanged(f, saved);
      await f.coordinator.assertHeld(saved.holder);
    }
    assert.equal((await f.store.pendingMutations()).length, 1);
    await f.coordinator.releaseOwned(saved.holder);
    await assertOriginalUnchanged(f, saved, { held: false });
  });
}

test('malformed persisted v1 scope stays globally fenced without changing its row or raw holder', async () => {
  const f = fixture(), saved = await seedOriginal(f, { scoped: true, corruptScope: true });
  assert.deepEqual(pendingMutationScope(saved.row), globalScope);
  const editor = draft(f.config, 'session:99:unrelated', 999);
  await assert.rejects(assertBoundary(f, editor), recoveryRequired);
  await assert.rejects(f.store.prepareMutation(editor.principal, editor.payload, editor.before), recoveryRequired);
  await assert.rejects(acquire(f, editor, 99), error => error.code === 'coordinator_busy');
  await assertOriginalUnchanged(f, saved);
  await f.coordinator.assertHeld(saved.holder);
  await f.coordinator.releaseOwned(saved.holder);
});

test('unprepared mappings cannot refine a held original without a captured bound before-state', async () => {
  const f = fixture(), original = draft(f.config, 'session:42:original');
  const holder = await f.coordinator.acquire({ requestId: randomUUID(), identity: 42, principal: original.principal,
    operationId: original.payload.operationId });
  await f.store.immutable(`image-job-operations/${original.payload.operationId}`, { principal: original.principal,
    identity: 42, id: randomUUID(), image: original.payload });
  await assert.rejects(acquire(f, draft(f.config, 'session:99:foreign', 999), 99), error => error.code === 'coordinator_busy');
  assert.equal(hash(rawHolder(await f.coordinator.record(), holder.requestId)), hash((({ etag, ...raw }) => raw)(holder)));
  await f.coordinator.assertHeld(holder);
  await f.coordinator.releaseOwned(holder);
});

test('renewed sessions and distinct own grants cannot bypass same-owner uncertainty with a new key', async () => {
  for (const [originalKind, currentKind] of [['session', 'session'], ['session', 'grant'], ['grant', 'session'], ['grant', 'grant']]) {
    const f = fixture();
    async function principal(kind, suffix) {
      if (kind === 'session') return `session:42:${suffix}`;
      const id = randomUUID();
      await f.store.immutable(`grant-ids/${id}`, { id, identity: 42 });
      return 'grant:' + id;
    }
    const original = draft(f.config, await principal(originalKind, 'original'));
    const currentPrincipal = await principal(currentKind, 'renewed');
    const editor = draft(f.config, currentPrincipal), otherOwner = draft(f.config, currentPrincipal, 999);
    const saved = await f.store.prepareMutation(original.principal, original.payload, original.before);
    assert.equal(saved.created, true);
    await assert.rejects(assertBoundary(f, editor), recoveryRequired);
    await assert.rejects(f.store.prepareMutation(editor.principal, editor.payload, editor.before), recoveryRequired);
    assert.equal(await f.store.mutationRow(editor.principal, editor.payload.operationId), null);
    assert.equal((await f.store.prepareMutation(original.principal, original.payload, original.before)).created, false);
    assert.equal((await f.store.prepareMutation(otherOwner.principal, otherOwner.payload, otherOwner.before)).created, true);
    await f.store.completeMutation(otherOwner.principal, otherOwner.payload, { id: 999, setId: 403 });
    await assert.rejects(f.store.partialMutation(original.principal, { ...original.payload, requestHash: hash('wrong exact payload') }, {}),
      error => error.code === 'idempotency_conflict');
    assert.equal(hash(await f.store.mutationRow(original.principal, original.payload.operationId)), hash(saved.row));
    // Models the exact original account's already-authorized terminal recovery;
    // no elapsed-time stop claim, foreign receipt, or native replay is involved.
    await f.store.partialMutation(original.principal, original.payload, { ok: false, code: 'image_publication_abandoned', repositoryWrites: 0 });
    const receipt = await f.store.mutationRow(original.principal, original.payload.operationId);
    assert.equal(receipt.state, 'partial');
    assert.equal(receipt.request_hash, original.payload.requestHash);
    await assertBoundary(f, editor);
    assert.equal((await f.store.prepareMutation(editor.principal, editor.payload, editor.before)).created, true);
  }
});

test('whole-plan boundary checks an activation after an ordinary update of the same owner', async () => {
  const f = fixture(), original = draft(f.config, 'session:42:original');
  await f.store.prepareMutation(original.principal, original.payload, original.before);
  const activation = selection(f.config, 'session:42:renewed');
  const update = { operationId: randomUUID(), action: 'update', type: 'Timeline', targetId: 100,
    expectedRevision: revision, fields: { Title: 'Edited title' } };
  update.requestHash = hash(update);
  const scope = mergeScopes([currentMutationScope(update, { snapshot: original.before.owner }),
    currentMutationScope(activation.payload, activation.before)]);
  const journal = new MutationJournal(f.store, activation.principal, {});
  // Neither command has a current row: rejection belongs before the first
  // plan step, even though its first command is not an image action.
  await assert.rejects(journal.assertRecoveryBoundary([update, activation.payload], scope), error => error.code === 'pending_recovery_required');
  assert.equal((await f.store.pendingMutations()).length, 1);
  assert.equal(await f.store.mutationRow(activation.principal, update.operationId), null);
});

function simultaneousFirstPendingWrites(stores) {
  let arrivals = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  for (const store of stores) {
    const set = store.blobs.setJSON.bind(store.blobs);
    store.blobs.setJSON = async (key, value, options) => {
      if (key === store.prefix + 'pending-mutations' && options?.onlyIfNew === true) {
        if (++arrivals === stores.length) release();
        await ready;
      }
      return set(key, value, options);
    };
  }
  return () => arrivals;
}

for (const sameAccount of [true, false]) {
  test(`actual CAS admits ${sameAccount ? 'at most one same-account' : 'both foreign-account'} simultaneous same-owner generations`, { timeout: 10000 }, async () => {
    const f = fixture(), second = new Store(f.config), ownGrantId = randomUUID();
    await f.store.immutable(`grant-ids/${ownGrantId}`, { id: ownGrantId, identity: sameAccount ? 42 : 99 });
    const attempts = [draft(f.config, 'session:42:simultaneous'), draft(f.config, 'grant:' + ownGrantId)];
    const arrivals = simultaneousFirstPendingWrites([f.store, second]);
    const results = await Promise.allSettled([f.store.prepareMutation(attempts[0].principal, attempts[0].payload, attempts[0].before),
      second.prepareMutation(attempts[1].principal, attempts[1].payload, attempts[1].before)]);
    assert.equal(arrivals(), 2, 'both candidates must reach real initial onlyIfNew dispatch before either wins');
    const successful = results.filter(result => result.status === 'fulfilled');
    assert.equal(successful.length, sameAccount ? 1 : 2);
    assert.equal(successful.every(result => result.value.created === true), true);
    for (const result of results.filter(result => result.status === 'rejected')) assert.equal(recoveryRequired(result.reason), true);
    const pending = await f.store.pendingMutations();
    assert.equal(pending.length, sameAccount ? 1 : 2);
    for (const row of pending) {
      assert.equal(row.scope.version, 2);
      assert.deepEqual(pendingMutationScope(row), row.scope);
      const source = attempts.find(attempt => attempt.payload.operationId === row.operation_id);
      assert.equal(row.payload, JSON.stringify(source.payload));
      assert.equal(row.before_state, JSON.stringify(source.before));
    }
  });
}
