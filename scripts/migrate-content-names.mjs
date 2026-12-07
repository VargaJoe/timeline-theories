import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createClient } from './m1-client.mjs';
import { migrationManifest, validateManifest, verifyMigration, seoCandidates } from './lib/content-name-migration.mjs';

const check = (value, message) => { if (!value) throw new Error(message); };
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const stableFields = ['Id', 'ParentId', 'Type', 'DisplayName', 'Title', 'Subtitle', 'Description', 'Notes', 'Position', 'MediaItem', 'IsVisible', 'SortOrder', 'TimelineType', 'MediaType', 'ExternalLinks'];
const canonical = value => Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const requestHash = value => createHash('sha256').update(canonical(value)).digest('hex');
const uuid = value => typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
function expectedRequest(change,before){return {commands:[{action:'rename',targetId:change.id,expectedRevision:before.revision,name:change.newName}]};}
function checkBefore(change,before){
  check(before.Id===change.id&&before.ParentId===change.parentId&&before.Type===change.type&&before.Name===change.oldName&&before.Path===change.oldPath&&typeof before.revision==='string','Saved before-state differs from manifest: '+change.id);
  check(!change.nodeGuid||before.NodeGuidText===change.nodeGuid,'Node GUID differs from manifest: '+change.id);
  check(!change.modificationDate||before.ModificationDate===change.modificationDate,'Target changed since inventory: '+change.id);
}
function checkPreview(preview,change,before,body){
  check(uuid(preview.id)&&preview.requestHash===requestHash(body)&&preview.repositoryWrites===0&&preview.targets?.length===1&&preview.targets[0]===change.id&&preview.diff?.length===1,'Saved preview binding differs from manifest.');
  const diff=preview.diff[0],expected=[{field:'Name',before:change.oldName,after:change.newName},{field:'Path',before:change.oldPath,after:change.oldPath.slice(0,-change.oldName.length)+change.newName}];
  check(diff.command===0&&diff.action==='rename'&&diff.targetId===change.id&&diff.revision===before.revision&&canonical(diff.fields)===canonical(expected),'Saved preview diff differs from approved rename.');
}

/** One saved plan and one saved key per target. Resume never invents either. */
export async function executeMigration({ manifest, client, token, auditDir, resume = false, approveSha256 }) {
  validateManifest(manifest);
  check(approveSha256 === manifest.sha256, 'Explicit approval must match the reviewed manifest SHA256.');
  const binding = await client.verify();
  check(binding.repository === manifest.binding.repository && binding.authority === manifest.binding.authority && binding.project === manifest.binding.project, 'Gateway binding mismatch.');
  const root = path.resolve(auditDir), bindingFile = path.join(root, 'migration.json');
  if (fs.existsSync(root)) {
    check(resume && fs.existsSync(bindingFile) && json(bindingFile).sha256 === manifest.sha256, 'Existing audit directory requires --resume true and the same manifest.');
  } else { fs.mkdirSync(root, { recursive: false }); save(bindingFile, manifest); }
  const completed = [];
  for (const change of manifest.changes) {
    const dir = path.join(root, String(change.id));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    const file = name => path.join(dir, name + '.json');
    let before;
    if (fs.existsSync(file('before'))) before = json(file('before'));
    else {
      before = (await client.request('/content/' + change.id + '?purpose=rename', { token })).data;
      checkBefore(change,before);save(file('before'), before);
    }
    checkBefore(change,before);
    const body=expectedRequest(change,before);
    if (!fs.existsSync(file('preview-request'))) save(file('preview-request'), { requestId: randomUUID(), at: new Date().toISOString(), manifestSha256:manifest.sha256,body });
    const previewRequest=json(file('preview-request'));
    check(previewRequest.manifestSha256===manifest.sha256&&uuid(previewRequest.requestId)&&canonical(previewRequest.body)===canonical(body),'Saved preview request differs from manifest.');
    if (!fs.existsSync(file('preview'))) {
      // Preview has no repository writes, so a lost preview may safely be prepared again.
      const preview = await client.request('/plans', { method: 'POST', token, body: json(file('preview-request')).body });
      checkPreview(preview,change,before,body);
      save(file('preview'), preview);
    }
    const preview = json(file('preview'));
    checkPreview(preview,change,before,body);
    const actualPreview=await client.request('/plans/'+preview.id,{token});
    checkPreview(actualPreview,change,before,body);
    check(canonical(actualPreview)===canonical(preview),'Saved preview no longer matches the gateway plan.');
    if (!fs.existsSync(file('apply-request'))) save(file('apply-request'), { requestId: randomUUID(), at: new Date().toISOString(), manifestSha256:manifest.sha256,targetId:change.id,planId: preview.id, idempotencyKey: randomUUID(), body: {} });
    const apply = json(file('apply-request'));
    check(apply.planId===preview.id&&apply.manifestSha256===manifest.sha256&&apply.targetId===change.id&&uuid(apply.requestId)&&uuid(apply.idempotencyKey)&&canonical(apply.body)==='{}','Saved apply binding mismatch.');
    // Validate every retained attempt before entering the network catch. A
    // corrupt local record must never be rewritten as a new invocation failure.
    const failures=fs.readdirSync(dir).filter(name=>/^failure-.*\.json$/.test(name)).sort().map(name=>json(path.join(dir,name)));
    for(const failure of failures)check(failure.manifestSha256===manifest.sha256&&failure.targetId===change.id&&failure.planId===apply.planId&&failure.idempotencyKey===apply.idempotencyKey&&(failure.jobId===null||uuid(failure.jobId)),'Saved failure binding mismatch.');
    const last=failures.at(-1);
    if (!fs.existsSync(file('outcome'))) {
      let outcome;
      try {
        outcome = last?.jobId ? await client.request('/jobs/' + last.jobId, { token }) : await client.request('/plans/' + apply.planId + '/apply', { method: 'POST', token, body: apply.body, idempotencyKey: apply.idempotencyKey });
      } catch (error) {
        save(file('failure-' + Date.now() + '-' + randomUUID()), { at: new Date().toISOString(), manifestSha256:manifest.sha256,targetId:change.id,code: error.code ?? 'transport_failed', jobId: error.jobId ?? null, planId: apply.planId, idempotencyKey: apply.idempotencyKey, result: error.result ?? null, clientStopped:true,serverInvocationStoppedConfirmed:false });
        throw new Error('Migration stopped at ' + change.id + '; keep this audit directory. Resume only this saved plan/key or inspect its owned job/recovery.');
      }
      save(file('outcome'), outcome);
    }
    const outcome = json(file('outcome'));
    const receipt=outcome.completed?.[0],expectedPath=change.oldPath.slice(0,-change.oldName.length)+change.newName;
    check(outcome.ok===true&&outcome.planId===preview.id&&outcome.completed?.length===1&&receipt.index===0&&uuid(receipt.operationId)&&receipt.result.id===change.id&&receipt.result.name===change.newName&&receipt.result.path===expectedPath&&receipt.result.renamed===true&&typeof receipt.result.revision==='string','Saved outcome needs inspection; no later rename was dispatched.');
    if(fs.existsSync(file('verified'))){
      const verified=json(file('verified'));
      check(verified.manifestSha256===manifest.sha256&&verified.id===change.id&&verified.planId===preview.id&&verified.idempotencyKey===apply.idempotencyKey&&verified.oldName===change.oldName&&verified.newName===change.newName&&verified.oldPath===change.oldPath&&verified.newPath===change.oldPath.slice(0,-change.oldName.length)+change.newName,'Saved verified record differs from manifest.');
      completed.push(verified);continue;
    }
    const after = (await client.request('/content/' + change.id + '?purpose=rename', { token })).data;
    check(after.Id === change.id && after.Name === change.newName && after.Path === change.oldPath.slice(0, -change.oldName.length) + change.newName, 'Rename readback mismatch.');
    for (const field of stableFields) check(JSON.stringify(before[field]) === JSON.stringify(after[field]), 'Unexpected field change: ' + field + ' at ' + change.id);
    check(!change.nodeGuid||after.NodeGuidText===change.nodeGuid,'Node GUID changed after rename: '+change.id);
    const verified = { id: change.id, manifestSha256:manifest.sha256,at: new Date().toISOString(), planId: preview.id, idempotencyKey: apply.idempotencyKey, operationId: outcome.completed[0].operationId, oldName: change.oldName, newName: after.Name, oldPath: before.Path, newPath: after.Path, beforeRevision: before.revision, afterRevision: after.revision };
    if(!fs.existsSync(file('after')))save(file('after'), after);
    save(file('verified'), verified); completed.push(verified);
  }
  return { completed: completed.length, manifestSha256: manifest.sha256, auditDir: root, finalInventoryVerificationRequired: true };
}

