import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../client/domain/content.mjs';
import { Store, hash } from '../client/api/store.mjs';
import { Coordinator } from '../client/api/coordinator.mjs';
import { ImageAssets, IMAGE_PROTOCOL, imageOperationId } from '../client/api/image-assets.mjs';
import { currentMutationScope } from '../client/api/mutation-scopes.mjs';
import { resumeImageSet } from '../client/api/image-resume.mjs';
import { recoverImage } from '../client/api/image-recovery.mjs';
import raster from '../scripts/helpers/image-variant-fixture.cjs';

// Use the real store, coordinator and image readback with no network or disk.
function stateFixture() {
  const records = new Map(), binding = 'test', prefix = 'test/';
  const blobs = {
    async getWithMetadata(key) { return structuredClone(records.get(key)) ?? null; },
    async setJSON(key, data, options) {
      if (options.onlyIfNew && records.has(key) || options.onlyIfMatch && options.onlyIfMatch !== records.get(key)?.etag) return { modified: false };
      const etag = randomUUID();
      records.set(key, { etag, data: structuredClone(data) });
      return { modified: true, etag };
    },
    async *list({ prefix }) { yield { blobs: [...records.keys()].filter(key => key.startsWith(prefix)).map(key => ({ key })) }; },
  };
  const store = Object.assign(Object.create(Store.prototype), { blobs, binding, prefix });
  const coordinator = Object.assign(Object.create(Coordinator.prototype), { blobs, binding, prefix, store });
  return { store, coordinator, records };
}

