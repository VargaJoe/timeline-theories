import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { ImageAssets, decodeImageVariant, validateImageManifest, validateImageVariant, validateImageBytes } from '../client/api/image-assets.mjs';
import { StockRepository } from '../client/api/stock-repository.mjs';
import raster from '../scripts/helpers/image-variant-fixture.cjs';
import { storedCoverMime } from '../client/api/covers.mjs';
import { imageProtocolFixture } from './helpers/image-assets-protocol-fixture.mjs';
import { repositoryRejection } from '../client/api/repository-diagnostics.mjs';

const manifest = () => ({ schemaVersion: 1, kind: 'timeline-composite', projectPath: '/Root/Content/Images', ownerId: 20, generationId: randomUUID(), sourceIds: [10, 11], sourceStamps: [{ id: 10, stamp: 'a'.repeat(64) }, { id: 11, stamp: 'b'.repeat(64) }], recipe: { template: 'poster-strip-v1', sourceIds: [10, 11], seed: 42 }, variants: [] });
const imageOwner = () => ({ Id: 20, ParentId: 2, Type: 'Timeline', Name: 'owner', Path: '/Root/Content/Images/Timelines/owner', ModificationDate: '2026-11-06T00:00:00Z', Version: 'V1.0' });
const imageRoot = (owner, { legacy = false, id = 30 } = {}) => ({ Id: id, ParentId: owner.Id, Type: legacy ? 'Folder' : 'SystemFolder', IsSystemContent: !legacy, Name: legacy ? '_images' : '(images)', Path: owner.Path + (legacy ? '/_images' : '/(images)'), Description: JSON.stringify({ protocol: 'timeline-image-assets-v1', projectPath: '/Root/Content/Images', ownerId: owner.Id, activeSetId: null, generationId: null, selectionRevision: randomUUID() }) });

// Exercise the stock endpoint/projection/collection code against the protocol
// fixture, without claiming this controlled response model proves SenseNet.
function imageRepositoryFixture(owner, rows = []) {
  const contents = new Map([owner, ...rows].map(row => [row.Id, row])), requests = [], host = { deniedIds: new Set(), allowSave: true };
  const fixture = imageProtocolFixture('/Root/Content/Images', contents, (res, status, value) => { res.response = { status, value: structuredClone(value) }; }, host);
  fixture.state.enabled = true;
  const repo = new StockRepository({ projectRoot: '/Root/Content/Images', repositoryUrl: 'https://fixture.invalid' }, { mode: 'Bearer', value: 'fixture' });
  repo.request = async (target, options = {}) => {
    const url = new URL(target), method = options.method || 'GET', body = options.body;
    requests.push({ method, path: decodeURIComponent(url.pathname), query: Object.fromEntries(url.searchParams), ...(body ? { body: structuredClone(body) } : {}) });
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]); req.method = method; req.headers = { authorization: 'Bearer fixture' };
    const res = {};
    if (!await fixture.handle(req, res, url)) {
      const row = contents.get(Number(url.pathname.match(/content\((\d+)\)/)?.[1]));
      res.response = { status: row ? 200 : 404, value: structuredClone(row || null) };
    }
    const response = res.response;
    if (response.status >= 400) { const error = new Error('Fixture repository rejected the request.'); error.status = response.status; error.details = repositoryRejection(response.status, method, response.value?.error?.exceptiontype); throw error; }
    if (['POST', 'PATCH', 'DELETE'].includes(method)) options.onDispatch?.();
    return response;
  };
  return { repo, contents, requests, host, state: fixture.state };
}

test('new storage creates a SystemFolder without modifying a restricted owner or its child settings', async () => {
  const owner = { ...imageOwner(), Title: 'Preserve owner', AllowedChildTypes: { results: [{ Name: 'TimelineEntry' }] } }, before = structuredClone(owner);
  const { repo, contents, requests } = imageRepositoryFixture(owner);
  const snapshot = await repo.read(owner.Id, { image: false }), root = await repo.images.ensureStorage(snapshot);
  assert.equal(root.Name, '(images)'); assert.equal(root.Path, owner.Path + '/(images)'); assert.equal(root.Type, 'SystemFolder'); assert.equal(root.IsSystemContent, true);
  const stored = contents.get(root.Id); assert.deepEqual(stored.AllowedChildTypes.results.map(type => type.Name), ['Folder', 'File']);
  assert.deepEqual(owner, before, 'all owner content, child restrictions and revision metadata remain unchanged');
  assert.equal(JSON.parse(root.Description).ownerId, owner.Id); assert.equal(JSON.parse(root.Description).activeSetId, null);
  const creates = requests.filter(request => request.method === 'POST'); assert.equal(creates.length, 1); assert.equal(creates[0].body.__ContentType, 'SystemFolder');
  assert.equal(requests.some(request => request.method === 'PATCH'), false, 'storage creation never patches the owner');
  assert.equal(requests.some(request => /\/(?:Effective)?AllowedChildTypes$/.test(request.path)), false, 'child restrictions are not read as a separate setup operation');
  assert(requests.filter(request => request.path.endsWith("('(images)')")).every(request => request.query.$select.split(',').includes('IsSystemContent')));
  const writes = requests.filter(request => ['POST', 'PATCH'].includes(request.method)).length;
  const after = await repo.read(owner.Id, { image: false });
  assert.equal(after.ImageStorageEnabled, true, 'the restricted owner can discover its new SystemFolder without an owner-field change');
  assert.equal((await repo.images.selection(after)).root.Id, root.Id);
  await repo.images.ensureStorage(after);
  assert.equal(requests.filter(request => ['POST', 'PATCH'].includes(request.method)).length, writes, 'reopening existing storage never changes child settings or creates another root');
  assert.equal(requests.some(request => /\/HasPermission$/i.test(request.path)), false);
});

