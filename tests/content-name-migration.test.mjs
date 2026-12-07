import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrationManifest, validateManifest, verifyMigration, seoCandidates } from '../scripts/lib/content-name-migration.mjs';
import { executeMigration } from '../scripts/migrate-content-names.mjs';
import { hash } from '../client/api/store.mjs';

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
test('lost apply response stops migration; resume retains exact plan and key without a new preview', async t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-rename-')); t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const source = inventory(); source.rows = source.rows.filter(row => [1, 6, 7].includes(row.Id)); source.total = 3;
  const manifest = migrationManifest(source, binding), before = { ...source.rows[2], revision: 'sha256:before', DisplayName: 'Keep my title' }, after = { ...before, Name: 'old-timeline', Path: binding.project + '/Timelines/old-timeline', revision: 'sha256:after' };
  let previews = 0, applied = false, first = true, savedPreview; const keys = [];
  const planId='12345678-1234-4234-8234-123456789abc';
  const outcome = { ok: true, planId, completed: [{ index: 0, operationId: '32345678-1234-4234-8234-123456789abc', result: { id: 7, name: after.Name, path: after.Path, renamed: true, revision: after.revision } }] };
  const client = { verify: async () => ({ ...binding }), request: async (route, options) => {
    if(route.startsWith('/content/'))return { data: applied ? after : before };
    if(route === '/plans'){ previews++; savedPreview={id:planId,requestHash:hash(options.body),targets:[7],repositoryWrites:0,diff:[{command:0,action:'rename',targetId:7,revision:before.revision,fields:[{field:'Name',before:before.Name,after:after.Name},{field:'Path',before:before.Path,after:after.Path}]}]};return savedPreview; }
    if(route==='/plans/'+planId)return savedPreview;
    assert.equal(route, '/plans/'+planId+'/apply'); keys.push(options.idempotencyKey); applied = true;
    if(first){first=false;throw Object.assign(new Error('lost'), {code:'native_transport_failed'});}return outcome;
  } };
  const options = { manifest, client, token: 'tta_secret-never-written', auditDir: path.join(parent, 'audit'), approveSha256: manifest.sha256 };
  await assert.rejects(executeMigration(options), /Migration stopped/);
  assert.equal(previews, 1); assert.equal(keys.length, 1);
  const previewFile=path.join(options.auditDir,'7','preview.json'),originalPreview=fs.readFileSync(previewFile,'utf8');
  fs.writeFileSync(previewFile,JSON.stringify({...JSON.parse(originalPreview),requestHash:'a'.repeat(64)}));
  await assert.rejects(executeMigration({...options,resume:true}),/preview binding/);
  assert.equal(keys.length,1,'Mismatched cached preview must not dispatch apply');
  fs.writeFileSync(previewFile,originalPreview);
  assert.equal((await executeMigration({ ...options, resume: true })).completed, 1);
  assert.equal(previews, 1); assert.deepEqual(keys, [keys[0], keys[0]]);
  const files = fs.readdirSync(path.join(options.auditDir, '7'));
  for(const name of files)assert.doesNotMatch(fs.readFileSync(path.join(options.auditDir, '7', name), 'utf8'), /tta_secret/);
  const failure=JSON.parse(fs.readFileSync(path.join(options.auditDir,'7',files.find(name=>name.startsWith('failure-'))),'utf8'));
  assert.equal(failure.clientStopped,true);assert.equal(failure.serverInvocationStoppedConfirmed,false);
});