const original = 'session:42:original', renewed = 'session:42:renewed';
const denied = () => new DomainError('backend_denied', 'Read denied.', 403);
async function fixture({ draftPrincipal = original, draftKey, draftPending = false } = {}) {
  const { store, coordinator, records } = stateFixture();
  const projectPath = '/Root/Content/Resume', generationId = randomUUID();
  const input = { ownerId: 10, setId: 30, generationId };
  const owner = { Id: 10, Type: 'Timeline', ParentId: 7, Path: projectPath + '/Timelines/item', revision: 'sha256:' + 'b'.repeat(64) };
  const manifest = { schemaVersion: 1, kind: 'timeline-composite', projectPath, ownerId: owner.Id, generationId,
    sourceIds: [9], sourceStamps: [{ id: 9, stamp: 'a'.repeat(64) }], recipe: { template: 'poster-strip-v1', sourceIds: [9], seed: 1 }, variants: [] };
  const root = { Id: 20, Type: 'SystemFolder', Name: '(images)', Path: owner.Path + '/(images)', ParentId: owner.Id, IsSystemContent: true,
    Description: JSON.stringify({ protocol: IMAGE_PROTOCOL, projectPath, ownerId: owner.Id, activeSetId: null, generationId: null, selectionRevision: randomUUID() }) };
  const folder = { Id: 30, ParentId: root.Id, Type: 'Folder', Path: root.Path + '/' + generationId, Name: generationId, CreatedById: 42,
    Description: JSON.stringify({ protocol: IMAGE_PROTOCOL, manifest, sealed: false, ownerRevision: owner.revision }) };
  const files = [], binaries = new Map(), reads = { checks: 0, owner: 0, binary: 0, public: 0, source: 0 };
  const repo = {
    config: { repositoryUrl: 'https://unused.invalid' }, paths: { root: projectPath },
    async read(id) { assert.equal(id, owner.Id); reads.owner++; return structuredClone(owner); },
    async assert(checks) { assert.deepEqual(checks, [{ target: owner.Id, action: 'cover' }]); },
    async api(target, operation, options) {
      assert.equal(operation, null); assert.equal(options.method, undefined);
      const data = [root, folder, ...files].find(item => item.Path === target || item.Id === target);
      if (!data) throw new DomainError('missing', 'File not found.', 404);
      return structuredClone(data);
    },
    async collection(path) { assert.equal(path, folder.Path); return { results: structuredClone(files) }; },
    async imageSourceSnapshot(id) { reads.source++; assert.equal(id, 9); return { Id: id, Type: 'MediaItem', CoverImageBin: { ContentType: 'image/png' } }; },
    async anonymousRead(id, options) { if (id === 9) { reads.public++; assert.equal(options.binary, true); } },
    async request(url, options) {
      assert.equal(options.method, undefined); reads.binary++;
      return { bytes: binaries.get(Number(new URL(url).searchParams.get('nodeid'))), contentType: 'image/png' };
    },
  };
  repo.images = new ImageAssets(repo);
  const context = { identity: { Id: 42 }, principal: renewed, scopes: ['covers:write'], credential: { value: 'private' }, repo, async check() { reads.checks++; } };
  async function save(principal, key, details, before, result, { pending, held, identity = 42, prepared = true }) {
    const operationId = imageOperationId(principal, key, details.action);
    const payload = { operationId, targetId: owner.Id, ...details };
    payload.requestHash = hash(payload);
    const writer = await coordinator.acquire({ principal, operationId, identity, requestId: randomUUID(), scope: currentMutationScope(payload, before) });
    if (prepared) {
      await store.prepareMutation(principal, payload, before);
      if (!pending) await store.completeMutation(principal, payload, result);
    }
    if (!held) await coordinator.releaseOwned(writer);
    return { operationId, writer, receipt: records.get(store.prefix + 'mutation-receipts/' + hash({ principal, id: operationId }))?.data };
  }
  // The initial root creation changes the selection stamp and owner revision.
  const expectedRevision = 'sha256:' + 'a'.repeat(64);
  const draft = await save(draftPrincipal, draftKey ?? generationId + ':draft',
    { action: 'image-draft', generationId, expectedRevision, manifest }, { owner: { ...owner, revision: expectedRevision }, root: null },
    { id: owner.Id, setId: folder.Id, generationId, manifest, sealed: false, ownerRevision: owner.revision }, { pending: draftPending });
  async function upload(width = 400, options = {}) {
    const name = 'w' + width, height = width / 2, bytes = raster.png(width, height), id = width + 100;
    const variant = { name, width, height, mimeType: 'image/png', byteLength: bytes.length, sha256: raster.sha256(bytes) };
    const file = { Id: id, Name: name + '.png', Type: 'File', ParentId: folder.Id, Path: folder.Path + '/' + name + '.png', CreatedById: 42 };
    if (!options.missing) { files.push(file); binaries.set(id, bytes); }
    const record = await save(options.principal ?? original, options.key ?? generationId + ':' + name,
      { action: 'image-variant', setId: folder.Id, manifestHash: hash(manifest), variant },
      { owner, root: { Id: root.Id, Path: root.Path }, setId: folder.Id, manifest, sealed: false },
      { id: owner.Id, setId: folder.Id, generationId, variant: { ...variant, id } }, options);
    return { ...record, file, variant: { ...variant, id } };
  }
  const resume = () => resumeImageSet(context, input, store, coordinator);
  return { resume, upload, input, owner, root, folder, manifest, context, store, coordinator, records, files, binaries, reads, draft };
}

test('a renewed session resumes only exact completed sizes from the same backend identity, without native writes or private state', async () => {
  const f = await fixture(), first = await f.upload(400), second = await f.upload(800, { principal: 'session:42:second' });
  f.files.reverse();
  const before = structuredClone([...f.records]);
  assert.deepEqual(await f.resume(), { ...f.input, ownerRevision: f.owner.revision, manifest: f.manifest, uploaded: [first.variant, second.variant] });
  assert.deepEqual([...f.records].filter(([key]) => !key.includes('image-requests/')), before);
  assert.equal(f.reads.binary, 2); assert.equal(f.reads.public, 1); assert.equal(f.reads.source, 1);
  assert.ok(f.reads.owner >= 2 && f.reads.checks >= 2);
});