for (const status of [400, 403]) for (const exceptionType of ['ContentNameAlreadyExistsException', 'NodeAlreadyExistsException']) test(`a delayed root POST reuses the concurrent canonical winner after ${status}/${exceptionType} without clearing its active selection`, async () => {
  const owner = { ...imageOwner(), AllowedChildTypes: { results: [{ Name: 'TimelineEntry' }] } }, before = structuredClone(owner);
  const { repo, contents, requests, state, host } = imageRepositoryFixture(owner), api = repo.api.bind(repo), first = new ImageAssets(repo), second = new ImageAssets(repo);
  host.duplicateNameException = exceptionType;
  const original = Buffer.from(state.original), snapshot = await repo.read(owner.Id, { image: false });
  let release, reached, delayed = false, collision;
  const held = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { reached = resolve; });
  repo.api = async (target, operation, options) => {
    const rootCreate = options?.method === 'POST' && target === owner.Id && options.body.Name === '(images)';
    if (rootCreate && !delayed) { delayed = true; reached(); await held; }
    try { return await api(target, operation, options); } catch (error) {
      if (rootCreate) {
        // Model the alternate status observed in real SenseNet for the same
        // acknowledged native duplicate response; retain the exact exception.
        error.status = status; error.details = repositoryRejection(status, 'POST', exceptionType); collision = error;
      }
      throw error;
    }
  };
  const pending = first.ensureStorage(snapshot);
  await Promise.race([started, pending.then(() => { throw new Error('Expected delayed root create.'); })]);
  const winner = await second.ensureStorage(snapshot), selected = { ...winner.value, activeSetId: 70, generationId: randomUUID(), selectionRevision: randomUUID() };
  await repo.api(winner.Id, null, { method: 'PATCH', body: { Description: JSON.stringify(selected) } });
  const activeDescription = contents.get(winner.Id).Description;
  release();
  const recovered = await pending;
  assert.equal(recovered.Id, winner.Id); assert.deepEqual(recovered.value, selected);
  assert.deepEqual(collision.details, { repository: { status, method: 'POST', error: exceptionType } });
  assert.equal(contents.get(winner.Id).Description, activeDescription, 'the delayed null-pointer POST never overwrites the active selection');
  assert.equal([...contents.values()].filter(row => row.Path === winner.Path).length, 1, 'the fixture enforces the stock unique child path');
  assert.equal(requests.filter(request => request.method === 'POST').length, 2, 'the rejected create is never retried');
  assert.equal(requests.filter(request => request.method === 'PATCH').length, 1, 'only the explicit test activation patches the winning root');
  assert.deepEqual(owner, before); assert.deepEqual(state.original, original);
  assert.equal(requests.some(request => /\/HasPermission$/i.test(request.path)), false);
});

test('storage creation refreshes cached absence and preserves a newly visible active legacy root', async () => {
  const owner = imageOwner(), { repo, contents, requests } = imageRepositoryFixture(owner);
  assert.equal(await repo.images.storage(owner), null);
  const legacy = imageRoot(owner, { legacy: true, id: 40 }), selected = { ...JSON.parse(legacy.Description), activeSetId: 70, generationId: randomUUID() };
  legacy.Description = JSON.stringify(selected); contents.set(legacy.Id, legacy);
  const root = await repo.images.ensureStorage(owner);
  assert.equal(root.Id, legacy.Id); assert.deepEqual(root.value, selected);
  assert.equal(requests.some(request => ['POST', 'PATCH'].includes(request.method)), false, 'canonical setup cannot shadow an existing legacy selection');
  assert.equal([...contents.values()].some(row => row.Name === '(images)'), false);
});

for (const status of [400, 403]) test(`a ${status} root name collision still requires the exact authorized canonical binding`, async () => {
  for (const change of ['denied', 'foreign', 'foreign-protocol', 'foreign-project', 'wrong-type', 'wrong-system-flag', 'wrong-id', 'wrong-name', 'wrong-parent', 'malformed-description', 'legacy-only', 'absent']) {
    const owner = imageOwner(), { repo, contents, requests, host } = imageRepositoryFixture(owner), api = repo.api.bind(repo);
    const snapshot = await repo.read(owner.Id, { image: false });
    let collisionReads = 0;
    repo.api = async (target, operation, options) => {
      if (options?.method === 'POST') {
        const winner = imageRoot(owner, { legacy: change === 'legacy-only' });
        if (change === 'foreign') winner.Description = JSON.stringify({ ...JSON.parse(winner.Description), ownerId: 21 });
        if (change === 'foreign-protocol') winner.Description = JSON.stringify({ ...JSON.parse(winner.Description), protocol: 'foreign-protocol' });
        if (change === 'foreign-project') winner.Description = JSON.stringify({ ...JSON.parse(winner.Description), projectPath: '/Root/Content/Other' });
        if (change === 'wrong-type') winner.Type = 'Folder';
        if (change === 'wrong-system-flag') winner.IsSystemContent = false;
        if (change === 'wrong-id') winner.Id = 0;
        if (change === 'wrong-name') winner.Name = 'foreign';
        if (change === 'wrong-parent') winner.ParentId = 21;
        if (change === 'malformed-description') winner.Description = 'foreign metadata';
        if (change !== 'absent') contents.set(winner.Id, winner);
        if (change === 'denied') host.deniedIds.add(winner.Id);
        collisionReads = requests.length;
        const error = new Error('Rejected'); error.status = status; error.details = repositoryRejection(status, 'POST', 'NodeAlreadyExistsException'); throw error;
      }
      return api(target, operation, options);
    };
    await assert.rejects(repo.images.ensureStorage(snapshot), error => change === 'denied' ? error.status === 403 : ['legacy-only', 'absent'].includes(change) ? error.status === 404 : error.code === 'image_storage_collision');
    const readback = requests.slice(collisionReads);
    assert.equal(readback.length, 1, change + ': only the canonical path may be read after collision');
    assert(readback[0].path.endsWith("('(images)')")); assert.equal(readback[0].method, 'GET');
    assert.equal(requests.some(request => request.method === 'PATCH'), false);
  }
});

