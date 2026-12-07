import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrationManifest, validateManifest, verifyMigration, seoCandidates, digest } from '../scripts/lib/content-name-migration.mjs';
import { prepareNativeMigration, applyNativeMigration, cmsMigrationScope } from '../scripts/lib/native-cms-name-migration.mjs';
import { scopesConflict } from '../client/api/mutation-scopes.mjs';
import { readNativeCredential, runMigrationCli } from '../scripts/migrate-content-names.mjs';
import { spawnSync } from 'node:child_process';

const binding = { baseUrl: 'https://app.test/api/v1', repository: 'https://repo.test', authority: 'https://auth.test', project: '/Root/Content/project' };
const row = (Id, ParentId, Name, parent, Type = 'Folder') => ({ Id, ParentId, Name, Path: parent + '/' + Name, Type, ModificationDate: '2026-01-01T00:00:00Z' });
function inventory() {
  const root = row(1, 999, 'project', '/Root/Content', 'Workspace'), media = row(2, 1, 'MediaLibrary', root.Path), folder = row(3, 2, 'Old Folder', media.Path), leaf = row(4, 3, 'Old Film', folder.Path, 'MediaItem'), child = row(5, 3, 'valid', folder.Path, 'MediaItem'), timelines = row(6, 1, 'Timelines', root.Path), timeline = row(7, 6, 'Old Timeline', timelines.Path, 'Timeline');
  return { scope: binding.project, total: 7, rows: [root, media, folder, leaf, child, timelines, timeline] };
}
test('migration orders children first and audits implicit descendant paths without renaming valid names', () => {
  const source = inventory(), plan = migrationManifest(source, binding);
  assert.deepEqual(plan.changes.map(row => row.id), [4, 3, 7]);
  assert.equal(plan.pathMap.find(row => row.id === 5).directRename, false);
  assert.equal(plan.pathMap.find(row => row.id === 4).newPath, binding.project + '/MediaLibrary/old-folder/old-film');
  assert.deepEqual(seoCandidates(plan).map(row => [row.from, row.to]), [['/timelines/Old%20Timeline', '/timelines/old-timeline']]);
  const mapped = new Map(plan.pathMap.map(row => [row.id, row]));
  const after = { ...source, rows: source.rows.map(row => mapped.has(row.Id) ? { ...row, Name: mapped.get(row.Id).newName, Path: mapped.get(row.Id).newPath } : row) };
  assert.equal(verifyMigration(plan, after).verified, true);
  after.rows[0].Id = 900;
  assert.throws(() => verifyMigration(plan, after), /identity/);
});
test('migration fails closed for collisions, incomplete trees, system targets and changed manifest', () => {
  const source = inventory(); source.rows[4].Name = 'old-film'; source.rows[4].Path = source.rows[2].Path + '/old-film';
  assert.throws(() => migrationManifest(source, binding), /collision/);
  const missing = inventory(); missing.rows.splice(2, 1); missing.total--;
  assert.throws(() => migrationManifest(missing, binding), /parent/);
  const system = inventory(); system.rows[3].Type = 'SystemFolder';
  assert.throws(() => migrationManifest(system, binding), /unsupported/);
  const plan = migrationManifest(inventory(), binding); plan.changes[0].newName = 'injected';
  assert.throws(() => validateManifest(plan), /hash/);
});

test('expanded entry references survive migration and changed/ambiguous targets fail closed',()=>{
 const source=inventory();source.rows.push({...row(8,7,'entry',source.rows.find(r=>r.Id===7).Path,'TimelineEntry'),MediaItem:[{Id:70}]});source.total++;
 const manifest=migrationManifest(source,binding),map=new Map(manifest.pathMap.map(row=>[row.id,row]));const after={...source,rows:source.rows.map(row=>map.has(row.Id)?{...row,Name:map.get(row.Id).newName,Path:map.get(row.Id).newPath}:structuredClone(row))};
 assert.equal(verifyMigration(manifest,after).verified,true);after.rows.find(row=>row.Id===8).MediaItem={results:[{Id:71}]};assert.throws(()=>verifyMigration(manifest,after),/reference fields/);
 source.rows.find(row=>row.Id===8).MediaItem=[{Id:70},{Id:71}];assert.throws(()=>migrationManifest(source,binding),/Ambiguous/);
});