test('new generations resume from exact request references even with more than 200 unrelated operations', async () => {
  const f = await fixture(), first = await f.upload(400), second = await f.upload(800, { principal: 'session:42:second', pending: true });
  const binding = { identity: 42, ownerId: f.owner.Id, generationId: f.input.generationId };
  for (const step of [f.draft, first, second]) {
    await f.store.indexImageRequest(binding, step.writer.requestId, step.operationId, step === f.draft);
    await f.store.indexImageRequest(binding, randomUUID(), step.operationId, step === f.draft);
  }
  for (let i = 0; i < 201; i++) f.records.set(f.store.prefix + 'writer-requests/' + randomUUID(), { data: {} });
  assert.equal((await f.store.writerRequestRegistrations()).complete, false);
  f.store.writerRequestRegistrations = () => assert.fail('indexed generations must not scan project history');
  assert.deepEqual((await f.resume()).uploaded, [first.variant, second.variant]);
  assert.equal((await f.store.pendingMutations()).length, 0);
  f.records.delete(f.store.prefix + 'writer-requests/' + first.writer.requestId);
  await assert.rejects(f.resume(), { code: 'image_resume_unavailable' });
});

test('resuming a legacy generation at the history boundary indexes all verified steps before the next request', async () => {
  const f = await fixture(), first = await f.upload(400);
  for (let i = 0; i < 198; i++) {
    const requestId = randomUUID();
    await f.store.immutable('writer-requests/' + requestId, { requestId, principal: 'session:8:other', identity: 8 });
  }
  assert.deepEqual((await f.resume()).uploaded, [first.variant]);
  const next = await f.upload(800, { principal: renewed, pending: true });
  await f.store.indexImageRequest({ identity: 42, ownerId: f.owner.Id, generationId: f.input.generationId }, next.writer.requestId, next.operationId, false);
  assert.equal((await f.store.writerRequestRegistrations()).complete, false);
  assert.deepEqual((await f.resume()).uploaded, [first.variant, next.variant]);
  assert.equal((await f.store.pendingMutations()).length, 0);
});

for (const held of [true, false]) test('standalone recovery keeps legacy history at the limit for a ' + (held ? 'held' : 'released') + ' upload', async () => {
  const f = await fixture(), first = await f.upload(400, { pending: true, held });
  for (let i = 0; i < 198; i++) {
    const requestId = randomUUID();
    await f.store.immutable('writer-requests/' + requestId, { requestId, principal: 'session:8:other', identity: 8 });
  }
  const input = { operationId: first.operationId, ...(held ? { confirmStopped: true, stoppedRequestId: first.writer.requestId } : {}) };
  const recovery = await recoverImage(f.context, input, f.input.generationId + ':w400', f.store, f.coordinator);
  assert.equal(recovery.value.confirmed, true);
  assert.equal((await f.store.writerRequestRegistrations()).complete, false);
  assert.deepEqual((await f.resume()).uploaded, [first.variant]);
  assert.equal((await f.store.pendingMutations()).length, 0);
});

test('checking a legacy draft receipt cannot shadow later uploads with a draft-only index', async () => {
  const f = await fixture(), first = await f.upload(400);
  f.context.principal = original;
  const recovery = await recoverImage(f.context, { operationId: f.draft.operationId }, f.input.generationId + ':draft', f.store, f.coordinator);
  assert.equal(recovery.value.confirmed, true);
  f.context.principal = renewed;
  assert.deepEqual((await f.resume()).uploaded, [first.variant]);
});

test('a terminal failed size and a missing uncertain file require different actions', async () => {
  const f = await fixture();
  await f.upload(400);
  const failed = await f.upload(800, { missing: true, pending: true });
  await assert.rejects(f.resume(), { code: 'image_recovery_required' });
  const row = await f.store.mutationRow(original, failed.operationId);
  await f.store.partialMutation(original, JSON.parse(row.payload), { ok: false, code: 'backend_failure', status: 502, uncertain: false });
  await assert.rejects(f.resume(), { code: 'image_step_failed' });
  assert.equal(f.files.length, 1);
  assert.equal((await f.store.mutationRow(original, failed.operationId)).state, 'partial');
});

test('a released pending upload with confirmed native bytes reconciles its original key once and never retransmits', async () => {
  const f = await fixture(), step = await f.upload(400, { pending: true });
  assert.deepEqual((await f.resume()).uploaded, [step.variant]);
  assert.equal((await f.store.mutationRow(original, step.operationId)).state, 'completed');
  assert.equal((await f.store.pendingMutations()).length, 0);
  const before = structuredClone([...f.records]);
  assert.deepEqual((await f.resume()).uploaded, [step.variant]);
  assert.deepEqual([...f.records], before);
  assert.equal([...f.records.keys()].some(key => /stopped|abandon/.test(key)), false);
  assert.equal(JSON.stringify([...f.records]).includes('private'), false);
});