test('root setup never converts denial, unrelated conflicts or transport uncertainty into a concurrent winner', async () => {
  for (const rejection of [
    { status: 403, diagnostic: repositoryRejection(403, 'POST', 'AccessDeniedException') },
    { status: 403, diagnostic: repositoryRejection(403, 'POST', 'SenseNetSecurityException') },
    { status: 403, diagnostic: repositoryRejection(403, 'POST', 'unclassified') },
    { status: 401, diagnostic: repositoryRejection(401, 'POST', 'NodeAlreadyExistsException') },
    { status: 409, diagnostic: repositoryRejection(400, 'POST', 'NodeIsOutOfDateException') },
    { status: 409 },
    { status: 409, diagnostic: repositoryRejection(409, 'POST', 'unclassified') },
    { status: 409, topLevelDiagnostic: repositoryRejection(400, 'POST', 'ContentNameAlreadyExistsException').repository },
    { status: 409, diagnostic: repositoryRejection(400, 'PATCH', 'ContentNameAlreadyExistsException') },
    { status: 409, diagnostic: { repository: { status: '400', method: 'POST', error: 'ContentNameAlreadyExistsException' } } },
    { status: 502, code: 'repository_timeout' },
    { status: 502, code: 'repository_timeout', diagnostic: repositoryRejection(400, 'POST', 'ContentNameAlreadyExistsException') },
    { status: 502, code: 'repository_transport' },
    { status: 500, code: 'backend_failure', diagnostic: repositoryRejection(500, 'POST', 'unclassified') },
    { status: 403, code: 'repository_transport', diagnostic: repositoryRejection(403, 'POST', 'NodeAlreadyExistsException') },
    { status: 403, diagnostic: repositoryRejection(400, 'POST', 'ContentNameAlreadyExistsException') },
  ]) {
    const owner = imageOwner(), { repo, contents, requests } = imageRepositoryFixture(owner), api = repo.api.bind(repo), rejected = Object.assign(new Error('Rejected'), { status: rejection.status, code: rejection.code, details: rejection.diagnostic, repository: rejection.topLevelDiagnostic });
    const snapshot = await repo.read(owner.Id, { image: false });
    let writes = 0, atFailure = 0;
    repo.api = async (target, operation, options) => {
      if (options?.method === 'POST') { writes++; contents.set(30, imageRoot(owner)); atFailure = requests.length; throw rejected; }
      return api(target, operation, options);
    };
    await assert.rejects(repo.images.ensureStorage(snapshot), error => error === rejected);
    assert.equal(writes, 1); assert.equal(requests.length, atFailure, 'an unrelated failure cannot trigger a readback or retry');
  }
});

for (const change of ['none', 'owner-save-denied', 'root-add-denied', 'unreadable', 'foreign', 'missing']) test(`a draft after an acknowledged 403 duplicate rechecks canonical access and current write rights: ${change}`, async () => {
  const owner = imageOwner(), before = structuredClone(owner), { repo, contents, requests, host, state } = imageRepositoryFixture(owner), api = repo.api.bind(repo);
  const snapshot = await repo.read(owner.Id, { image: false }), value = manifest(), root = imageRoot(owner, { id: 29 });
  const selected = { ...JSON.parse(root.Description), activeSetId: 70, generationId: randomUUID() }, original = Buffer.from(state.original);
  root.Description = JSON.stringify(selected); root.AllowedChildTypes = { results: [{ Name: 'Folder' }, { Name: 'File' }] };
  // Source validation has separate integrity/ACL coverage. Keep the real stock
  // owner Save and generation-parent Add descriptors in this race regression.
  repo.images.assertSources = async () => {}; repo.images.isPublic = async () => false;
  let rootPosts = 0;
  repo.api = async (target, operation, options) => {
    if (options?.method === 'POST' && target === owner.Id && options.body.Name === '(images)') {
      rootPosts++; options.onDispatch?.();
      if (change !== 'missing') contents.set(root.Id, root);
      if (change === 'unreadable') host.deniedIds.add(root.Id);
      if (change === 'foreign') root.Description = JSON.stringify({ ...selected, ownerId: owner.Id + 1 });
      if (change === 'owner-save-denied') host.allowSave = false;
      if (change === 'root-add-denied') host.allowAddNew = false;
      const error = new Error('Rejected'); error.code = 'backend_denied'; error.status = 403;
      error.details = repositoryRejection(403, 'POST', 'NodeAlreadyExistsException'); throw error;
    }
    return api(target, operation, options);
  };
  const result = await repo.images.write({ action: 'image-draft', targetId: owner.Id, expectedRevision: snapshot.revision, generationId: value.generationId, manifest: value });
  const generationPosts = requests.filter(request => request.method === 'POST' && request.body.__ContentType === 'Folder');
  assert.equal(rootPosts, 1, 'the acknowledged duplicate root POST is never retried');
  if (change === 'none') {
    assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.result.generationId, value.generationId); assert.equal(generationPosts.length, 1);
    assert.equal(contents.get(result.result.setId).ParentId, root.Id);
  } else {
    assert.equal(result.ok, false); assert.equal(result.uncertain, true); assert.equal(generationPosts.length, 0, 'unreadable, foreign or unauthorized storage never receives a generation');
    if (change === 'foreign') assert.equal(result.code, 'image_storage_collision');
    else if (['owner-save-denied', 'root-add-denied'].includes(change)) assert.equal(result.code, 'permission_denied');
    else assert.equal(result.status, change === 'unreadable' ? 403 : 404);
  }
  if (['none', 'owner-save-denied', 'root-add-denied'].includes(change)) assert.equal(root.Description, JSON.stringify(selected), 'root reuse never clears the winning active selection');
  assert.equal(requests.some(request => request.method === 'PATCH'), false); assert.equal(requests.some(request => /\/HasPermission$/i.test(request.path)), false);
  assert.deepEqual(owner, before); assert.deepEqual(state.original, original);
});