test('verification reports legitimate unrelated edits/creates/deletes while rejecting new affected descendants',()=>{
 const source=inventory(),manifest=migrationManifest(source,binding,{targetIds:[7]}),change=manifest.pathMap[0],after=structuredClone(source);Object.assign(after.rows.find(row=>row.Id===7),{Name:change.newName,Path:change.newPath});after.rows.find(row=>row.Id===4).Description='Independent edit';after.rows=after.rows.filter(row=>row.Id!==5);after.rows.push(row(9,2,'new-sibling',source.rows.find(row=>row.Id===2).Path,'MediaItem'));const result=verifyMigration(manifest,after);assert.equal(result.verified,true);assert.deepEqual(result.unrelatedDrift,{createdIds:[9],deletedIds:[5],changedIds:[4]});
 after.rows.push(row(10,7,'new-entry',change.newPath,'TimelineEntry'));after.total++;assert.throws(()=>verifyMigration(manifest,after),/outside the approved/);
});

const guid = '11111111-1111-4111-8111-111111111111';
const otherGuid = '22222222-2222-4222-8222-222222222222';
const clone = value => structuredClone(value);
function nativeRun(t, { patchMode = 'normal', afterMutation } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-native-name-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = inventory(); source.rows = source.rows.filter(row => [1, 6, 7].includes(row.Id)); source.total = 3;
  source.rows.find(row => row.Id === 7).NodeGuidText = guid;
  const manifest = migrationManifest(source, binding), target = source.rows.find(row => row.Id === 7);
  const before = { data: { ...target, NodeGuidText: guid, Version: '1.0', CreationDate: '2025-01-01T00:00:00Z', CreatedById: 1 },
    content: { DisplayName: 'Keep my readable title', Description: 'Keep these notes', MediaItem: 42 },
    binary: { state: 'present', sha256: 'a'.repeat(64), byteLength: 900, contentType: 'image/png' },
    acl: { id: 7, path: target.Path, entries: [{ identity: { id: 77 }, inherited: true, permissions: { Open: { value: 'allow' } } }] } };
  let current = clone(before), actorId = 100;
  const patches = [], leases = [], blocked = [];
  const commit = () => {
    current = clone(before); current.data.Name = manifest.changes[0].newName;
    current.data.Path = target.Path.slice(0, -target.Name.length) + current.data.Name;
    current.data.Version = '2.0'; current.data.ModificationDate = '2026-01-02T00:00:00Z';
    current.acl.path = current.data.Path; afterMutation?.(current);
  };
  const cms = { repository: binding.repository, project: binding.project,
    identity: async () => ({ id: actorId, type: 'User' }),
    snapshot: async (id, type) => { assert.equal(id, 7); assert.equal(type, 'Timeline'); return clone(current); },
    patchName: async (id, name) => {
      patches.push({ method: 'PATCH', id, body: { Name: name } }); assert.equal(id, 7); assert.equal(name, manifest.changes[0].newName);
      if (patchMode !== 'lost-before') commit();
      if (patchMode.startsWith('lost-')) throw new Error('Simulated native connection loss.');
      return { status: 204 };
    } };
  const guard = { begin: async ({ scope, actor, runId }) => {
    if (blocked.some(entry => scopesConflict(entry.scope, scope))) throw new Error('Conflicting shared writer held.');
    let lease = leases.find(entry => entry.runId === runId && entry.active);
    if (!lease) { lease = { runId, scope, actor: actor.id, active: true, assertions: 0, releases: 0 }; leases.push(lease); }
    return { assert: async () => { assert.equal(lease.active, true); lease.assertions++; }, release: async () => { lease.active = false; lease.releases++; } };
  } };
  const auditDir = path.join(temp, 'audit'), options = { manifest, cms, auditDir, guard, approveSha256: manifest.sha256 };
  return { temp, manifest, cms, auditDir, options, before, patches, leases, blocked, commit,
    mutate: action => action(current), actor: id => { actorId = id; }, step: name => path.join(auditDir, 'steps', '7', name + '.json') };
}
const prepare = run => prepareNativeMigration(run.options);
const apply = run => applyNativeMigration(run.options);
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const overwrite = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

test('native preparation is GET-only and acknowledged PATCH plus cached readback dispatch at most once', async t => {
  const run = nativeRun(t);
  assert.equal((await prepare(run)).repositoryWrites, 0); assert.equal(run.patches.length, 0); assert.equal(run.leases.length, 0);
  assert.equal((await apply(run)).completed, 1); assert.equal(run.patches.length, 1);
  assert.deepEqual(run.patches[0], { method: 'PATCH', id: 7, body: { Name: 'old-timeline' } });
  assert.equal(read(run.step('verified')).acknowledged, true); assert.equal(run.leases[0].active, false);
  assert.equal((await apply(run)).completed, 1); assert.equal(run.patches.length, 1, 'Cached verified intent must never PATCH twice');
});