test('a native draft with a pending journal entry needs exact reconciliation before returning its recipe', async () => {
  const f = await fixture({ draftPending: true });
  assert.deepEqual((await f.resume()).uploaded, []);
  assert.equal((await f.store.mutationRow(original, f.draft.operationId)).state, 'completed');
  assert.equal((await f.store.pendingMutations()).length, 0);
});

test('held, missing, foreign, or unconfirmed uploads never release a writer, abandon or create a recovery request', async () => {
  for (const options of [{ held: true }, { held: true, prepared: false, missing: true }, { missing: true }, { identity: 7, principal: 'session:7:other' }, { key: 'other-variant-key' }]) {
    const f = await fixture();
    await f.upload(400, { ...options, pending: true });
    const before = structuredClone([...f.records]);
    await assert.rejects(f.resume(), error => [404, 409].includes(error.status));
    assert.deepEqual([...f.records], before);
  }
});

test('a saved receipt may still have a pending fence and repeated registrations for the exact operation', async () => {
  const f = await fixture(), { writer, receipt, variant } = await f.upload();
  const pending = f.records.get(f.store.prefix + 'pending-mutations').data.entries;
  const slot = hash({ principal: original, id: writer.operationId });
  pending[slot] = { ...receipt, state: 'pending', result: null };
  const requestId = randomUUID();
  await f.store.immutable('writer-requests/' + requestId, { ...writer, requestId });
  assert.deepEqual((await f.resume()).uploaded, [variant]);
  assert.equal((await f.store.pendingMutations()).length, 0);
  assert.equal((await f.store.mutationRow(original, writer.operationId)).result, receipt.result);
});

test('ambiguous session registrations cannot establish draft ownership', async () => {
  const f = await fixture(), requestId = randomUUID();
  await f.store.immutable('writer-requests/' + requestId, { ...f.draft.writer, requestId, identity: 7, principal: 'session:7:other' });
  await assert.rejects(f.resume(), { code: 'image_draft_conflict' });
});

test('a different generation and an unrelated cover plan are neither adopted nor reconciled', async () => {
  const f = await fixture(), pending = f.records.get(f.store.prefix + 'pending-mutations').data.entries;
  pending.foreign = { principal: 'session:7:other', operation_id: randomUUID(), state: 'pending', result: null,
    payload: JSON.stringify({ action: 'image-draft', targetId: f.owner.Id, generationId: randomUUID() }) };
  pending.unrelated = { principal: renewed, operation_id: randomUUID(), state: 'pending', result: null,
    payload: JSON.stringify({ action: 'cover', targetId: 97, bytesBase64: 'a'.repeat(33000) }) };
  const before = structuredClone([...f.records]);
  assert.deepEqual((await f.resume()).uploaded, []);
  assert.deepEqual([...f.records].filter(([key]) => !key.includes('image-requests/')), before);
});

test('a concurrent missing upload, a changed file list or revoked source access interrupts resume', async () => {
  for (const fault of ['pending', 'file', 'source']) {
    const f = await fixture();
    const { file } = await f.upload(400, { pending: fault === 'source' });
    const source = f.context.repo.imageSourceSnapshot;
    f.context.repo.imageSourceSnapshot = async id => {
      if (fault === 'pending') await f.upload(800, { missing: true, pending: true });
      if (fault === 'file') file.Version = 'V2.0';
      if (fault === 'source' && f.reads.source > 0) throw denied();
      return source(id);
    };
    await assert.rejects(f.resume(), error => [403, 409].includes(error.status), fault);
    if (fault === 'pending') assert.equal((await f.store.pendingMutations()).length, 1);
  }
});