async function main() {
  const [command, ...args] = process.argv.slice(2), flags = {};
  for (let i = 0; i < args.length; i += 2) { check(args[i]?.startsWith('--') && args[i + 1], 'Use --name value options.'); flags[args[i].slice(2)] = args[i + 1]; }
  if (command === 'plan') {
    const manifest = migrationManifest(json(flags.inventory), json(flags.config), {targetIds:flags.ids?flags.ids.split(',').map(Number):undefined});
    fs.mkdirSync(flags.out, { recursive: false });
    save(path.join(flags.out, 'manifest.json'), manifest);
    save(path.join(flags.out, 'seo-candidates.private.json'), { candidates: seoCandidates(manifest), deployment: 'Not installed. Review public visibility before use.' });
    const columns = ['id', 'type', 'oldName', 'newName', 'oldPath', 'newPath', 'directRename'];
    fs.writeFileSync(path.join(flags.out, 'old-to-new.tsv'), columns.join('\t') + '\n' + manifest.pathMap.map(row => columns.map(key => JSON.stringify(row[key])).join('\t')).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ sha256: manifest.sha256, directRenames: manifest.changes.length, affectedPaths: manifest.pathMap.length, repositoryWrites: 0, output: path.resolve(flags.out) }));
  } else if (command === 'apply') {
    const manifest = validateManifest(json(flags.manifest)), config = json(flags.config);
    for (const key of ['baseUrl', 'repository', 'authority', 'project']) check(config[key] === manifest.binding[key], 'Client configuration differs from manifest.');
    const raw = fs.readFileSync(flags['token-file'], 'utf8').trim(), token = raw.startsWith('{') ? JSON.parse(raw).token : raw;
    check(typeof token === 'string' && token.startsWith('tta_'), 'A scoped application credential is required.');
    console.log(JSON.stringify(await executeMigration({ manifest, client: createClient(config), token, auditDir: flags['audit-dir'], resume: flags.resume === 'true', approveSha256: flags['approve-sha256'] })));
  } else if (command === 'verify') console.log(JSON.stringify(verifyMigration(json(flags.manifest), json(flags.inventory))));
  else throw new Error('Commands: plan --inventory --config --out; apply --manifest --config --token-file --audit-dir --approve-sha256 [--resume true]; verify --manifest --inventory. Files contain private content metadata; use an ignored project directory.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });
