import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { startBlobFixture } from './helpers/netlify-blobs-fixture.mjs';
import { Coordinator } from '../client/api/coordinator.mjs';
import { createGuard } from '../scripts/lib/native-cms-write-guard.mjs';

// Real SDK -> local BlobsServer HTTP and disk, with actual Coordinator CAS.
// These ordered local checks prove guard behavior, not cloud CAS atomicity or
// native CMS acceptance. No native CMS request or credential is needed here.
let blobs;
before(async () => { blobs = await startBlobFixture(); });
after(async () => { await blobs?.close(); });
const scope = id => ({ version: 2, resources: [{ key: 'node:' + id, mode: 'write' }] });
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const corrupt = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
function fixture() {
  const config = { repositoryUrl: 'https://cms.fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: '/Root/Content/Guard-' + randomUUID(), blobOptions: blobs.blobOptions };
  const coordinator = new Coordinator(config), auditDir = path.join(blobs.directory, 'audit-' + randomUUID());
  fs.mkdirSync(auditDir);
  const input = { manifest: { sha256: 'a'.repeat(64), binding: { repository: config.repositoryUrl, authority: config.authority, project: config.projectRoot } }, scope: scope(10), actor: { id: 42, type: 'User' }, runId: randomUUID(), auditDir };
  return { config, coordinator, input, requestFile: path.join(auditDir, 'shared-write-request.json'), ownerFile: path.join(auditDir, 'shared-write-owner.json'), begin: () => createGuard(config, { coordinator }).begin(input) };
}
const holder = (extra = {}) => ({ requestId: randomUUID(), identity: 99, principal: 'session:99:fixture', scope: scope(90), ...extra });
async function heldRecord(coordinator, owner) { return (await coordinator.record())?.data.owners[owner.requestId]; }
async function seedPending(f, persistedScope, { omitScope = false } = {}) {
  const marker = 'private-payload-must-not-be-decoded-or-copied';
  const row = { operation_id: randomUUID(), principal: 'session:777:foreign', payload: '{not JSON:' + marker, before_state: '[not JSON:' + marker, state: 'pending', ...(omitScope ? {} : { scope: persistedScope }) };
  await f.coordinator.store.blobs.setJSON(f.coordinator.store.prefix + 'pending-mutations', { version: 1, entries: { ownFixtureRow: row } });
  return { row, marker };
}

test('unrelated held writer survives CMS acquisition, assert and release with its exact nonce/scope', async () => {
  const f = fixture(), other = await f.coordinator.acquire(holder()), original = await heldRecord(f.coordinator, other);
  try {
    const lease = await f.begin();
    try {
      await lease.assert();
      assert.deepEqual(await heldRecord(f.coordinator, other), original);
      assert.equal(Object.keys((await f.coordinator.record()).data.owners).length, 2);
    } finally { await lease.release(); }
    await f.coordinator.assertHeld(other);
    assert.deepEqual(await heldRecord(f.coordinator, other), original);
    assert.equal(Object.keys((await f.coordinator.record()).data.owners).length, 1);
  } finally { await f.coordinator.releaseOwned(other); }
});

test('overlapping holder blocks CMS regardless of account and never loses its ownership', async () => {
  for (const identity of [42, 99]) {
    const f = fixture(), other = await f.coordinator.acquire(holder({ identity, principal: 'session:' + identity + ':fixture', scope: scope(10) }));
    const original = await heldRecord(f.coordinator, other);
    try {
      await assert.rejects(f.begin(), error => error.code === 'coordinator_busy');
      await f.coordinator.assertHeld(other);
      assert.deepEqual(await heldRecord(f.coordinator, other), original);
      assert.equal(fs.existsSync(f.ownerFile), false);
    } finally { await f.coordinator.releaseOwned(other); }
  }
});

test('valid persisted pending scope permits unrelated CMS work without decoding private payloads', async () => {
  const f = fixture(), { row, marker } = await seedPending(f, scope(90));
  const lease = await f.begin();
  try {
    await lease.assert();
    assert.deepEqual(await f.coordinator.store.pendingMutations(), [row]);
    for (const file of [f.requestFile, f.ownerFile]) assert.equal(fs.readFileSync(file, 'utf8').includes(marker), false);
  } finally { await lease.release(); }
  assert.deepEqual(await f.coordinator.store.pendingMutations(), [row]);
});

test('persisted overlapping pending scope blocks even with undecodable private bodies', async () => {
  const f = fixture(), { row } = await seedPending(f, scope(10));
  await assert.rejects(f.begin(), /overlapping pending application write/);
  assert.equal(await f.coordinator.record(), null);
  const request = json(f.requestFile);
  assert.equal(await f.coordinator.store.read('writer-requests/' + request.requestId), null);
  assert.equal(fs.existsSync(f.ownerFile), false);
  assert.deepEqual(await f.coordinator.store.pendingMutations(), [row]);
});

test('missing or malformed persisted pending scopes fail closed instead of parsing payloads', async () => {
  for (const persistedScope of [undefined, null, { version: 3, resources: [] }, { version: 2, resources: [{ key: 'unknown:90', mode: 'read' }] }]) {
    const f = fixture(), { row } = await seedPending(f, persistedScope, { omitScope: persistedScope === undefined });
    await assert.rejects(f.begin(), /no supported persisted scope/);
    assert.equal(await f.coordinator.record(), null);
    assert.deepEqual(await f.coordinator.store.pendingMutations(), [row]);
    const request = json(f.requestFile);
    assert.equal(await f.coordinator.store.read('writer-requests/' + request.requestId), null);
  }
});

test('every lease assertion rechecks new pending scopes without releasing the held owner', async () => {
  const f = fixture(), lease = await f.begin(), owner = json(f.ownerFile), original = await heldRecord(f.coordinator, owner);
  try {
    await seedPending(f, scope(10));
    await assert.rejects(lease.assert(), /overlapping pending application write/);
    await f.coordinator.assertHeld(owner);
    assert.deepEqual(await heldRecord(f.coordinator, owner), original);
  } finally { await lease.release(); }
});

test('pending conflict appearing during acquisition releases only the new CMS lease', async () => {
  const f = fixture(), other = await f.coordinator.acquire(holder()), original = await heldRecord(f.coordinator, other);
  const acquire = f.coordinator.acquire.bind(f.coordinator);
  f.coordinator.acquire = async options => { const owner = await acquire(options); await seedPending(f, scope(10)); return owner; };
  try {
    await assert.rejects(f.begin(), /overlapping pending application write/);
    assert.deepEqual(await heldRecord(f.coordinator, other), original);
    await f.coordinator.assertHeld(other);
    const request = json(f.requestFile);
    assert.equal(await heldRecord(f.coordinator, request), undefined);
    assert.equal(Object.keys((await f.coordinator.record()).data.owners).length, 1);
  } finally { await f.coordinator.releaseOwned(other); }
});

test('fresh guard resumes the exact persisted request, nonce and scope without another acquire', async () => {
  const f = fixture(), first = await f.begin(), owner = json(f.ownerFile);
  const originalRequest = fs.readFileSync(f.requestFile, 'utf8'), originalOwner = fs.readFileSync(f.ownerFile, 'utf8');
  const restarted = new Coordinator(f.config);
  let acquisitions = 0;
  const acquire = restarted.acquire.bind(restarted);
  restarted.acquire = async options => { acquisitions++; return acquire(options); };
  const resumed = await createGuard(f.config, { coordinator: restarted }).begin(f.input);
  try {
    await first.assert(); await resumed.assert();
    assert.equal(acquisitions, 0);
    assert.equal(fs.readFileSync(f.requestFile, 'utf8'), originalRequest);
    assert.equal(fs.readFileSync(f.ownerFile, 'utf8'), originalOwner);
    assert.equal((await heldRecord(restarted, owner)).nonce, owner.nonce);
    assert.deepEqual((await heldRecord(restarted, owner)).scope, owner.scope);
  } finally { await resumed.release(); }
  await assert.rejects(first.assert(), error => error.code === 'coordinator_owner_lost');
});

test('forged persisted nonce or owner scope cannot resume or release a real lease', async () => {
  for (const field of ['nonce', 'scope']) {
    const f = fixture(), lease = await f.begin(), owner = json(f.ownerFile), original = await heldRecord(f.coordinator, owner);
    corrupt(f.ownerFile, { ...owner, [field]: field === 'nonce' ? randomUUID() : scope(999) });
    try {
      await assert.rejects(f.begin(), field === 'nonce' ? error => error.code === 'coordinator_owner_lost' : /owner binding differs/);
      await f.coordinator.assertHeld(owner);
      assert.deepEqual(await heldRecord(f.coordinator, owner), original);
    } finally { await lease.release(); }
  }
});

test('lost successful acquire is reconciled from its original UUID and exact held nonce, never repeated', async () => {
  const f = fixture(), acquire = f.coordinator.acquire.bind(f.coordinator); let calls = 0;
  f.coordinator.acquire = async options => { calls++; await acquire(options); throw new Error('Simulated lost acquire acknowledgement.'); };
  await assert.rejects(f.begin(), /lost acquire acknowledgement/);
  const request = json(f.requestFile), original = await heldRecord(f.coordinator, request);
  assert(original); assert.equal(fs.existsSync(f.ownerFile), false);
  const originalRequest = fs.readFileSync(f.requestFile, 'utf8');
  const lease = await f.begin();
  try {
    await lease.assert(); assert.equal(calls, 1);
    assert.equal(fs.readFileSync(f.requestFile, 'utf8'), originalRequest);
    const recovered = json(f.ownerFile);
    assert.equal(recovered.requestId, request.requestId); assert.equal(recovered.nonce, original.nonce);
    assert.deepEqual(recovered.scope, original.scope); assert.deepEqual(await heldRecord(f.coordinator, request), original);
  } finally { await lease.release(); }
});

test('registered acquire without a held lease never retries or switches to a fresh UUID', async () => {
  const f = fixture(), other = await f.coordinator.acquire(holder({ scope: scope(10) })), acquire = f.coordinator.acquire.bind(f.coordinator); let calls = 0;
  f.coordinator.acquire = async options => { calls++; return acquire(options); };
  await assert.rejects(f.begin(), error => error.code === 'coordinator_busy');
  const requestBytes = fs.readFileSync(f.requestFile, 'utf8'), request = json(f.requestFile), registered = (await f.coordinator.store.read('writer-requests/' + request.requestId)).data;
  await f.coordinator.releaseOwned(other);
  const writerBefore = (await f.coordinator.record()).data;
  await assert.rejects(f.begin(), /registered without a confirmed lease/);
  assert.equal(calls, 1); assert.equal(fs.existsSync(f.ownerFile), false);
  assert.equal(fs.readFileSync(f.requestFile, 'utf8'), requestBytes);
  assert.deepEqual((await f.coordinator.store.read('writer-requests/' + request.requestId)).data, registered);
  assert.deepEqual((await f.coordinator.record()).data, writerBefore);
});

test('wrong saved owner or request binding fails before altering a real held writer', async () => {
  for (const field of ['identity', 'principal', 'binding', 'manifestSha256', 'requestId']) {
    const f = fixture(), lease = await f.begin(), request = json(f.requestFile), owner = json(f.ownerFile), original = await heldRecord(f.coordinator, owner);
    corrupt(f.requestFile, { ...request, [field]: field === 'identity' ? 99 : field === 'requestId' ? '../invalid' : 'different' });
    try {
      await assert.rejects(f.begin()); await f.coordinator.assertHeld(owner);
      assert.deepEqual(await heldRecord(f.coordinator, owner), original);
    } finally { await lease.release(); }
  }
});

test('invalid repository/project/authority, run, scope or actor never acquires a writer', async () => {
  for (const kind of ['repository', 'project', 'authority', 'missing-authority', 'run', 'scope', 'actor-zero', 'actor-string']) {
    const f = fixture();
    if (kind === 'repository') f.input.manifest.binding.repository = 'https://other.fixture.invalid';
    if (kind === 'project') f.input.manifest.binding.project += '/other';
    if (kind === 'authority') f.input.manifest.binding.authority = 'https://other-auth.fixture.invalid';
    if (kind === 'missing-authority') delete f.config.authority;
    if (kind === 'run') f.input.runId = '../invalid';
    if (kind === 'scope') f.input.scope = { version: 2, resources: [{ key: 'unknown:1', mode: 'write' }] };
    if (kind === 'actor-zero') f.input.actor.id = 0;
    if (kind === 'actor-string') f.input.actor.id = '42';
    await assert.rejects(f.begin(), undefined, kind);
    assert.equal(await f.coordinator.record(), null, kind);
    assert.equal(fs.existsSync(f.ownerFile), false, kind);
    if (fs.existsSync(f.requestFile)) assert.equal(await f.coordinator.store.read('writer-requests/' + json(f.requestFile).requestId), null, kind);
  }
});