test('resume requires a live session, current owner Save, source Open, public access and the exact owner revision', async () => {
  for (const fault of ['scope', 'credential', 'identity', 'grant', 'check', 'save', 'source', 'public', 'revision', 'creator', 'active', 'sealed', 'project', 'extra', 'generation']) {
    const f = await fixture();
    const { context, owner, input, folder, root } = f;
    if (fault === 'scope') context.scopes = [];
    if (fault === 'credential') context.credential = null;
    if (fault === 'identity') context.identity.Id = 7;
    if (fault === 'grant') context.grant = { id: randomUUID() };
    if (fault === 'check') context.check = async () => { if (++f.reads.checks === 2) throw denied(); };
    if (fault === 'save') context.repo.assert = async () => { if (f.reads.owner > 1) throw denied(); };
    if (fault === 'source') context.repo.imageSourceSnapshot = async () => { throw denied(); };
    if (fault === 'public') context.repo.anonymousRead = async id => { if (id === 9) throw denied(); };
    if (fault === 'revision') owner.revision = 'sha256:' + 'c'.repeat(64);
    if (fault === 'creator') folder.CreatedById = 7;
    if (fault === 'active') root.Description = JSON.stringify({ ...JSON.parse(root.Description), activeSetId: folder.Id, generationId: folder.Name });
    if (fault === 'sealed') folder.Description = JSON.stringify({ ...JSON.parse(folder.Description), sealed: true });
    if (fault === 'project') context.repo.paths.root = '/Root/Unrelated';
    if (fault === 'extra') input.confirmStopped = true;
    if (fault === 'generation') input.generationId = randomUUID();
    const before = structuredClone([...f.records]);
    await assert.rejects(f.resume(), error => error instanceof DomainError, fault);
    assert.deepEqual([...f.records], before, fault);
  }
});

test('a matching folder alone cannot replace the original session registration, draft key, manifest and completed receipt', async () => {
  for (const fault of ['principal', 'grant', 'key', 'manifest', 'registration', 'truncated', 'receipt', 'revision', 'hash', 'payload']) {
    const f = await fixture({ draftPrincipal: fault === 'principal' ? 'session:7:other' : fault === 'grant' ? 'grant:' + randomUUID() : original,
      draftKey: fault === 'key' ? 'custom-draft-key' : undefined });
    if (fault === 'manifest') {
      const data = JSON.parse(f.folder.Description); data.manifest.recipe.seed++; f.folder.Description = JSON.stringify(data);
    }
    if (fault === 'registration') f.records.get(f.store.prefix + 'writer-requests/' + f.draft.writer.requestId).data.identity = 7;
    if (fault === 'truncated') f.store.writerRequestRegistrations = async () => ({ complete: false, registrations: [] });
    const receipt = f.draft.receipt;
    if (fault === 'receipt') receipt.result = JSON.stringify({ ...JSON.parse(receipt.result), setId: 301 });
    if (fault === 'revision') receipt.result = JSON.stringify({ ...JSON.parse(receipt.result), ownerRevision: 'sha256:' + 'd'.repeat(64) });
    if (fault === 'hash') receipt.request_hash = 'e'.repeat(64);
    if (fault === 'payload') receipt.payload = '{';
    await assert.rejects(f.resume(), error => error instanceof DomainError, fault);
  }
});

test('missing files, foreign keys, duplicate receipts, changed bytes and mismatched native IDs cannot be adopted', async () => {
  for (const fault of ['missing', 'foreign', 'key', 'duplicate', 'bytes', 'id', 'variant', 'parent', 'creator', 'extra', 'unknown']) {
    const f = await fixture();
    const { file, receipt } = await f.upload(400, { missing: fault === 'missing', key: fault === 'key' ? 'custom-variant-key' : undefined,
      ...(fault === 'foreign' ? { principal: 'session:7:other', identity: 7 } : {}) });
    if (fault === 'duplicate') await f.upload(400, { principal: 'session:42:other', missing: true });
    if (fault === 'bytes') f.binaries.get(file.Id)[80] ^= 1;
    if (fault === 'id') file.Id++;
    if (fault === 'variant') {
      const result = JSON.parse(receipt.result); result.variant.sha256 = 'f'.repeat(64); receipt.result = JSON.stringify(result);
    }
    if (fault === 'parent') file.ParentId++;
    if (fault === 'creator') file.CreatedById = 7;
    if (fault === 'extra') f.files.push({ ...file, Id: 4000 });
    if (fault === 'unknown') file.Name = 'random.ext';
    await assert.rejects(f.resume(), error => error instanceof DomainError, fault);
  }
});