test('a timed-out dispatched root create remains uncertain even if its root becomes readable', async () => {
  const owner = imageOwner(), { repo, contents, requests } = imageRepositoryFixture(owner), api = repo.api.bind(repo), snapshot = await repo.read(owner.Id, { image: false });
  const images = repo.images, value = manifest(); let writes = 0, atFailure = 0;
  images.owner = async () => snapshot; images.assertSources = async () => {}; images.isPublic = async () => false;
  repo.api = async (target, operation, options) => {
    if (options?.method === 'POST') {
      writes++; options.onDispatch?.(); contents.set(30, imageRoot(owner)); atFailure = requests.length;
      const error = new Error('Repository request timed out.'); error.code = 'repository_timeout'; error.status = 502; throw error;
    }
    return api(target, operation, options);
  };
  const result = await images.write({ action: 'image-draft', targetId: owner.Id, expectedRevision: snapshot.revision, generationId: value.generationId, manifest: value });
  assert.equal(result.ok, false); assert.equal(result.code, 'repository_timeout'); assert.equal(result.uncertain, true);
  assert.equal(writes, 1); assert.equal(requests.length, atFailure, 'uncertain dispatch cannot be reconciled or retried as a name collision');
  assert.equal(JSON.parse(contents.get(30).Description).activeSetId, null);
});

test('SystemFolder root and its generated Folder/File subtree obey default and OFF autofilters', async () => {
  const owner = { ...imageOwner(), AllowedChildTypes: { results: [{ Name: 'Folder' }, { Name: 'File' }] } }, root = imageRoot(owner);
  root.AllowedChildTypes = { results: [{ Name: 'Folder' }, { Name: 'File' }] };
  const entry = { Id: 21, ParentId: owner.Id, Type: 'TimelineEntry', Name: 'entry', Path: owner.Path + '/entry' };
  const { repo, contents, requests } = imageRepositoryFixture(owner, [root, entry]);
  const generation = await repo.api(root.Id, null, { method: 'POST', body: { __ContentType: 'Folder', Name: randomUUID(), Description: '{}' } });
  const file = await repo.api(generation.Id, null, { method: 'POST', body: { __ContentType: 'File', Name: 'w400.png' } });
  assert.equal(generation.Type, 'Folder'); assert.equal(file.Type, 'File'); assert.equal(contents.get(generation.Id).IsSystemContent, true); assert.equal(contents.get(file.Id).IsSystemContent, true);
  const query = '+InTree:' + owner.Path;
  const normal = await repo.collection(owner.Path, { query, '$top': 20 });
  assert.deepEqual(normal.results.map(row => row.Id).sort((a, b) => a - b), [20, 21]);
  const all = await repo.collection(owner.Path, { query: query + ' .AUTOFILTERS:OFF', '$top': 20 });
  assert.deepEqual(all.results.filter(row => row.IsSystemContent).map(row => row.Id).sort((a, b) => a - b), [root.Id, generation.Id, file.Id].sort((a, b) => a - b));
  const rows = await repo.images.entries(root.Path, 20, root.Id); assert.deepEqual(rows.map(row => row.Id), [generation.Id]);
  assert.match(requests.at(-1).query.query, /\.AUTOFILTERS:OFF\b/);
});

test('root creation requires SystemFolder permission even when ordinary Folder and File are allowed', async () => {
  const owner = { ...imageOwner(), AllowedChildTypes: { results: [{ Name: 'Folder' }, { Name: 'File' }] } };
  const { repo, requests } = imageRepositoryFixture(owner), api = repo.api.bind(repo);
  repo.api = async (target, operation, options) => {
    const value = await api(target, operation, options);
    return operation === null && options?.query?.$expand?.includes('Actions') ? { ...value, EffectiveAllowedChildTypes: value.EffectiveAllowedChildTypes.filter(type => type.Name !== 'SystemFolder') } : value;
  };
  await assert.rejects(repo.images.ensureStorage(await repo.read(owner.Id, { image: false })), error => error.code === 'child_type_denied');
  assert.equal(requests.filter(request => ['POST', 'PATCH'].includes(request.method)).length, 0, 'allowed Folder/File types cannot authorize a SystemFolder root');
});

test('canonical storage takes precedence; only its 404 permits read-only legacy fallback', async () => {
  const owner = { ...imageOwner(), ImageStorageEnabled: false }, legacy = imageRoot(owner, { legacy: true, id: 40 }), canonical = imageRoot(owner);
  const { repo, contents, requests, host } = imageRepositoryFixture(owner, [legacy]);
  assert.equal((await repo.images.storage(owner)).Id, legacy.Id);
  assert.deepEqual(requests.map(request => request.path), ['/OData.svc' + owner.Path + "('(images)')", '/OData.svc' + owner.Path + "('_images')"]);
  assert(requests.every(request => request.method === 'GET'), 'legacy lookup never renames or migrates existing storage');
  contents.set(canonical.Id, canonical); requests.length = 0; repo.images.invalidate(owner.Id);
  assert.equal((await repo.images.storage(owner)).Id, canonical.Id); assert.equal(requests.length, 2);
  host.deniedIds.add(canonical.Id); requests.length = 0; repo.images.invalidate(owner.Id);
  await assert.rejects(repo.images.storage(owner), error => error.status === 403); assert.equal(requests.length, 2, 'denied canonical root cannot be replaced by the speculative accessible legacy result');
  host.deniedIds.clear(); canonical.Description = 'foreign content'; requests.length = 0; repo.images.invalidate(owner.Id);
  await assert.rejects(repo.images.storage(owner), error => error.code === 'image_storage_collision'); assert.equal(requests.length, 2, 'foreign canonical content cannot be masked by a legacy root');
  canonical.Description = legacy.Description; canonical.Type = 'Folder'; repo.images.invalidate(owner.Id);
  await assert.rejects(repo.images.storage(owner), error => error.code === 'image_storage_collision');
  canonical.Type = 'SystemFolder'; canonical.IsSystemContent = false; repo.images.invalidate(owner.Id);
  await assert.rejects(repo.images.storage(owner), error => error.code === 'image_storage_collision');
});

