'use strict';
// Local Docker UI acceptance. The old session journal is an explicitly seeded
// test fixture; backend ACL, recovery, fresh publication and file reads are real.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const local = require('./m0-local-api.cjs');
const { permissions, READ_PERMISSIONS, WRITE_PERMISSIONS } = require('./m0-acl.cjs');
const { png, sha256 } = require('./helpers/image-variant-fixture.cjs');
const playwright = require(process.env.M0_PLAYWRIGHT_MODULE_PATH || path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright'));
const executablePath = process.env.M0_CHROMIUM_EXECUTABLE_PATH || path.join(process.env.LOCALAPPDATA, 'ms-playwright/chromium-1234/chrome-win64/chrome.exe');
const FRONTEND = 'https://localhost:8080', ROOT = '/Root/Content/timelines', CONTAINER = 'timeline-stock-app-app-1';
const transientReads = process.argv.includes('--transient-image-reads');
const foreignDraftIsolation = process.argv.includes('--foreign-draft-isolation');
const transientJobReads = process.argv.includes('--transient-job-reads');
const accountBoundRecovery = process.argv.includes('--account-bound-recovery') || foreignDraftIsolation;
const heldConflictingWriter = process.argv.includes('--held-conflicting-writer');
if (accountBoundRecovery && transientReads) throw new Error('Run account-bound recovery and transient-read scenarios separately.');
const docker = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', windowsHide: true, timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const uuid = crypto.randomUUID(), prefix = 'q-pending-image-' + uuid;
const directory = path.join(local.ROOT, 'pending-image-recovery', uuid);
fs.mkdirSync(directory, { recursive: true });
const report = { version: 2, startedAt: new Date().toISOString(), passed: false, prefix, accountBoundRecovery, foreignDraftIsolation, heldConflictingWriter, transientJobReads, injectedJobReads: [], jobOutcomes: [],
  limitations: heldConflictingWriter
    ? 'A synthetic stopped old-session invocation with its scoped writer deliberately retained, not a real interrupted cloud write. Synchronous seed-process exit proves the fixture invocation stopped; no timer is used. Real Docker gateway, SNAuth, current SenseNet ACL, recovery and publication.'
    : 'A synthetic stopped old-session journal fixture with its writer released, not a real interrupted cloud write. Real Docker gateway, SNAuth, current SenseNet ACL, recovery and publication.', checks: [] };
const fixtures = [], accounts = local.readAccounts();
let browser, page, seeded = false, recovered = false;
let storeDirectory;
const save = () => fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
const typeNames = value => (Array.isArray(value) ? value : value?.results || []).map(type => typeof type === 'string' ? type : type.Name).sort();
function readLocalState(key) {
  try { const file = path.join(storeDirectory, key); assert.ok(fs.statSync(file).size <= 20 * 1024 * 1024); return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function localStateIsIdle() {
  const writer = readLocalState('writer'), pending = readLocalState('pending-mutations');
  return (!writer || writer.state === 'released') && Object.keys(pending?.entries || {}).length === 0;
}
function assertOriginalPending(label) {
  const principal = 'session:' + report.seedIntent.identity + ':' + report.seedIntent.oldSessionHash;
  const rows = Object.values(readLocalState('pending-mutations')?.entries || {}).filter(row => row.principal === principal && row.operation_id === report.seed.operationId);
  assert.equal(rows.length, 1, 'The original pending fixture must remain present: ' + label);
  assert.equal(rows[0].state, 'pending'); assert.equal(rows[0].result, null);
  assert.equal(Object.hasOwn(rows[0], 'scope'), false, 'The legacy pending fixture must retain its absent scope: ' + label);
  assert.equal(sha256(Buffer.from(JSON.stringify(rows[0]))), report.seed.pendingFingerprint, 'The complete original pending row must remain byte-for-byte unchanged: ' + label);
  const registered = readLocalState('writer-requests/' + report.seed.requestId);
  assert.equal(sha256(Buffer.from(JSON.stringify(registered))), report.seed.registrationFingerprint, 'The original immutable request registration must remain unchanged: ' + label);
  if (heldConflictingWriter) {
    const writer = readLocalState('writer'), holder = writer?.owners?.[report.seed.requestId];
    assert.equal(writer?.state, 'held'); assert.ok(holder, 'The original held writer must remain present: ' + label);
    assert.equal(holder.identity, report.seedIntent.identity); assert.equal(holder.principal, principal);
    assert.equal(holder.operationId, report.seed.operationId); assert.equal(holder.requestId, report.seed.requestId);
    assert.equal(holder.scope.version, 1, 'The original holder must retain its raw historical scope');
    assert.deepEqual(holder.scope, report.seed.scope);
    assert.equal(sha256(Buffer.from(JSON.stringify(holder))), report.seed.heldFingerprint, 'The exact original scoped writer owner must remain unchanged: ' + label);
  }
  report.pendingPreservation ??= []; report.pendingPreservation.push(label); save();
}
const count = async () => Number((await local.request(local.REPOSITORY + '/OData.svc/Root/Content?' + new URLSearchParams({ query: '+InTree:' + ROOT + ' .AUTOFILTERS:OFF .LIFESPAN:OFF', $top: '1', $inlinecount: 'allpages', $select: 'Id', metadata: 'no' }), { account: accounts.admin })).value.d.__count);
async function create(parent, type, suffix, fields) {
  const result = await local.api(parent, { method: 'POST', account: accounts.admin, body: { __ContentType: type, Name: prefix + '-' + suffix, ...fields }, query: { metadata: 'no' } });
  assert.equal(result.Path, parent + '/' + prefix + '-' + suffix); fixtures.push(result); return result;
}
async function api(route, method = 'GET', body) {
  const moduleUrl = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name).find(url => new URL(url).pathname === '/services/nativeApi.ts'));
  assert.ok(moduleUrl);
  return page.evaluate(async ({ moduleUrl, route, method, body }) => (await import(moduleUrl)).nativeRequest(route, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { moduleUrl, route, method, body });
}
async function recoveryApi(route, body, key) {
  return page.evaluate(async ({ route, body, key }) => {
    const native = await import('/services/nativeApi.ts');
    try { const response = await native.nativeResponse(route, { method: body ? 'POST' : 'GET', cache: 'no-store',
      ...(body ? { body: JSON.stringify(body), headers: { 'Idempotency-Key': key } } : {}) });
      return { status: response.status, value: await response.json() };
    } catch (error) { return { status: error.status, code: error.code }; }
  }, { route, body, key });
}
async function signIn(account, observeRequest) {
  const context = await browser.newContext({ ignoreHTTPSErrors: false, viewport: { width: 1440, height: 1100 } });
  if (transientJobReads) {
    const attempts = new Map();
    await context.route(FRONTEND + '/api/v1/jobs/*', async route => {
      const request = route.request(), id = new URL(request.url()).pathname.split('/').at(-1);
      if (request.method() !== 'GET') return route.continue();
      assert.equal(request.headers().accept, 'application/vnd.timeline.job-result.v1+json');
      const attempt = (attempts.get(id) || 0) + 1; attempts.set(id, attempt);
      if (attempt > 2) return route.continue();
      report.injectedJobReads.push({ jobId: id, attempt, status: 502 }); save();
      return route.fulfill({ status: 502, contentType: 'text/html', headers: { server: 'cloudflare' }, body: '<html><head><title>502 Bad Gateway</title></head><body>Bad Gateway</body></html>' });
    });
  }
  page = await context.newPage(); if (observeRequest) page.on('request', observeRequest);
  page.on('response', async response => {
    if (new URL(response.url()).origin !== FRONTEND || !/\/api\/v1\/jobs\/[0-9a-f-]{36}$/.test(new URL(response.url()).pathname) || !response.headers()['content-type']?.startsWith('application/vnd.timeline.job-result.v1+json')) return;
    const value = await response.json().catch(() => null);
    let errorCode;
    if (value?.status >= 400) { try { errorCode = JSON.parse(Buffer.from(value.bodyBase64, 'base64').toString('utf8')).error?.code; } catch { /* The protocol assertions below reject an invalid outcome. */ } }
    if (value) report.jobOutcomes.push({ protocol: value.protocol, jobId: value.jobId, status: value.status, transportStatus: response.status(), ...(errorCode ? { errorCode } : {}) });
  });
  await page.goto(FRONTEND + '/timelines'); await page.getByRole('button', { name: /Login with SNAuth/ }).click();
  await page.waitForURL(url => url.origin === local.AUTHORITY);
  await page.locator('#LoginName').first().fill(account.loginUsername || account.username);
  await page.locator('input[type="password"]').fill(account.password); await page.getByRole('button', { name: /^Login$|^Log in$|^Sign in$/i }).click();
  await page.waitForURL(url => url.origin === FRONTEND); await page.getByRole('button', { name: /Logout/ }).waitFor();
  return context;
}
async function openEditor(timeline) {
  await page.goto(FRONTEND + '/timelines/' + encodeURIComponent(timeline.Name));
  await page.getByRole('button', { name: 'Edit mode', exact: true }).click();
  await page.getByTitle('Edit Timeline', { exact: true }).click();
  await page.getByRole('button', { name: 'Edit images', exact: true }).click();
  const panel = page.locator('section.image-editor');
  await panel.getByRole('button', { name: 'Generate preview', exact: true }).waitFor(); return panel;
}
async function preview(panel) {
  await panel.locator('.image-editor-candidates input').first().check();
  await panel.getByRole('button', { name: 'Generate preview', exact: true }).click();
  await panel.locator('[data-poster-fan][aria-label="Generated image preview"]').waitFor();
}
async function publish(panel) {
  const publicationPage = panel.page();
  const [draftRequest] = await Promise.all([
    publicationPage.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).origin === FRONTEND && new URL(request.url()).pathname === '/api/v1/images/drafts', { timeout: 180000 }),
    panel.getByRole('button', { name: 'Publish', exact: true }).click(),
  ]);
  // Read only the binding of this run's own fixture request, never credentials
  // or arbitrary request bodies. A replacement must show this new generation.
  const { ownerId, generationId } = draftRequest.postDataJSON();
  const fixture = fixtures.find(item => item.Id === ownerId && item.Type === 'Timeline');
  assert.ok(fixture && fixture.Name.startsWith(prefix) && fixture.Path === ROOT + '/Timelines/' + fixture.Name, 'Publication must target only this run\'s own timeline');
  assert.match(generationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const imagePath = '/api/v1/images/' + ownerId + '/' + generationId + '/';
  const imageResponse = await publicationPage.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).origin === FRONTEND && new URL(response.url()).pathname.startsWith(imagePath), { timeout: 180000 });
  assert.equal(imageResponse.ok(), true, 'The newly published generation must load successfully');
  assert.equal(await imageResponse.finished(), null);
  // LazyImage renders authorized fetches through blob URLs, so its img.src
  // cannot contain the native route. Couple that exact-generation network
  // proof with the loaded published preview, then its persistent badge. The
  // transient success text may disappear when permissions rekey the editor.
  await panel.locator('.image-editor-preview [data-image-state="loaded"] img[src^="blob:"]').waitFor({ state: 'attached', timeout: 180000 });
  await panel.locator('.image-editor-state').filter({ hasText: /^Published$/ }).waitFor();
}
async function nativeTree(timeline) {
  const response = await local.request(local.REPOSITORY + '/OData.svc/Root/Content?' + new URLSearchParams({ query: '+InTree:' + JSON.stringify(timeline.Path) + ' .AUTOFILTERS:OFF .LIFESPAN:OFF', $select: 'Id,ParentId,Name,Path,Type,Description,ModificationDate,Version', $orderby: 'Id', $top: '201', metadata: 'no' }), { account: accounts.admin });
  assert.equal(response.status, 200); const value = response.value.d;
  assert.ok(Array.isArray(value.results)); assert.ok(value.results.length < 201);
  return value.results;
}
async function run() {
  local.assertLocal(local.REPOSITORY);
  const inspect = JSON.parse(docker(['inspect', '--format', '{"project":"{{index .Config.Labels "com.docker.compose.project"}}","service":"{{index .Config.Labels "com.docker.compose.service"}}","image":"{{.Config.Image}}","running":{{.State.Running}}}', CONTAINER]));
  assert.deepEqual(inspect, { project: 'timeline-stock-app', service: 'app', image: 'timeline-theories-app:stock', running: true });
  const { appBinding } = await import('../client/api/store.mjs');
  storeDirectory = path.join(local.ROOT, 'netlify-app-blobs', 'entries', 'timeline-theories-m0-local', process.platform === 'win32' ? 'site\uF03Atimeline-app-state-v1' : 'site:timeline-app-state-v1', 'v1', appBinding({ repositoryUrl: local.REPOSITORY, authority: local.AUTHORITY, projectRoot: ROOT }));
  assert.ok(fs.statSync(storeDirectory).isDirectory()); assert.ok(localStateIsIdle(), 'Preserve a pre-existing held or uncertain application write.');
  report.initialCount = await count(); save();
  try {
    const oldTimeline = await create(ROOT + '/Timelines', 'Timeline', 'old', { DisplayName: 'Unfinished cover ' + uuid, IsVisible: true, SortOrder: 'chronological' });
    const newTimeline = await create(ROOT + '/Timelines', 'Timeline', 'new', { DisplayName: 'Fresh cover ' + uuid, IsVisible: true, SortOrder: 'chronological' });
    const media = await create(ROOT + '/MediaLibrary', 'MediaItem', 'poster', { DisplayName: 'Recovery test poster', Title: 'Recovery test poster', MediaType: 'movie' });
    const original = png(700, 1000, 7);
    await local.upload(ROOT + '/MediaLibrary', { name: media.Name + '.png', contentType: 'MediaItem', contentId: media.Id, field: 'CoverImageBin', bytes: original, mime: 'image/png', account: accounts.admin });
    for (const item of [oldTimeline, newTimeline, media]) await permissions(item.Id, [{ identity: '/Root/IMS/BuiltIn/Portal/Visitor', ...READ_PERMISSIONS }, { identity: accounts.editor.path, ...WRITE_PERMISSIONS }]);
    for (const item of [oldTimeline, newTimeline]) await create(item.Path, 'TimelineEntry', item.Id + '-entry', { DisplayName: 'Poster', Position: 1, MediaItem: [media.Id] });
    const ownerProjection = { $select: 'Id,Name,DisplayName,Description,AllowedChildTypes,ModificationDate,Version', $expand: 'AllowedChildTypes', metadata: 'no' };
    const parents = new Map(); report.parents = [];
    for (const timeline of [oldTimeline, newTimeline]) {
      const owner = await local.api(timeline.Id, { account: accounts.admin, query: ownerProjection });
      const effective = await local.api(timeline.Id, { operation: 'EffectiveAllowedChildTypes', account: accounts.admin, query: { $select: 'Name', metadata: 'no' } });
      const effectiveTypes = typeNames(effective);
      // SenseNet includes its special SystemFolder in the effective list even
      // though ordinary child content is restricted to TimelineEntry.
      assert.deepEqual(effectiveTypes.filter(type => type !== 'SystemFolder'), ['TimelineEntry']);
      parents.set(timeline.Id, { owner, effectiveTypes });
      report.parents.push({ id: timeline.Id, allowedTypes: typeNames(owner.AllowedChildTypes), effectiveTypes });
    }
    report.originalSha256 = sha256(original); save();
    const originalOldTree = await nativeTree(oldTimeline);
    let unchangedOldTree = originalOldTree;
    async function assertPublished(timeline, expectedSets = 1) {
      const presentation = await api('/content/' + timeline.Id + '/image-presentation/editor');
      assert.equal(presentation.state, 'active'); assert.equal(presentation.variants.length, 3);
      const afterOwner = await local.api(timeline.Id, { account: accounts.admin, query: ownerProjection });
      assert.deepEqual(afterOwner, parents.get(timeline.Id).owner, 'Publishing must preserve parent fields, allowed types and version');
      const effective = await local.api(timeline.Id, { operation: 'EffectiveAllowedChildTypes', account: accounts.admin, query: { $select: 'Name', metadata: 'no' } });
      assert.deepEqual(typeNames(effective), parents.get(timeline.Id).effectiveTypes);
      const storage = await local.api(timeline.Path + '/(images)', { account: accounts.admin, query: { $select: 'Id,ParentId,Name,Path,Type,IsSystemContent,Description', metadata: 'no' } });
      assert.equal(storage.Type, 'SystemFolder'); assert.equal(storage.IsSystemContent, true);
      const selection = JSON.parse(storage.Description), tree = await nativeTree(timeline);
      assert.equal(selection.activeSetId, presentation.setId); assert.equal(selection.generationId, presentation.generationId);
      assert.equal(tree.filter(row => row.ParentId === timeline.Id && row.Type === 'SystemFolder').length, 1);
      const sets = tree.filter(row => row.ParentId === storage.Id);
      assert.equal(sets.length, expectedSets);
      for (const set of sets) {
        assert.equal(set.Type, 'Folder'); assert.equal(JSON.parse(set.Description).sealed, true);
        assert.equal(tree.filter(row => row.ParentId === set.Id && row.Type === 'File').length, 3);
      }
      assert.equal(tree.filter(row => row.Type === 'File').length, 3 * expectedSets);
      return presentation;
    }
    async function assertLateRootCreateIsCreateOnly(intent, presentation) {
      // This exact root-create intent was saved while storage was absent. Its
      // dispatch is deliberately ordered after the other account's activation;
      // the delay is controlled test sequencing, never a timeout/stop inference.
      assert.equal(intent.ownerId, oldTimeline.Id);
      assert.equal(intent.ownerPath, oldTimeline.Path);
      assert.equal(intent.ownerPath, ROOT + '/Timelines/' + prefix + '-old');
      assert.equal(intent.body.__ContentType, 'SystemFolder'); assert.equal(intent.body.Name, '(images)');
      const beforeTree = await nativeTree(oldTimeline);
      const beforeRoot = await local.api(intent.ownerPath + '/(images)', { account: accounts.admin, query: { $select: 'Id,ParentId,Name,Path,Type,IsSystemContent,Description,ModificationDate,Version', metadata: 'no' } });
      const selected = JSON.parse(beforeRoot.Description);
      assert.equal(selected.activeSetId, presentation.setId); assert.equal(selected.generationId, presentation.generationId);
      assert.equal(JSON.parse(intent.body.Description).activeSetId, null);
      report.lateRootCreate = { intentSavedBeforeActivation: true, activationVerifiedBeforeDispatch: true, attempts: 1, method: 'POST', ownerId: oldTimeline.Id }; save();
      // Exactly one native POST. A transport timeout is a test failure and
      // preserves this run's uncertain fixture; it is never retried or erased.
      const response = await local.request(local.endpoint(oldTimeline.Id) + '?' + new URLSearchParams({ $select: 'Id', metadata: 'no' }), { method: 'POST', body: intent.body, account: accounts.editor });
      const exception = response.value?.error?.exceptiontype ?? response.value?.error?.exceptionType;
      const { repositoryRejection } = await import('../client/api/repository-diagnostics.mjs');
      const diagnostic = repositoryRejection(response.status, 'POST', exception).repository;
      // Save only the bounded status/method/known exception classification
      // before asserting, so a different native rejection retains evidence.
      report.lateRootCreate = { ...report.lateRootCreate, status: response.status, exception: diagnostic.error, repository: diagnostic }; save();
      assert.ok(response.status >= 400 && response.status <= 599, 'Duplicate fixed-name create must be definitely rejected');
      assert.ok(['ContentNameAlreadyExistsException', 'NodeAlreadyExistsException'].includes(diagnostic.error), 'Require an exact known native duplicate-name exception, not an arbitrary failure');
      const afterRoot = await local.api(intent.ownerPath + '/(images)', { account: accounts.admin, query: { $select: 'Id,ParentId,Name,Path,Type,IsSystemContent,Description,ModificationDate,Version', metadata: 'no' } });
      assert.deepEqual(afterRoot, beforeRoot, 'Late create must preserve the active root, pointer, generation and revision');
      const afterTree = await nativeTree(oldTimeline);
      assert.deepEqual(afterTree, beforeTree, 'Late create must create no duplicate, renamed folder or replacement generation');
      assert.equal(afterTree.filter(row => row.ParentId === oldTimeline.Id && row.Type === 'SystemFolder').length, 1);
      assert.equal(afterTree.filter(row => row.Path === intent.ownerPath + '/(images)').length, 1);
      assert.deepEqual(await api('/content/' + oldTimeline.Id + '/image-presentation/editor'), presentation);
      assertOriginalPending('Delayed native legacy root create preserves the foreign active selection and original pending row/holder');
      report.lateRootCreate = { ...report.lateRootCreate, rootId: beforeRoot.Id, activeSetId: selected.activeSetId, generationId: selected.generationId, nativeTreeUnchanged: true }; save();
      report.checks.push('One deliberately delayed native fixed-name SystemFolder POST is create-only: definite duplicate-name rejection, one root, unchanged active pointer/generation and no renamed duplicate');
    }
    async function expectConflict(panel, label) {
      await preview(panel); await panel.getByRole('button', { name: 'Publish', exact: true }).click();
      await panel.getByRole('alert').filter({ hasText: /unfinished publication or a conflicting content change needs recovery[\s\S]*blocked before writing[\s\S]*resolving your saved attempt or the current content change/i }).waitFor({ timeout: 120000 });
      assert.equal(await panel.getByRole('button', { name: 'Retry publication', exact: true }).count(), 0);
      assert.equal(await panel.locator('.image-editor-candidates input').first().isEnabled(), true);
      assert.deepEqual(await nativeTree(oldTimeline), unchangedOldTree, 'A conflicting publication must dispatch no native owner, folder or file mutation');
      assertOriginalPending(label); report.checks.push(label);
    }
    browser = await playwright.chromium.launch({ headless: true, executablePath });
    const wire = []; let hasPermissionRequests = 0, sessionHash;
    const observeRequest = request => { const url = new URL(request.url()); if (/\/HasPermission$/i.test(url.pathname)) hasPermissionRequests++; if (url.origin === FRONTEND && url.pathname.startsWith('/api/')) {
      wire.push({ method: request.method(), path: url.pathname }); const auth = request.headers().authorization;
      if (auth?.startsWith('Bearer ')) sessionHash = crypto.createHash('sha256').update(auth.slice(7)).digest('hex');
    } };
    let context = await signIn(accounts.editor, observeRequest);
    const metadataPattern = '**/api/v1/images/preview-sources', sourcePattern = '**/api/v1/content/' + media.Id + '/cover';
    const faults = { metadata: 0, original: 0 };
    const gatewayFailure = route => route.fulfill({ status: 520, contentType: 'application/json', body: JSON.stringify({ type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-520/', status: 520, error_code: 520, cloudflare_error: true }) });
    if (transientReads) {
      await page.route(metadataPattern, route => faults.metadata++ === 0 ? gatewayFailure(route) : route.continue());
      await page.route(sourcePattern, route => faults.original++ === 0 ? gatewayFailure(route) : route.continue());
    }
    let panel = await openEditor(newTimeline);
    assert.equal(wire.filter(item => item.path === '/api/v1/images/recovery/pending').length, 0, 'Editor mount must not request recovery discovery.');
    const owner = await api('/content/' + oldTimeline.Id);
    const identity = await local.api(accounts.editor.path, { account: accounts.admin, query: { $select: 'Id', metadata: 'no' } });
    // Find the already running local launcher's emulator configuration INSIDE
    // its container. Neither its token nor any user credential leaves stdout.
    // Use the real Store/Coordinator CAS API, never edit live journal files.
    const seedCode = `import fs from 'node:fs';import {createHash} from 'node:crypto';import {Store,hash} from './client/api/store.mjs';import {Coordinator} from './client/api/coordinator.mjs';import {loadConfig} from './client/api/config.mjs';import {imageOperationId} from './client/api/image-assets.mjs';import {mutationScope,currentMutationScope,validateScope} from './client/api/mutation-scopes.mjs';
const input=JSON.parse(fs.readFileSync(0,'utf8'));let found;for(const pid of fs.readdirSync('/proc').filter(p=>/^\\d+$/.test(p))){try{const pairs=fs.readFileSync('/proc/'+pid+'/environ','utf8').split('\\0'),env=Object.fromEntries(pairs.filter(p=>p.includes('=')).map(p=>[p.slice(0,p.indexOf('=')),p.slice(p.indexOf('=')+1)]));if(env.TIMELINE_LOCAL_BLOB_ENDPOINT&&env.TIMELINE_LOCAL_PROFILE==='true'){found=env;break;}}catch{}}
if(!found)throw Error('Existing local emulator unavailable');Object.assign(process.env,found);const config=loadConfig();if(!config.local||config.repositoryUrl!=='https://localhost:41016'||config.authority!=='https://localhost:41017'||config.blobOptions.siteID!=='timeline-theories-m0-local')throw Error('Local fixture binding rejected');
if(!input.owner.Name.startsWith('q-pending-image-')||input.owner.Path!=='/Root/Content/timelines/Timelines/'+input.owner.Name)throw Error('Fixture owner rejected');
const store=new Store(config),coordinator=new Coordinator(config);if((await store.pendingMutations()).length||(await coordinator.inspect()).state==='held')throw Error('Pre-existing pending writer must be preserved');
const principal='session:'+input.identity+':'+input.oldSessionHash,operationId=imageOperationId(principal,input.generationId+':draft','image-draft');
if(!/^[a-f0-9]{64}$/.test(input.sourceSha256))throw Error('Exact original image hash is required');
const payload={operationId,action:'image-draft',targetId:input.owner.Id,generationId:input.generationId,expectedRevision:input.owner.revision,manifest:{schemaVersion:1,kind:'timeline-composite',projectPath:config.projectRoot,ownerId:input.owner.Id,generationId:input.generationId,sourceIds:[input.sourceId],recipe:{template:'poster-strip-v1',sourceIds:[input.sourceId],seed:1},sourceStamps:[{id:input.sourceId,stamp:input.sourceSha256}],variants:[]}};payload.requestHash=hash(payload);
const before={owner:input.owner},scope=mutationScope(payload,before,{legacy:true});
if(!scope.resources.length||scope.resources.some(resource=>resource.key==='project'))throw Error('The legacy fixture must have a bounded owner/source scope');
const effectiveScope=currentMutationScope(payload,before,{legacy:true});if(effectiveScope.version!==2||!effectiveScope.resources.length||effectiveScope.resources.some(resource=>resource.key==='project'))throw Error('The legacy fixture requires a complete bound manifest for current scope derivation');
const options={requestId:input.requestId,identity:input.identity,principal,operationId,scope};
const prepare=async()=>{if((await store.pendingMutations()).length)throw Error('Concurrent pending writer');await store.prepareMutation(principal,payload,before);
// Test-only legacy fixture: preserve payload/key/before-state and remove only
// the new optional scope metadata through the Store CAS API, never a blob edit.
await store.updatePending(state=>{const rows=Object.values(state.entries);if(rows.length!==1||rows[0].principal!==principal||rows[0].operation_id!==operationId)throw Error('Only this exact synthetic fixture may emulate the legacy schema');delete rows[0].scope;return state;});};
if(input.heldConflictingWriter){await coordinator.acquire(options);await prepare();}else await coordinator.run(prepare,options);
const readOnlyScope=validateScope({version:1,resources:[]});if(readOnlyScope.resources.length)throw Error('The read-only no-op scope must stay empty');
await coordinator.run(async()=>{},{requestId:input.laterRequestId,identity:input.identity,principal:'session:'+input.identity+':'+hash('later-local-fixture'),scope:readOnlyScope});
const pending=(await store.pendingMutations()).find(row=>row.principal===principal&&row.operation_id===operationId);if(!pending)throw Error('Seeded pending row unavailable');
const registered=(await store.read('writer-requests/'+input.requestId))?.data;if(!registered||registered.principal!==principal||registered.operationId!==operationId||registered.identity!==input.identity)throw Error('Exact immutable fixture request registration unavailable');
let heldFingerprint;if(input.heldConflictingWriter){const state=await coordinator.inspect({operationId}),raw=(await coordinator.record())?.data?.owners?.[input.requestId];if(state.state!=='held'||state.owner?.requestId!==input.requestId||!raw||raw.principal!==principal||raw.identity!==input.identity||raw.operationId!==operationId||hash(raw.scope)!==hash(scope))throw Error('The empty-scope no-op must preserve the exact original held owner and scope');heldFingerprint=createHash('sha256').update(JSON.stringify(raw)).digest('hex');}
console.log(JSON.stringify({operationId,requestId:input.requestId,repositoryWrites:0,scope,effectiveScope,pendingFingerprint:createHash('sha256').update(JSON.stringify(pending)).digest('hex'),registrationFingerprint:createHash('sha256').update(JSON.stringify(registered)).digest('hex'),...(heldFingerprint?{heldFingerprint}:{})}));`;
    assert.match(sessionHash, /^[a-f0-9]{64}$/);
    const oldSessionHash = sessionHash;
    const seedInput = { owner, identity: identity.Id, sourceId: media.Id, sourceSha256: report.originalSha256, generationId: crypto.randomUUID(), requestId: crypto.randomUUID(), laterRequestId: crypto.randomUUID(), oldSessionHash, heldConflictingWriter };
    // Persist the exact intent BEFORE dispatch. A lost seed acknowledgement
    // must preserve the fixture rather than delete a potentially pending owner.
    report.seedIntent = seedInput; seeded = true; save();
    report.seed = JSON.parse(docker(['exec', '-i', CONTAINER, 'node', '--input-type=module', '-e', seedCode], JSON.stringify(seedInput)));
    // execFileSync returned only after this exact seed invocation exited. A
    // retained scoped owner does not imply a running process or elapsed-time proof.
    report.seedInvocationExited = true; save();
    assertOriginalPending('Seeded original stopped legacy intent retains its exact original principal and key');
    await preview(panel);
    if (transientReads) {
      await panel.locator('.image-editor-candidates [data-image-state="loaded"]').waitFor();
      const beforeRepeat = wire.filter(item => item.path === '/api/v1/content/' + media.Id + '/cover').length;
      await preview(panel);
      assert.equal(wire.filter(item => item.path === '/api/v1/content/' + media.Id + '/cover').length, beforeRepeat, 'Successful originals are reused after fresh metadata.');
      assert.ok(faults.metadata >= 3 && faults.original >= 2, 'Both failed reads must have been retried.');
      report.checks.push('Transient 520 metadata/original failures recover once; repeated preview reuses verified original bytes');
      await panel.screenshot({ path: path.join(directory, 'transient-read-recovered.png') });
      let entered, resume;
      const started = new Promise(resolve => { entered = resolve; });
      const stalled = route => new Promise(resolve => { resume = async () => { await route.abort().catch(() => {}); resolve(); }; entered(); });
      await page.route(metadataPattern, stalled);
      await panel.getByRole('button', { name: 'Generate preview', exact: true }).click(); await started;
      await panel.getByRole('button', { name: 'Cancel preview', exact: true }).click();
      assert.equal(await panel.getByRole('button', { name: 'Generate preview', exact: true }).isEnabled(), true);
      await resume(); await page.unroute(metadataPattern, stalled);
      report.checks.push('A stalled preview can be cancelled without locking selection or publishing');
      await preview(panel);
    }
    await publish(panel);
    await assertPublished(newTimeline);
    assertOriginalPending('Independent real three-variant publication leaves the original stopped pending row unchanged');
    assert.deepEqual(await nativeTree(oldTimeline), originalOldTree);
    report.checks.push('A stopped pending draft does not block real three-variant publication on another timeline using the same original sources');
    await panel.screenshot({ path: path.join(directory, 'independent-published.png') });
    if (accountBoundRecovery) {
      let lateRootIntent;
      if (foreignDraftIsolation) {
        assert.deepEqual(await nativeTree(oldTimeline), originalOldTree);
        lateRootIntent = { ownerId: oldTimeline.Id, ownerPath: oldTimeline.Path, body: { __ContentType: 'SystemFolder', Name: '(images)', AllowedChildTypes: ['Folder', 'File'],
          Description: JSON.stringify({ protocol: 'timeline-image-assets-v1', projectPath: ROOT, ownerId: oldTimeline.Id, activeSetId: null, generationId: null, selectionRevision: crypto.randomUUID() }) } };
        report.delayedLegacyRootCreateIntent = lateRootIntent; save();
      }
      await context.close(); context = await signIn(accounts.admin, observeRequest);
      panel = await openEditor(oldTimeline);
      const foreign = await recoveryApi('/images/recovery/pending');
      assert.equal(foreign.status, 200); assert.equal(foreign.value.pendingState, 'clear');
      assert.equal(foreign.value.account.name, accounts.admin.username); assert.deepEqual(foreign.value.data, []);
      assert.notEqual(foreign.value.account.id, identity.Id, 'Use an actually different backend identity');
      for (const reference of [report.seed.operationId, report.seed.requestId, seedInput.generationId, oldSessionHash]) assert.equal(JSON.stringify(foreign.value).includes(reference), false, 'Foreign discovery must expose no original operation, key, request or principal reference');
      assert.equal((await recoveryApi('/images/recovery', { operationId: report.seed.operationId }, seedInput.generationId + ':draft')).status, 404);
      assertOriginalPending('Foreign Admin discovery and guessed exact-key recovery do not alter the original pending intent');
      const foreignPanel = panel.locator('details.image-editor-recovery'); await foreignPanel.locator('summary').click();
      await foreignPanel.getByRole('button', { name: 'Check my unfinished publications', exact: true }).click();
      await foreignPanel.getByText('No unfinished publications were found for your account.', { exact: true }).waitFor();
      if (foreignDraftIsolation) {
        const beforePublish = wire.length;
        await preview(panel); await publish(panel);
        const foreignPresentation = await assertPublished(oldTimeline);
        assert.notEqual(foreignPresentation.generationId, seedInput.generationId, 'Foreign publication must own a distinct generation');
        const publicationWire = wire.slice(beforePublish).filter(item => item.method === 'POST');
        assert.equal(publicationWire.filter(item => item.path === '/api/v1/images/drafts').length, 1);
        assert.equal(publicationWire.filter(item => /^\/api\/v1\/images\/drafts\/\d+\/variants\/w\d+$/.test(item.path)).length, 3);
        assert.equal(publicationWire.filter(item => /^\/api\/v1\/images\/drafts\/\d+\/seal$/.test(item.path)).length, 1);
        assert.equal(publicationWire.filter(item => /^\/api\/v1\/plans\/[^/]+\/apply$/.test(item.path)).length, 1);
        report.foreignPublication = { accountId: foreign.value.account.id, ownerId: oldTimeline.Id, generationId: foreignPresentation.generationId, setId: foreignPresentation.setId,
          draftRequests: 1, variantRequests: 3, sealRequests: 1, activationRequests: 1 };
        assertOriginalPending('Foreign real Admin creates, uploads, seals and activates three variants on the SAME owner without adopting or changing the original intent/held writer');
        unchangedOldTree = await nativeTree(oldTimeline);
        await assertLateRootCreateIsCreateOnly(lateRootIntent, foreignPresentation);
        report.checks.push('Different real Admin with current owner Save publishes its own new UUID generation on the SAME timeline while the original legacy pending row and raw held scope/nonce remain unchanged');
      }
      await panel.screenshot({ path: path.join(directory, 'foreign-account.png') });
      report.checks.push('Different real SNAuth account with owner Save sees no foreign draft or references; exact guessed recovery is 404');
      await context.close(); context = await signIn(accounts.editor, observeRequest); panel = await openEditor(newTimeline);
      assert.notEqual(sessionHash, oldSessionHash, 'Recovery must use a genuinely renewed backend credential');
      report.renewedCredentialVerified = true;
      await permissions(oldTimeline.Id, [{ identity: accounts.editor.path, Save: 'deny' }]);
      const denied = await recoveryApi('/images/recovery/pending');
      assert.equal(denied.value.pendingState, 'unavailable'); assert.deepEqual(denied.value.data, []);
      assert.equal(denied.value.account.id, identity.Id);
      assert.equal((await recoveryApi('/images/recovery', { operationId: report.seed.operationId }, seedInput.generationId + ':draft')).status, 403);
      assertOriginalPending('Renewed original account without current Save cannot discover or recover the original pending intent');
      await permissions(oldTimeline.Id, [{ identity: accounts.editor.path, ...WRITE_PERMISSIONS }]);
      report.checks.push('Original account in a separate renewed SNAuth session cannot discover/recover after Save revocation; restored own fixture ACL enables discovery');
    }
    panel = await openEditor(oldTimeline);
    await expectConflict(panel, 'Original account cannot publish conflicting changes to its pending timeline before exact original-operation recovery');
    const recovery = panel.locator('details.image-editor-recovery'); await recovery.locator('summary').click();
    await recovery.getByRole('button', { name: 'Check my unfinished publications', exact: true }).click();
    await recovery.getByRole('combobox').waitFor({ timeout: 120000 });
    assert.equal(await recovery.getByRole('combobox').inputValue(), report.seed.operationId);
    assert.ok((await recovery.getByRole('combobox').textContent()).includes(oldTimeline.DisplayName));
    const requestField = recovery.getByRole('textbox', { name: 'Original server request' });
    await requestField.fill(report.seed.requestId);
    assert.equal(await recovery.getByRole('button', { name: 'Close original failed attempt', exact: true }).isEnabled(), false);
    await recovery.getByRole('button', { name: 'Check original saved outcome', exact: true }).click();
    await recovery.getByRole('status').filter({ hasText: 'still unconfirmed' }).waitFor({ timeout: 120000 });
    assertOriginalPending('Read-only saved-outcome check leaves the original pending intent unchanged');
    const beforeClose = wire.length;
    const ownerBeforeClose = await api('/content/' + oldTimeline.Id), treeBeforeClose = await nativeTree(oldTimeline);
    assert.equal(report.seedInvocationExited, true, 'Attest the exact completed seed process, never a timeout');
    await recovery.getByRole('checkbox').check();
    const [closure] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).origin === FRONTEND && new URL(response.url()).pathname === '/api/v1/images/recovery' && response.request().method() === 'POST', { timeout: 120000 }),
      recovery.getByRole('button', { name: 'Close original failed attempt', exact: true }).click(),
    ]);
    await recovery.getByRole('status').filter({ hasText: 'failed attempt is closed' }).waitFor({ timeout: 120000 });
    assert.equal(closure.status(), 200); const closureResult = await closure.json();
    assert.equal(closureResult.operationId, report.seed.operationId); assert.equal(closureResult.repositoryWrites, 0); assert.equal(closureResult.pending, false);
    assert.equal(closureResult.abandoned, true); assert.equal(closureResult.failure.code, 'image_publication_abandoned');
    report.originalClosure = { operationId: closureResult.operationId, repositoryWrites: 0, pending: false, abandoned: true, stoppedSeedInvocationExited: true };
    assert.equal(await panel.getByRole('alert').count(), 0, 'Successful original recovery clears the old error.');
    assert.deepEqual(wire.slice(beforeClose).filter(item => item.method !== 'GET'), [{ method: 'POST', path: '/api/v1/images/recovery' }]);
    const afterOwner = await api('/content/' + oldTimeline.Id); assert.equal(afterOwner.revision, ownerBeforeClose.revision);
    assert.deepEqual(await nativeTree(oldTimeline), treeBeforeClose, 'Exact original stopped-operation closure must send zero native writes and preserve any foreign active generation');
    recovered = true;
    report.checks.push('Original owner discovers the exact old-session draft; explicit stopped registered request closure changes no owner content and sends no upload');
    await panel.screenshot({ path: path.join(directory, 'recovered.png') });
    await page.reload(); await page.getByRole('button', { name: 'Edit mode', exact: true }).click();
    await page.getByTitle('Edit Timeline', { exact: true }).click();
    await page.getByRole('button', { name: 'Edit images', exact: true }).click(); panel = page.locator('section.image-editor');
    await panel.getByRole('button', { name: 'Generate preview', exact: true }).waitFor();
    await preview(panel); await publish(panel);
    const ownPresentation = await assertPublished(oldTimeline, foreignDraftIsolation ? 2 : 1); await assertPublished(newTimeline);
    if (foreignDraftIsolation) {
      assert.notEqual(ownPresentation.generationId, report.foreignPublication.generationId); assert.notEqual(ownPresentation.setId, report.foreignPublication.setId);
      report.checks.push('The renewed original backend account stays blocked by its OWN pending draft after Save restoration until exact-key closure; later own publication succeeds while the foreign sealed generation remains preserved');
    }
    report.checks.push('Both real native SystemFolder publications preserve parent fields/version and effective ordinary TimelineEntry restrictions');
    const result = await local.request(local.REPOSITORY + '/binaryhandler.ashx?' + new URLSearchParams({ nodeid: String(media.Id), propertyname: 'CoverImageBin' }), { account: accounts.admin });
    assert.equal(sha256(result.bytes), sha256(original));
    assert.equal(hasPermissionRequests, 0); report.hasPermissionRequests = hasPermissionRequests;
    if (transientJobReads) {
      assert.ok(report.injectedJobReads.length >= 2);
      assert.ok(report.jobOutcomes.length > 0);
      assert.ok(report.jobOutcomes.every(value => value.protocol === 'timeline-job-outcome-v1' && value.transportStatus === 200 && value.status >= 200 && value.status <= 599));
      assert.ok(report.jobOutcomes.some(value => value.status === 201), 'The actual draft creation must complete.');
      assert.ok(report.jobOutcomes.some(value => value.status === 409 && ['pending_recovery_required', 'coordinator_busy'].includes(value.errorCode)), 'The intentionally overlapping original-account write must retain its terminal native409.');
      report.checks.push('Opaque gateway502 job reads retry the same GET; real publication completes through the checked saved-outcome transport');
    }
    report.checks.push('Fresh real publication succeeds on the previously conflicting timeline after recovery; both three-variant native sets exist and original bytes remain unchanged');
    await panel.screenshot({ path: path.join(directory, 'published.png') });
    report.passed = true;
  } catch (error) { report.error = error.message; await page?.screenshot({ path: path.join(directory, 'failure.png'), fullPage: true }).catch(() => {}); throw error; }
  finally {
    await browser?.close();
    report.fixtures = fixtures.map(item => ({ id: item.Id, path: item.Path }));
    if ((!seeded || recovered) && localStateIsIdle()) {
      // Only delete this run's UUID fixtures in the dedicated local repository.
      for (const item of fixtures.filter(item => ['Timeline', 'MediaItem'].includes(item.Type)).sort((a, b) => Number(b.Type === 'Timeline') - Number(a.Type === 'Timeline'))) {
        const current = await local.api(item.Id, { account: accounts.admin, query: { $select: 'Id,Name,Path,Type', metadata: 'no' } });
        assert.equal(current.Path, item.Path); assert.ok(current.Name.startsWith(prefix));
        await local.api(item.Id, { account: accounts.admin, method: 'DELETE', query: { permanent: 'true' } });
      }
      report.finalCount = await count(); assert.equal(report.finalCount, report.initialCount); report.cleanupPassed = true;
    } else report.preservedForRecovery = true;
    save(); console.log(JSON.stringify({ passed: report.passed, checks: report.checks.length, cleanupPassed: report.cleanupPassed, report: path.join(directory, 'report.json') }));
  }
}
run().catch(error => { console.error(error.message || `${error.name || 'Error'} (${error.code || 'no code'}) at ${String(error.stack || '').split('\n')[1] || 'startup'}`); process.exitCode = 1; });