test('lost PATCH ack keeps its original lease even when readback already shows the intended new Name', async t => {
  const run = nativeRun(t, { patchMode: 'lost-committed' }); await prepare(run);
  await assert.rejects(apply(run), /terminal|acknowledg|stop|uncertain/i);
  assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true);
  assert.equal(fs.existsSync(run.step('verified')), false, 'A new Name alone is not original server completion proof');
  assert.equal(read(run.step('dispatch-error')).serverStoppedConfirmed, false);
  await assert.rejects(apply(run), /terminal|acknowledg|stop|uncertain/i);
  assert.equal(run.patches.length, 1, 'Resume reads the original intent and never redispatches');
  assert.equal(run.leases[0].active, true); assert.equal(fs.existsSync(run.step('verified')), false);
});

test('resume receipt hashes the retained after evidence even when fresh JSON key order differs',async t=>{
 const run=nativeRun(t);await prepare(run);await apply(run);const saved=Object.fromEntries(Object.entries(read(run.step('after'))).reverse());overwrite(run.step('after'),saved);fs.unlinkSync(run.step('verified'));await apply(run);assert.equal(read(run.step('verified')).afterSha256,digest(saved));await apply(run);assert.equal(run.patches.length,1);
});

test('uncertain before-state retains its lease and never replays even after a later matching readback', async t => {
  const run = nativeRun(t, { patchMode: 'lost-before' }); await prepare(run);
  await assert.rejects(apply(run), /Name\/Path|terminal|acknowledg|stop|uncertain/i); assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true);
  assert.equal(read(run.step('dispatch-error')).serverStoppedConfirmed, false);
  await assert.rejects(apply(run), /Name\/Path|terminal|acknowledg|stop|uncertain/i); assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true);
  run.commit(); // A matching state still supplies no explicit original terminal proof.
  await assert.rejects(apply(run), /terminal|acknowledg|stop|uncertain/i);
  assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true); assert.equal(fs.existsSync(run.step('verified')), false);
  const failures = fs.readdirSync(run.auditDir).filter(name => name.startsWith('failure-')).map(name => read(path.join(run.auditDir, name)));
  assert.ok(failures.length >= 2); assert.ok(failures.every(row => row.uncertain && row.ownLeaseRetained && row.serverStoppedConfirmed === false));
});

test('manifest, cached preparation and cached native intent tamper stop without an extra dispatch', async t => {
  await t.test('changed approved manifest', async t => {
    const run = nativeRun(t); await prepare(run); const manifest = clone(run.manifest); manifest.changes[0].newName = 'unapproved';
    await assert.rejects(applyNativeMigration({ ...run.options, manifest }), /hash|policy/); assert.equal(run.patches.length, 0);
  });
  await t.test('cached manifest contradiction', async t => {
    const run = nativeRun(t); await prepare(run); const file = path.join(run.auditDir, 'manifest.json'), cached = read(file); cached.changes[0].newName = 'unapproved'; overwrite(file, cached);
    await assert.rejects(apply(run), /preparation binding/); assert.equal(run.patches.length, 0); assert.equal(run.leases.length, 0);
  });
  await t.test('cached target identity changed', async t => {
    const run = nativeRun(t); await prepare(run); const file = path.join(run.auditDir, 'before', '7.json'), before = read(file); before.data.NodeGuidText = otherGuid; overwrite(file, before);
    await assert.rejects(apply(run), /approved identity/); assert.equal(run.patches.length, 0);
  });
  await t.test('uncertain intent body changed', async t => {
    const run = nativeRun(t, { patchMode: 'lost-before' }); await prepare(run); await assert.rejects(apply(run), /Name\/Path/);
    const intent = read(run.step('intent')); intent.body.Name = 'different'; overwrite(run.step('intent'), intent);
    await assert.rejects(apply(run), /intent differs/); assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true);
  });
});

test('GUID, original binary, content reference or ACL changes stop native migration and retain uncertain dispatch proof', async t => {
  const variants = [
    ['GUID', value => { value.data.NodeGuidText = otherGuid; }, /identity changed/],
    ['binary', value => { value.binary.sha256 = 'b'.repeat(64); }, /binary changed/],
    ['reference', value => { value.content.MediaItem = 99; }, /human fields or references/],
    ['ACL', value => { value.acl.entries[0].permissions.Open.value = 'deny'; }, /ACL changed/],
  ];
  for (const [name, afterMutation, message] of variants) await t.test(name, async t => {
    const run = nativeRun(t, { afterMutation }); await prepare(run); await assert.rejects(apply(run), message);
    assert.equal(run.patches.length, 1); assert.equal(run.leases[0].active, true); assert.equal(fs.existsSync(run.step('verified')), false);
    await assert.rejects(apply(run), message); assert.equal(run.patches.length, 1, 'Integrity failure must not replay PATCH');
  });
});

test('pre-dispatch changes and native account changes fail before PATCH', async t => {
  await t.test('native account changed after GET-only preparation', async t => {
    const run = nativeRun(t); await prepare(run); run.actor(101); await assert.rejects(apply(run), /account changed/); assert.equal(run.patches.length, 0); assert.equal(run.leases.length, 0);
  });
  await t.test('current binary changed since preparation', async t => {
    const run = nativeRun(t); await prepare(run); run.mutate(value => { value.binary.byteLength++; });
    await assert.rejects(apply(run), /changed before dispatch/); assert.equal(run.patches.length, 0); assert.equal(run.leases[0].active, false);
  });
  await t.test('no external shared guard', async t => {
    const run = nativeRun(t); await prepare(run); await assert.rejects(applyNativeMigration({ ...run.options, guard: undefined }), /shared-write guard/); assert.equal(run.patches.length, 0);
  });
});

test('native scopes conflict by shared resources, independent of user, while unrelated sibling writes remain separate', async t => {
  const run = nativeRun(t); await prepare(run);
  const source = inventory(); source.rows = source.rows.filter(row => [1, 6, 7].includes(row.Id)); source.rows[2].NodeGuidText = guid;
  source.rows.push({ ...source.rows[2], Id: 8, Name: 'Other Timeline', Path: binding.project + '/Timelines/Other Timeline', NodeGuidText: otherGuid }); source.total = 4;
  const other = migrationManifest(source, binding, { targetIds: [8] }), ownScope = cmsMigrationScope(run.manifest), otherScope = cmsMigrationScope(other);
  assert.equal(scopesConflict(ownScope, ownScope), true); assert.equal(scopesConflict(ownScope, otherScope), false);
  run.blocked.push({ scope: ownScope, actor: 999, runId: 'foreign-user' });
  await assert.rejects(apply(run), /Conflicting shared writer/); assert.equal(run.patches.length, 0);
  run.blocked.splice(0, 1, { scope: otherScope, actor: 999, runId: 'foreign-unrelated' });
  assert.equal((await apply(run)).completed, 1); assert.equal(run.patches.length, 1);
  assert.equal(run.blocked.length, 1, 'Releasing our lease must preserve the unrelated user writer'); assert.equal(run.blocked[0].actor, 999);
});

test('thin CLI accepts only native credential files, needs no app endpoint, and logs no malformed credential content', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-native-cli-')); t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const credential = path.join(temp, 'credential.json'); overwrite(credential, { backendAuth: 'ApiKey', credential: 'native-test-secret' });
  assert.deepEqual(readNativeCredential(credential), { backendAuth: 'ApiKey', credential: 'native-test-secret' });
  overwrite(credential, { backendAuth: 'Bearer', credential: 'own-native-bearer' }); assert.equal(readNativeCredential(credential).backendAuth, 'Bearer');
  overwrite(credential, { backendAuth: 'Bearer', credential: 'tta_old-app-key' }); assert.throws(() => readNativeCredential(credential), /native CMS credential/);
  const config = path.join(temp, 'config.json'), input = path.join(temp, 'inventory.json'), out = path.join(temp, 'plan');
  overwrite(config, { repository: binding.repository, project: binding.project }); overwrite(input, inventory());
  const result = await runMigrationCli(['plan', '--inventory', input, '--config', config, '--out', out, '--ids', '7']);
  assert.equal(result.repositoryWrites, 0); const manifest = read(path.join(out, 'manifest.json'));
  assert.equal(manifest.binding.baseUrl, binding.repository); assert.equal(manifest.binding.authority, binding.repository); assert.deepEqual(manifest.changes.map(row => row.id), [7]);
  fs.writeFileSync(credential, '{"credential":"never-print-this-private-value",');
  const child = spawnSync(process.execPath, ['scripts/migrate-content-names.mjs', 'prepare', '--manifest', path.join(out, 'manifest.json'), '--config', config, '--credential-file', credential, '--audit-dir', path.join(temp, 'audit')], { cwd: path.resolve('.'), encoding: 'utf8' });
  assert.equal(child.status, 1); assert.doesNotMatch(child.stdout + child.stderr, /never-print-this-private-value/); assert.match(child.stderr, /native_cms_migration_failed/);
});