test('a restricted owner snapshot discovers denied storage and does not mask it as legacy', async () => {
  const owner = { ...imageOwner(), AllowedChildTypes: { results: [{ Name: 'TimelineEntry' }] } }, root = imageRoot(owner);
  const { repo, host, requests } = imageRepositoryFixture(owner, [root]);
  host.deniedIds.add(root.Id);
  const snapshot = await repo.read(owner.Id);
  assert.equal(snapshot.ImageStorageEnabled, true);
  assert.deepEqual(snapshot.image, { state: 'blocked' });
  const rootReads = requests.filter(request => request.path.includes("('(images)')") || request.path.includes("('_images')"));
  assert.equal(rootReads.length, 2, 'both speculative paths are drained once; denied canonical storage prevents another descriptor read');
  assert(rootReads[0].path.endsWith("('(images)')"));
  assert(requests.every(request => request.method === 'GET'));
});

test('absent storage is checked once per snapshot without treating child types as access', async () => {
  for (const allowed of [undefined, { results: [{ Name: 'TimelineEntry' }] }, { results: [{ Name: 'Folder' }, { Name: 'File' }] }]) {
    const owner = { ...imageOwner(), ...(allowed ? { AllowedChildTypes: allowed } : {}) };
    const { repo, requests } = imageRepositoryFixture(owner);
    const snapshot = await repo.read(owner.Id);
    assert.deepEqual(snapshot.image, { state: 'legacy' });
    assert.equal(snapshot.ImageStorageEnabled, allowed?.results.some(type => type.Name === 'Folder') === true, 'retain the legacy positive revision marker without using it to suppress discovery');
    assert.equal(requests.filter(request => request.path.includes("('(images)')") || request.path.includes("('_images')")).length, 2);
    assert(requests.every(request => request.method === 'GET'));
  }
});

test('storage setup still checks owner content and original bytes before creating its root', async () => {
  for (const change of ['content', 'original']) {
    const owner = { ...imageOwner(), Title: 'Original owner', CoverImageBin: { ContentType: 'image/png' } };
    let writes = 0, originalReads = 0;
    const images = new ImageAssets({ paths: { root: '/Root/Content/Images' }, assert: async () => {},
      read: async () => ({ ...owner, ...(change === 'content' ? { Title: 'Concurrent edit' } : {}) }),
      coverBytes: async () => Buffer.from(change === 'original' && originalReads++ ? 'changed original' : 'preserved original'),
      api: async (_target, _operation, options) => { if (options?.method) writes++; } });
    images.storage = async () => null;
    await assert.rejects(images.ensureStorage(owner), error => error.code === 'revision_conflict');
    assert.equal(writes, 0, 'a concurrent owner or original edit prevents storage creation');
  }
});
test('stored generic MIME uses only supported signatures and never relabels a known mismatch', () => {
  const samples = [['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], ['image/jpeg', Buffer.from([255, 216, 255, 224])], ['image/webp', Buffer.from('RIFFxxxxWEBP')]];
  for (const [mime, bytes] of samples) {
    assert.equal(storedCoverMime(bytes, 'application/octet-stream'), mime);
    assert.equal(storedCoverMime(bytes, mime), mime);
    assert.equal(storedCoverMime(bytes, mime === 'image/png' ? 'image/jpeg' : 'image/png'), null);
    assert.equal(storedCoverMime(bytes, 'text/html'), null);
  }
  for (const bytes of [Buffer.alloc(0), Buffer.from('<svg/>'), Buffer.from('<html>'), Buffer.from('%PDF-1.7')]) assert.equal(storedCoverMime(bytes, 'application/octet-stream'), null);
});
test('manifest binds exact ordered sources, original SHA hashes and numeric deterministic recipe', () => {
  const valid = manifest(); assert.deepEqual(validateImageManifest(valid, { draft: true }), valid);
  for (const change of [value => value.recipe.sourceIds.reverse(), value => value.sourceStamps.reverse(), value => value.recipe.seed = randomUUID(), value => value.sourceIds.push(10), value => value.recipe.template = 'media-sizes-v1']) {
    const value = manifest(); change(value); assert.throws(() => validateImageManifest(value, { draft: true }), error => error.code === 'invalid_image_asset');
  }
});

test('poster manifests accept five, eight and twelve exact sources and reject a thirteenth', () => {
  for (const count of [5, 8, 12, 13]) {
    const sourceIds = Array.from({ length: count }, (_, index) => index + 100);
    const value = { ...manifest(), sourceIds, sourceStamps: sourceIds.map(id => ({ id, stamp: 'a'.repeat(64) })), recipe: { template: 'poster-strip-v1', sourceIds, seed: 42 } };
    if (count <= 12) assert.deepEqual(validateImageManifest(value, { draft: true }), value);
    else assert.throws(() => validateImageManifest(value, { draft: true }), error => error.code === 'invalid_image_asset');
  }
});

test('media size manifests bind exactly the owner original rather than other media sources', () => {
  const self = { ...manifest(), kind: 'media-sizes', sourceIds: [20], sourceStamps: [{ id: 20, stamp: 'a'.repeat(64) }], recipe: { template: 'media-sizes-v1', sourceIds: [20] } };
  assert.deepEqual(validateImageManifest(self, { draft: true }), self);
  for (const sourceIds of [[10], [10, 20], [20, 10]]) {
    const foreign = { ...self, sourceIds, sourceStamps: sourceIds.map(id => ({ id, stamp: 'a'.repeat(64) })), recipe: { ...self.recipe, sourceIds } };
    assert.throws(() => validateImageManifest(foreign, { draft: true }), error => error.code === 'invalid_image_asset');
  }
});

test('bounded PNG JPEG and WebP headers and dimensions match approved bytes', () => {
  const png = raster.png(40, 30), jpeg = Buffer.from([255,216,255,192,0,11,8,0,30,0,40,1,1,17,0,255,217]);
  const webp = Buffer.alloc(30); webp.write('RIFF'); webp.writeUInt32LE(22,4); webp.write('WEBPVP8X',8); webp.writeUInt32LE(10,16); webp.writeUIntLE(39,24,3); webp.writeUIntLE(29,27,3);
  for (const [mimeType, bytes] of [['image/png',png],['image/jpeg',jpeg],['image/webp',webp]]) {
    const variant={name:'w40',width:40,height:30,mimeType,byteLength:bytes.length,sha256:raster.sha256(bytes)};
    assert.equal(validateImageBytes(bytes,variant),bytes);
    assert.throws(()=>validateImageBytes(bytes,{...variant,width:41}),error=>error.code==='image_integrity');
    assert.throws(()=>validateImageBytes(Buffer.from('<svg/>'),variant),error=>error.code==='image_integrity');
    assert.deepEqual(decodeImageVariant(bytes.toString('base64'),validateImageVariant(variant,{withId:false})),bytes);
    assert.throws(()=>decodeImageVariant(bytes.toString('base64')+'\n',variant));
  }
});

test('variant source denial stops queued reads, drains all workers and reports the earliest selected error', async () => {
  const started = [], finished = [], first = new Error('earliest source denied');
  const images = new ImageAssets({
    async imageSourceSnapshot(id) {
      started.push(id);
      if (id !== 2) await new Promise(resolve => setImmediate(resolve));
      finished.push(id);
      if (id === 1) throw first;
      if (id === 2) throw new Error('second source denied first');
      return { Type: 'MediaItem', CoverImageBin: { ContentType: 'image/png' } };
    },
  });
  const sourceStamps = Array.from({ length: 12 }, (_, i) => ({ id: i + 1 }));
  await assert.rejects(images.assertSources({ sourceStamps }, { variantUpload: true }), error => error === first);
  assert.deepEqual(started, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(finished, [2, 1, 3, 4, 5, 6]);
});

test('source hashes run only on explicit phases while upload checks use metadata Open', async () => {
  const bytes=raster.png(4,6);let originals=0,metadata=0,anonymous=0;
  const source={Id:10,Type:'MediaItem',CoverImageBin:{ContentType:'image/png'}};
  const images=new ImageAssets({imageSourceSnapshot:async()=>{metadata++;return source;},coverBytes:async()=>{originals++;return bytes;},anonymousRead:async()=>{anonymous++;}});
  const value={sourceStamps:[{id:10,stamp:raster.sha256(bytes)}]};
  await images.assertSources(value); assert.equal(originals,0);
  await images.assertSources(value,{stamps:true,publicOwner:true});assert.equal(originals,1);assert.equal(anonymous,1);assert.equal(metadata,2);
  await assert.rejects(images.assertSources({sourceStamps:[{id:10,stamp:'0'.repeat(64)}]},{stamps:true}),error=>error.code==='image_source_changed');
  source.CoverImageBin=null;await assert.rejects(images.assertSources(value),error=>error.code==='image_original_required');
});

test('snapshots hash only pointer metadata and make no schema or native image operation calls', async () => {
  const projectRoot='/Root/Content/Images',generationId=randomUUID();
  const owner={Id:20,ParentId:2,Type:'Timeline',Name:'owner',Path:projectRoot+'/Timelines/owner',ModificationDate:'2026-11-06T00:00:00Z',Version:'V1.0',AllowedChildTypes:{results:[{Name:'File'},{Name:'Folder'}]}};
  const root={Id:30,ParentId:20,Name:'_images',Type:'Folder',Path:owner.Path+'/_images',Version:'V1.0',Description:JSON.stringify({protocol:'timeline-image-assets-v1',projectPath:projectRoot,ownerId:20,activeSetId:null,generationId:null,selectionRevision:generationId})};
  const calls=[],repo=new StockRepository({projectRoot,repositoryUrl:'https://fixture.invalid'},null);repo.assert=async()=>{};
  repo.api=async(target,operation)=>{calls.push({target,operation});assert.equal(operation,null);if(typeof target==='string'&&target.endsWith('/(images)')){const error=new Error('Canonical root absent');error.status=404;throw error;}return typeof target==='string'?root:owner;};
  const before=await repo.read(20),internal=await repo.read(20,{image:false});assert.equal(before.revision,internal.revision);assert.equal(before.image.state,'legacy');
  root.Version='V100.0';root.ModificationDate='2027-01-01T00:00:00Z';assert.equal((await repo.read(20)).revision,before.revision);
  root.Description=JSON.stringify({...JSON.parse(root.Description),selectionRevision:randomUUID()});assert.notEqual((await repo.read(20,{image:false})).revision,before.revision);
  owner.AllowedChildTypes={results:[]};assert.equal((await repo.read(20)).ImageStorageEnabled,true,'filtered CTD references cannot hide managed images');
  owner.AllowedChildTypes={results:[{Name:'TimelineEntry'}]};assert.equal((await repo.read(20)).ImageStorageEnabled,true,'ordinary child restrictions cannot hide a special SystemFolder or legacy root');
  delete owner.AllowedChildTypes;calls.length=0;assert.equal((await repo.read(20)).ImageStorageEnabled,true);assert.equal(calls.filter(call=>typeof call.target==='string').length,2,'a missing field cannot hide a managed root');
});

test('reserved folder and generation path or owner substitution fail closed', async () => {
  const value=manifest(),owner={Id:20,Type:'Timeline',Path:value.projectPath+'/Timelines/owner',ImageStorageEnabled:true};
  const root=imageRoot(owner);
  const set={Id:31,ParentId:30,Type:'Folder',Name:value.generationId,Path:root.Path+'/'+value.generationId,Description:JSON.stringify({protocol:'timeline-image-assets-v1',manifest:value,sealed:false,ownerRevision:'sha256:'+'a'.repeat(64)})};
  const repo={paths:{root:value.projectPath},read:async()=>owner,assert:async()=>{},api:async(target)=>typeof target==='string'?root:set};
  const images=new ImageAssets(repo);assert.deepEqual((await images.set(31,20,{sources:false})).manifest.recipe.sourceIds,[10,11]);
  set.ParentId=999;await assert.rejects(images.set(31,20,{sources:false}),error=>error.code==='image_owner_mismatch');
  root.Description='foreign user content';images.invalidate(20);await assert.rejects(images.storage(owner),error=>error.code==='image_storage_collision');
});

test('a private Timeline flag never grants storage privacy when actual anonymous Open succeeds', async () => {
  const images=new ImageAssets({anonymousRead:async()=>({Id:20})});
  await assert.rejects(images.isPublic({Id:20,Type:'Timeline',IsVisible:false}),error=>error.code==='image_owner_privacy_conflict');
  assert.equal(await images.isPublic({Id:20,Type:'Timeline',IsVisible:true}),true);
  images.repo.anonymousRead=async()=>{const error=new Error('Denied');error.status=403;throw error;};
  assert.equal(await images.isPublic({Id:20,Type:'Timeline',IsVisible:false}),false);
});

test('public owners cannot copy privately readable source originals into public child storage', async () => {
  const images=new ImageAssets({imageSourceSnapshot:async()=>({Type:'MediaItem',CoverImageBin:{ContentType:'image/png'}}),anonymousRead:async()=>{const error=new Error('Denied');error.status=403;throw error;}});
  await assert.rejects(images.assertSources({sourceStamps:[{id:10,stamp:'a'.repeat(64)}]},{publicOwner:true}),error=>error.code==='image_source_not_public');
});

test('direct occurrence ordering excludes managed images but keeps all occurrences and rejects hidden access', async () => {
  const owner={Id:20,Type:'Timeline',Path:'/Root/Content/Images/Timelines/owner'},entries=[{Id:21,ParentId:20,Type:'TimelineEntry'},{Id:22,ParentId:20,Type:'TimelineEntry'}],managed=[{Id:30,ParentId:20,Type:'SystemFolder',IsSystemContent:true},{Id:31,ParentId:30,Type:'Folder',IsSystemContent:true},{Id:32,ParentId:31,Type:'File',IsSystemContent:true}];
  const repo=new StockRepository({projectRoot:'/Root/Content/Images'},null);repo.read=async id=>id===20?owner:entries.find(row=>row.Id===id);repo.inventoryRows=async()=>[...entries,...managed];
  let seen;repo.images.managedTree=async(_owner,rows)=>{seen=rows;return[];};repo.assert=async()=>{};
  assert.deepEqual((await repo.children(20,'order')).map(row=>row.Id),[21,22]);assert.deepEqual(seen,managed);
  repo.assert=async ops=>{if(ops.some(op=>op.target===22)){const error=new Error('Denied');error.status=403;throw error;}};
  await assert.rejects(repo.children(20,'order'),error=>error.code==='permission_denied');
});

test('media reference checks contain occurrence references only, never generated-copy source relationships', async () => {
  const repo=new StockRepository({projectRoot:'/Root/Content/Images'},null);repo.read=async()=>({Id:10,Type:'MediaItem'});repo.inventoryRows=async expression=>{assert.match(expression,/TypeIs:TimelineEntry/);assert.doesNotMatch(expression,/ImageVariant|SourceContents/);return[];};
  assert.equal((await repo.references(10)).hasReferences,false);
});

for (const legacy of [false, true]) test(`media deletion preflights ${legacy ? 'legacy Folder' : 'SystemFolder'} storage and refuses foreign or denied descendants`, async () => {
  const value={...manifest(),kind:'media-sizes',sourceIds:[20],sourceStamps:[{id:20,stamp:'a'.repeat(64)}],recipe:{template:'media-sizes-v1',sourceIds:[20]}};
  const owner={Id:20,Type:'MediaItem',Path:value.projectPath+'/MediaLibrary/owner',ImageStorageEnabled:true};
  const root=imageRoot(owner,{legacy});
  const set={Id:31,ParentId:30,Type:'Folder',Name:value.generationId,Path:root.Path+'/'+value.generationId,Description:JSON.stringify({protocol:'timeline-image-assets-v1',manifest:value,sealed:false,ownerRevision:'sha256:'+'a'.repeat(64)})};
  const file={Id:32,ParentId:31,Type:'File',Name:'w400.png',Path:set.Path+'/w400.png'},nodes=[root,set,file];let denied=false;
  let changedType=false;
  const repo={paths:{root:value.projectPath},api:async target=>{if(typeof target==='string'){if(legacy&&target.endsWith('/(images)')){const error=new Error('Canonical root absent');error.status=404;throw error;}return root;}const node=nodes.find(row=>row.Id===target);return changedType&&target===root.Id?{...node,Type:legacy?'SystemFolder':'Folder'}:node;},assert:async ops=>{assert.equal(ops.some(op=>op.action==='cover'),false,'ordinary deletion does not invent owner Save');if(denied&&ops.some(op=>op.target===32&&op.action==='delete')){const error=new Error('Denied');error.status=403;throw error;}}};
  const images=new ImageAssets(repo);assert.deepEqual((await images.managedTree(owner,nodes,{deleting:true})).map(row=>row.id),[30,31,32]);
  denied=true;await assert.rejects(images.managedTree(owner,nodes,{deleting:true}),error=>error.status===403);
  denied=false;changedType=true;await assert.rejects(images.managedTree(owner,nodes,{deleting:true}),error=>error.code==='unexpected_children');
  changedType=false;file.Name='original.png';file.Path=set.Path+'/'+file.Name;await assert.rejects(images.managedTree(owner,nodes,{deleting:true}),error=>error.code==='unexpected_children');
});

test('delete receipts observe the exact target ID rather than a missing or renamed storage root', async () => {
  const images=new ImageAssets({});images.owner=async()=>({Id:20});images.node=async()=>({Id:31});images.set=async()=>{const error=new Error('Root missing');error.status=404;throw error;};
  const payload={action:'image-delete',targetId:20,setId:31};
  await assert.rejects(images.reconcile(payload),error=>error.code==='uncertain_image_mutation');
  images.node=async()=>{const error=new Error('Exact ID missing');error.status=404;throw error;};
  assert.equal((await images.reconcile(payload)).deleted,true);
});

test('known AddNew denial is checked before any owner child-setting mutation or original hash read', async () => {
  let writes=0,originals=0;
  const owner={Id:20,Type:'Timeline',Path:'/Root/Content/Images/Timelines/owner'};
  const repo={api:async(_target,_operation,options)=>{if(options?.method)writes++;},assert:async operations=>{assert.deepEqual(operations,[{target:20,action:'create',type:'SystemFolder'}]);const error=new Error('Add denied');error.code='permission_denied';throw error;},revisionMatches:()=>{},coverBytes:async()=>{originals++;}};
  const images=new ImageAssets(repo);images.storage=async()=>null;images.owner=async()=>owner;
  await assert.rejects(images.ensureStorage(owner),error=>error.code==='permission_denied');
  await assert.rejects(images.before({action:'image-draft',targetId:20,manifest:manifest()}),error=>error.code==='permission_denied');
  assert.equal(writes,0);assert.equal(originals,0);
});

function cardFixture() {
  const owner = imageOwner(), root = imageRoot(owner), value = manifest(), calls = [];
  const data = [32, 64, 256].map(width => raster.png(width, width));
  value.variants = data.map((bytes, i) => {
    const width = [32, 64, 256][i];
    return { id: 32 + i, name: 'w' + width, width, height: width, mimeType: 'image/png', byteLength: bytes.length, sha256: raster.sha256(bytes) };
  });
  root.value = { activeSetId: 31, generationId: value.generationId };
  const images = new ImageAssets({
    config: { repositoryUrl: 'https://fixture.invalid' },
    assert: async ops => { assert.deepEqual(ops, [{ target: owner.Id, action: 'read' }]); calls.push('owner'); },
    request: async (target, options) => {
      const id = Number(new URL(target).searchParams.get('nodeid'));
      calls.push((options.method || 'GET') + id);
      return { bytes: data[id - 32], contentType: 'image/png' };
    },
  });
  images.storage = async (_owner, options) => { if (options?.fresh) calls.push('selection'); return root; };
  images.set = async () => ({ Id: 31, Path: root.Path + '/set', GenerationId: value.generationId, manifest: value });
  images.node = async path => {
    const Name = path.split('/').at(-1);
    return { Name, Type: 'File', Id: value.variants.find(v => v.name + '.png' === Name).id, Path: path, ParentId: 31 };
  };
  return { owner, images, calls, data };
}

test('only the selected small card replaces HEAD with verified bytes and rechecks access and selection', async () => {
  const { owner, images, calls, data } = cardFixture();
  const normal = await images.presentation(owner);
  assert.equal(normal.inline, undefined);
  assert.deepEqual(calls.splice(0), ['HEAD32', 'HEAD33', 'HEAD34', 'selection']);
  const { inline, ...same } = await images.presentation(owner, { cardWidth: 48 });
  assert.deepEqual(same, normal);
  assert.deepEqual(inline, { name: 'w64', bytesBase64: data[1].toString('base64') });
  assert.deepEqual(calls.splice(0, 3).sort(), ['GET33', 'HEAD32', 'HEAD34']);
  assert.deepEqual(calls.splice(0).sort(), ['owner', 'selection']);
  assert.ok(data[2].length > 96 * 1024);
  assert.deepEqual(await images.presentation(owner, { cardWidth: 256 }), normal);
  assert.ok(!calls.some(call => call.startsWith('GET')));
});

test('a transient preview failure requires normal binary access before falling back to the URL', async () => {
  const { owner, images, calls } = cardFixture();
  images.file = async () => { throw Object.assign(new Error('Timeout'), { code: 'repository_timeout' }); };
  const result = await images.presentation(owner, { cardWidth: 48 });
  assert.equal(result.state, 'active');
  assert.equal(result.inline, undefined);
  assert.ok(calls.includes('HEAD33'));
  images.repo.request = async () => { throw Object.assign(new Error('Denied'), { status: 403 }); };
  assert.equal((await images.presentation(owner, { cardWidth: 48 })).state, 'blocked');
});

test('a corrupt card, revoked owner or changed selection cannot publish embedded bytes', async () => {
  for (const reason of ['corrupt', 'revoked', 'changed']) {
    const { owner, images, data } = cardFixture();
    if (reason === 'corrupt') data[1][50] ^= 1;
    if (reason === 'revoked') images.repo.assert = async () => { throw Object.assign(new Error('Denied'), { status: 403 }); };
    if (reason === 'changed') {
      const original = images.storage;
      images.storage = async (target, options) => options?.fresh ? { Description: 'changed' } : original(target);
    }
    const result = await images.presentation(owner, { cardWidth: 48 });
    assert.equal(result.state, reason === 'revoked' ? 'blocked' : 'missing');
    assert.equal(result.inline, undefined);
  }
});

test('stock generic File MIME is inferred from approved raster bytes without relabeling a known mismatch', async () => {
  const bytes=raster.png(40,30),variant={id:32,name:'w40',width:40,height:30,mimeType:'image/png',byteLength:bytes.length,sha256:raster.sha256(bytes)},set={Id:31,Path:'/owner/_images/generation'};
  const file={Id:32,ParentId:31,Type:'File',Name:'w40.png',Path:set.Path+'/w40.png'};let contentType='application/octet-stream';
  const images=new ImageAssets({api:async()=>file,config:{repositoryUrl:'https://fixture.invalid'},request:async()=>({bytes,contentType})});
  assert.equal((await images.file(set,variant)).bytes,bytes);contentType='image/jpeg';
  await assert.rejects(images.file(set,variant),error=>error.code==='image_integrity');
});