function timelineExecution(t, { wrongBeforeGuid = false, wrongAfterGuid = false, loseFirst = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-rename-review-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const source = inventory(); source.rows = source.rows.filter(row => [1, 6, 7].includes(row.Id)); source.total = 3;
  const guid = '11111111-1111-4111-8111-111111111111', otherGuid = '22222222-2222-4222-8222-222222222222';
  source.rows[2].NodeGuidText = guid;
  const manifest = migrationManifest(source, binding);
  const before = { ...source.rows[2], revision: 'sha256:' + 'a'.repeat(64), NodeGuidText: wrongBeforeGuid ? otherGuid : guid };
  const after = { ...before, Name: 'old-timeline', Path: binding.project + '/Timelines/old-timeline', revision: 'sha256:' + 'b'.repeat(64), NodeGuidText: wrongAfterGuid ? otherGuid : guid };
  const planId = '12345678-1234-4234-8234-123456789abc', alternativeId = '22345678-1234-4234-8234-123456789abc';
  const body = { commands: [{ action: 'rename', targetId: 7, expectedRevision: before.revision, name: after.Name }] };
  const preview = { id: planId, requestHash: hash(body), expiresAt: '2099-01-01T00:00:00.000Z', targets: [7], repositoryWrites: 0, effects: [], counts: { commands: 1, targets: 1, changedFields: 2 }, diff: [{ command: 0, action: 'rename', targetId: 7, revision: before.revision, fields: [{ field: 'Name', before: before.Name, after: after.Name }, { field: 'Path', before: before.Path, after: after.Path }] }] };
  const plans = new Map([[planId, preview], [alternativeId, { ...structuredClone(preview), id: alternativeId }]]), applies = [];
  let applied = false, previews = 0;
  const client = { verify: async () => ({ ...binding }), request: async (route, options = {}) => {
    if (route.startsWith('/content/')) return { data: applied ? after : before };
    if (route === '/plans') { previews++; assert.deepEqual(options.body, body); return structuredClone(preview); }
    const read = route.match(/^\/plans\/([0-9a-f-]{36})$/);
    if (read) { assert.ok(plans.has(read[1])); return structuredClone(plans.get(read[1])); }
    const apply = route.match(/^\/plans\/([0-9a-f-]{36})\/apply$/); assert.ok(apply, route);
    applies.push({ planId: apply[1], key: options.idempotencyKey });
    if (loseFirst && applies.length === 1) throw Object.assign(new Error('simulated lost apply response'), { code: 'native_transport_failed' });
    applied = true;
    return { ok: true, planId: apply[1], completed: [{ index: 0, operationId: '32345678-1234-4234-8234-123456789abc', result: { id: 7, name: after.Name, path: after.Path, revision: after.revision, renamed: true } }] };
  } };
  const options = { manifest, client, token: 'tta_not-a-real-credential', auditDir: path.join(temp, 'audit'), approveSha256: manifest.sha256 };
  return { options, applies, plans, planId, alternativeId, dir: path.join(options.auditDir, '7'), previews: () => previews };
}

test('migration checks the approved Node GUID before apply and after readback', async t => {
  await t.test('before mismatch dispatches no plan or apply', async t => {
    const run = timelineExecution(t, { wrongBeforeGuid: true });
    await assert.rejects(executeMigration(run.options), /Node GUID differs/);
    assert.equal(run.previews(), 0); assert.equal(run.applies.length, 0);
  });
  await t.test('after mismatch stops without a verified receipt', async t => {
    const run = timelineExecution(t, { wrongAfterGuid: true });
    await assert.rejects(executeMigration(run.options), /Node GUID changed/);
    assert.equal(run.applies.length, 1);
    assert.equal(fs.existsSync(path.join(run.dir, 'verified.json')), false);
  });
});

test('resume rejects a different cached rename and a divergent server preview before apply', async t => {
  for (const variant of ['cached-rename', 'server-preview']) await t.test(variant, async t => {
    const run = timelineExecution(t, { loseFirst: true });
    await assert.rejects(executeMigration(run.options), /Migration stopped/);
    if (variant === 'cached-rename') {
      const file = path.join(run.dir, 'preview.json'), preview = JSON.parse(fs.readFileSync(file, 'utf8'));
      preview.id = run.alternativeId; preview.diff[0].fields[0].after = 'different-unapproved-name';
      fs.writeFileSync(file, JSON.stringify(preview));
      const applyFile = path.join(run.dir, 'apply-request.json'), apply = JSON.parse(fs.readFileSync(applyFile, 'utf8'));
      apply.planId = run.alternativeId; fs.writeFileSync(applyFile, JSON.stringify(apply));
    } else run.plans.get(run.planId).effects = ['different-server-effect'];
    await assert.rejects(executeMigration({ ...run.options, resume: true }), /preview diff|preview no longer matches/);
    assert.equal(run.applies.length, 1, 'No additional apply may follow a cache/server mismatch');
  });
});

test('a saved failure binding mismatch cannot bless a different plan/key on the next resume', async t => {
  const run = timelineExecution(t, { loseFirst: true });
  await assert.rejects(executeMigration(run.options), /Migration stopped/);
  const previewFile = path.join(run.dir, 'preview.json');
  fs.writeFileSync(previewFile, JSON.stringify(run.plans.get(run.alternativeId)));
  const applyFile = path.join(run.dir, 'apply-request.json'), apply = JSON.parse(fs.readFileSync(applyFile, 'utf8'));
  apply.planId = run.alternativeId; apply.idempotencyKey = '42345678-1234-4234-8234-123456789abc';
  fs.writeFileSync(applyFile, JSON.stringify(apply));
  const failures = () => fs.readdirSync(run.dir).filter(name => /^failure-.*\.json$/.test(name));
  const count = failures().length;
  await new Promise(resolve => setTimeout(resolve, 5));
  await assert.rejects(executeMigration({ ...run.options, resume: true }), /failure binding|Migration stopped/);
  let secondFailure;
  try { await executeMigration({ ...run.options, resume: true }); } catch (error) { secondFailure = error; }
  assert.equal(run.applies.length, 1, 'Repeated resume must never dispatch the replacement plan/key');
  assert.equal(failures().length, count, 'Invalid saved state must not create a replacement-context failure record');
  assert.ok(secondFailure, 'Every resume must continue to reject the contradictory saved failure');
});
