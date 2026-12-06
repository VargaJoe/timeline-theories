import test from 'node:test';
import assert from 'node:assert/strict';
import { mutationScope, currentMutationScope, mergeScopes, scopesConflict, validateScope, scopeContains } from '../client/api/mutation-scopes.mjs';

const generationA = '10000000-0000-4000-8000-000000000001';
const generationB = '10000000-0000-4000-8000-000000000002';
const snapshot = (Id, Type = 'MediaItem', ParentId = 10, extra = {}) => ({ Id, Type, ParentId, Name: 'item-' + Id, ...extra });
const update = (targetId, fields = { Title: 'changed' }, before = snapshot(targetId)) => mutationScope({ action: 'update', targetId, type: before.Type, fields }, { snapshot: before });
const create = (Name, parentId = 10, extra = {}) => mutationScope({ action: 'create', type: 'MediaItem', parentId, fields: { Name }, ...extra }, { parent: snapshot(parentId, 'Folder', 2) });
const remove = (value, extra = {}) => mutationScope({ action: 'delete', type: value.Type, targetId: value.Id, ...extra }, { snapshot: value });
function draft(ownerId = 100, generationId = generationA, root = { Id: 101 }, sourceIds = [200]) {
  const payload = { action: 'image-draft', targetId: ownerId, generationId, manifest: { generationId, sourceIds } };
  return mutationScope(payload, { owner: snapshot(ownerId, 'Timeline'), root });
}
const scope = (...resources) => ({ version: 1, resources: resources.map(([key, mode]) => ({ key, mode })) });
const conflicts = (a, b, expected = true) => { assert.equal(scopesConflict(a, b), expected); assert.equal(scopesConflict(b, a), expected); };

test('conflicts depend on resources rather than user, principal, session, or operation IDs', () => {
  const payload = { action: 'update', targetId: 20, type: 'MediaItem', fields: { Title: 'change' } };
  const before = { snapshot: snapshot(20) };
  const alice = mutationScope({ ...payload, principal: 'alice', identity: 1, operationId: generationA }, before);
  const bob = mutationScope({ ...payload, principal: 'bob', identity: 2, operationId: generationB }, before);
  assert.deepEqual(alice, bob); conflicts(alice, bob); conflicts(alice, update(21), false);
});

test('mode matrix permits shared reads and independent membership changes only', () => {
  for (const a of ['read', 'change', 'write']) for (const b of ['read', 'change', 'write']) {
    conflicts(scope(['node:1', a]), scope(['node:1', b]), !(a === b && a !== 'write'));
  }
  assert.deepEqual(mergeScopes([scope(['node:2', 'read']), scope(['node:1', 'read'], ['node:2', 'change'])]), scope(['node:1', 'read'], ['node:2', 'write']));
});

test('different drafts under an existing root coexist, even with shared original sources', () => {
  const a = draft(), b = draft(100, generationB);
  conflicts(a, b, false); conflicts(a, draft(110, generationB, { Id: 111 }), false);
  conflicts(a, update(200)); conflicts(a, update(201), false);
  conflicts(a, remove(snapshot(100, 'Timeline')));
});

test('unknown or missing image roots fence setup, with no project-wide image fallback', () => {
  conflicts(draft(100, generationA, null), draft(100, generationB, null));
  conflicts(draft(100, generationA, null), draft(100, generationB));
  conflicts(draft(100, generationA, null), draft(110, generationB, null), false);
  for (const action of ['image-draft', 'image-variant', 'image-seal', 'image-delete']) {
    const legacy = mutationScope({ action, targetId: 100, generationId: generationA, ...(action === 'image-draft' ? {} : { setId: 102 }) }, {}, { legacy: true });
    assert.equal(legacy.resources.some(resource => resource.key === 'project'), false);
    assert.ok(legacy.resources.some(resource => resource.key === 'node:100' && resource.mode === 'write'));
    conflicts(legacy, draft(100, generationB)); conflicts(legacy, update(999), false);
  }
});

test('draft UUID and later set ID aliases match the same captured generation', () => {
  const before = { owner: snapshot(100, 'Timeline'), root: { Id: 101 }, setId: 102, manifest: { generationId: generationA, sourceIds: [200] } };
  for (const action of ['image-variant', 'image-seal', 'image-delete']) {
    const next = mutationScope({ action, targetId: 100, setId: 102 }, before);
    conflicts(draft(), next); conflicts(draft(100, generationB), next, false);
  }
  const unknownGeneration = mutationScope({ action: 'image-variant', targetId: 100, setId: 102 }, { owner: before.owner, root: before.root });
  conflicts(unknownGeneration, draft(100, generationB)); conflicts(unknownGeneration, draft(110, generationB), false);
});

test('sibling creates reserve case-insensitive names while different siblings commute', () => {
  conflicts(create('Same'), create('same')); conflicts(create('first'), create('second'), false);
  conflicts(create('Same'), create('Same', 11), false);
  conflicts(create('new'), update(10)); conflicts(create('new'), remove(snapshot(10, 'Timeline')));
  conflicts(create('new'), update(20, { Name: 'NEW' }));
  conflicts(create('old'), update(20, { Name: 'new' }, snapshot(20, 'MediaItem', 10, { Name: 'OLD' })));
  const unnamed = mutationScope({ action: 'create', type: 'MediaItem', parentId: 10, fields: {} }, {});
  conflicts(unnamed, create('anything')); conflicts(unnamed, create('anything', 11), false);
  const legacyRename = mutationScope({ action: 'update', type: 'MediaItem', targetId: 30, fields: { Name: 'unknown-parent' } }, {}, { legacy: true });
  assert.equal(legacyRename.resources.some(resource => resource.key === 'project'), false);
  conflicts(legacyRename, create('any-name')); conflicts(legacyRename, update(999), false);
  conflicts(legacyRename, draft(), false);
});

test('media reference changes conflict with deleting the referenced media', () => {
  const mediaDelete = remove(snapshot(200));
  const entry = snapshot(300, 'TimelineEntry', 100, { MediaItem: 200 });
  const entryCreate = create('entry', 100, { type: 'TimelineEntry', fields: { Name: 'entry', MediaItem: 200 } });
  conflicts(mediaDelete, entryCreate); conflicts(mediaDelete, remove(entry));
  conflicts(mediaDelete, update(300, { MediaItem: 201 }, entry));
  conflicts(remove(snapshot(201)), update(300, { MediaItem: 201 }, entry));
  conflicts(mediaDelete, update(301, { Notes: 'unrelated' }, snapshot(301, 'TimelineEntry', 100, { MediaItem: 201 })), false);
  conflicts(entryCreate, create('entry2', 100, { type: 'TimelineEntry', fields: { Name: 'entry2', MediaItem: 200 } }), false);
});

test('ordering guards complete membership and all ordered entries without locking other timelines', () => {
  const order = mutationScope({ action: 'order', type: 'Timeline', targetId: 100, entries: [{ id: 300 }, { id: 301 }] }, { timeline: snapshot(100, 'Timeline'), members: [snapshot(300, 'TimelineEntry', 100), snapshot(301, 'TimelineEntry', 100)] });
  conflicts(order, create('entry', 100, { type: 'TimelineEntry', fields: { Name: 'entry', MediaItem: 200 } }));
  conflicts(order, remove(snapshot(300, 'TimelineEntry', 100, { MediaItem: 200 })));
  conflicts(order, update(301, { Notes: 'change' }, snapshot(301, 'TimelineEntry', 100)));
  conflicts(order, update(302, { Name: 'renamed' }, snapshot(302, 'TimelineEntry', 100)));
  conflicts(order, create('entry', 110, { type: 'TimelineEntry', fields: { Name: 'entry', MediaItem: 200 } }), false);
  conflicts(order, remove(snapshot(100, 'Timeline')));
});

test('ancestor rename/deletion conflicts with operations below that ancestor', () => {
  const entry = snapshot(300, 'TimelineEntry', 100, { MediaItem: 200 });
  conflicts(update(300, { Notes: 'change' }, entry), remove(snapshot(100, 'Timeline')));
  conflicts(update(300, { Notes: 'change' }, entry), update(100, { Name: 'renamed' }, snapshot(100, 'Timeline')));
  const nested = mutationScope({ action: 'update', type: 'MediaItem', targetId: 200, fields: { Title: 'change' } }, { snapshot: snapshot(200, 'MediaItem', 20), ancestors: [10, snapshot(20, 'Folder')] });
  conflicts(nested, update(10, { Name: 'ancestor' }));
  conflicts(nested, update(11, { Name: 'unrelated' }), false);
});

test('timeline deletion includes captured child and managed image footprints', () => {
  const deletion = mutationScope({ action: 'delete', type: 'Timeline', targetId: 100, entries: [{ id: 300 }], managed: [{ id: 102 }] }, { snapshot: snapshot(100, 'Timeline'), members: [snapshot(300, 'TimelineEntry', 100, { MediaItem: 200 })] });
  conflicts(deletion, update(300)); conflicts(deletion, scope(['node:102', 'read']));
  conflicts(deletion, remove(snapshot(200))); conflicts(deletion, update(999), false);
});

test('presentation reads approved sources and set, and fences owner selection changes', () => {
  const presentation = mutationScope({ action: 'cover-presentation', type: 'Timeline', targetId: 100, setId: 102, presentation: { generationId: generationA, sourceStamps: [{ id: 200, stamp: 'hash' }] } }, { snapshot: snapshot(100, 'Timeline') });
  conflicts(presentation, draft()); conflicts(presentation, update(200)); conflicts(presentation, update(999), false);
  const clear = mutationScope({ action: 'cover-presentation', type: 'Timeline', targetId: 100, setId: null, presentation: {} }, { snapshot: snapshot(100, 'Timeline') });
  assert.equal(clear.resources.some(resource => resource.key === 'project'), false);
});

test('scope validation rejects unknown shapes, resource keys, modes and excessive bounds', () => {
  const bad = [null, {}, { ...scope(['node:1', 'read']), version: 3 }, scope(['unknown:1', 'read']), scope(['node:01', 'read']), scope(['node:1', 'execute']), scope(['project', 'read']), scope(['name:1:UPPER', 'write']), scope(['name:1:' + 'a'.repeat(2048), 'write']), scope(['image-generation:1:unsafe', 'write']), { version: 1, resources: Array.from({ length: 60001 }, () => ({ key: 'node:1', mode: 'read' })) }];
  for (const value of bad) {
    assert.throws(() => validateScope(value), TypeError); conflicts(value, update(20));
    assert.deepEqual(mergeScopes([update(20), value]), scope(['project', 'write']));
    assert.equal(scopeContains(value, update(20)), false);
  }
  conflicts(scope(['project', 'write']), update(20));
  assert.deepEqual(mutationScope({ action: 'unrecognized', targetId: 20 }), scope(['project', 'write']));
  assert.deepEqual(mutationScope({ action: 'update', type: 'MediaItem', targetId: 0 }), scope(['project', 'write']));
  assert.deepEqual(mutationScope({ action: 'image-draft', targetId: 20 }, { root: { Id: 'not-an-id' } }), scope(['project', 'write']));
});

test('validation and merging are deterministic and scope containment never weakens guards', () => {
  const input = scope(['node:2', 'read'], ['node:1', 'change'], ['node:2', 'read']);
  assert.deepEqual(validateScope(input), scope(['node:1', 'change'], ['node:2', 'read']));
  assert.equal(input.resources.length, 3);
  assert.equal(scopeContains(scope(['node:1', 'write']), scope(['node:1', 'read'])), true);
  assert.equal(scopeContains(scope(['node:1', 'read']), scope(['node:1', 'change'])), false);
  assert.equal(scopeContains(scope(['project', 'write']), update(20)), true);
  assert.equal(scopeContains(update(20), scope(['project', 'write'])), false);
});

test('historical pre-journal image job mappings remain owner-scoped without generation/set metadata', () => {
  for (const action of ['image-draft','image-variant','image-seal','image-delete']) {
    const historical=mutationScope({action,targetId:100},{},{legacy:true});
    assert.equal(historical.resources.some(row=>row.key==='project'),false,action);
    conflicts(historical,draft(100)); conflicts(historical,draft(999,generationA,{Id:1000},[200]),false);
  }
});

test('variant authorization and original stamp reads conflict with source changes while unrelated sources stay writable', () => {
  const variant=mutationScope({action:'image-variant',targetId:100,setId:102},{owner:snapshot(100,'Timeline'),root:{Id:101},manifest:{generationId:generationA,sourceIds:[200]}});
  conflicts(variant,update(200)); conflicts(variant,remove(snapshot(200))); conflicts(variant,update(201),false);
});

test('intentional read-only coordination has no write conflicts and is still validated', () => {
  assert.deepEqual(validateScope(scope()),scope());
  conflicts(scope(),update(20),false); conflicts(scope(),scope(['project','write']),false);
  assert.equal(scopeContains(update(20),scope()),true);
});

const projectPath = '/Root/TimelineTheories';
const ownerRevision = 'sha256:' + 'a'.repeat(64);
const manifestHash = 'b'.repeat(64);
const imageManifest = (ownerId = 100, generationId = generationA) => ({
  schemaVersion: 1, kind: 'timeline-composite', projectPath, ownerId, generationId,
  sourceIds: [200], sourceStamps: [{ id: 200, stamp: 'c'.repeat(64) }],
  recipe: { template: 'poster-strip-v1', sourceIds: [200] }, variants: [],
});
const imageSnapshot = (ownerId = 100) => snapshot(ownerId, 'Timeline', 10, { Path: `${projectPath}/Timelines/item-${ownerId}`, revision: ownerRevision });
function stagedInput(generationId = generationA) {
  return { payload: { action: 'image-draft', targetId: 100, generationId, expectedRevision: ownerRevision, manifest: imageManifest(100, generationId) }, before: { owner: imageSnapshot(), root: null } };
}
function currentDraft(generationId = generationA, extra = {}) {
  const { payload, before } = stagedInput(generationId);
  return currentMutationScope({ ...payload, ...extra }, before);
}
function stagedVariant(generationId = generationA, setId = 102, action = 'image-variant') {
  const variant = { name: 'w1', width: 1, height: 1, mimeType: 'image/png', byteLength: 20, sha256: 'd'.repeat(64) };
  const payload = { action, targetId: 100, setId, manifestHash,
    ...(action === 'image-seal' ? { variants: [{ id: 103, ...variant }] } : { variant }) };
  const owner = imageSnapshot();
  const before = { owner, root: { Id: 101, Path: owner.Path + '/(images)' }, setId, manifest: imageManifest(100, generationId), sealed: false };
  return { payload, before };
}
function currentPresentation(generationId = generationB, setId = 112) {
  return currentMutationScope({ action: 'cover-presentation', type: 'Timeline', targetId: 100, expectedRevision: ownerRevision, setId,
    presentation: setId === null ? { setId: null } : { setId, generationId, manifestHash, sourceStamps: imageManifest().sourceStamps } },
  { snapshot: imageSnapshot(), root: { Id: 101, Path: imageSnapshot().Path + '/(images)' } });
}
const v2 = (...resources) => ({ ...scope(...resources), version: 2 });

test('historical v1 image derivation retains its exact conservative owner and source footprint', () => {
  const { payload, before } = stagedInput();
  delete before.root;
  assert.deepEqual(mutationScope(payload, before, { legacy: true }), scope(
    ['image-generation:100:' + generationA, 'write'], ['image-root:100', 'write'],
    ['node:100', 'write'], ['node:200', 'read'], ['subtree:10', 'read'], ['subtree:100', 'read']));
  assert.deepEqual(currentMutationScope(payload, before, { legacy: true }), v2(
    ['image-generation:100:' + generationA, 'write'], ['image-root:100', 'change'], ['subtree:10', 'read'], ['subtree:100', 'read']));
  assert.equal(Object.hasOwn(before, 'root'), false);
});

test('v2 additive staging coexists with another generation and independent selection', () => {
  const stage = currentDraft();
  conflicts(stage, currentDraft(generationB), false);
  conflicts(stage, currentPresentation(), false);
  assert.equal(stage.resources.some(resource => resource.key.startsWith('node:')), false);
  conflicts(stage, update(100, { Title: 'new title' }, imageSnapshot()), false);
  conflicts(stage, update(200), false);
  assert.deepEqual(currentDraft(generationA, { principal: 'alice', identity: 1 }), currentDraft(generationA, { principal: 'bob', identity: 2 }));
});

test('v2 legacy storage stays fenced against a potentially delayed canonical create', () => {
  const original = stagedInput(); delete original.before.root;
  const creator = currentMutationScope(original.payload, original.before, { legacy: true });
  for (const action of ['image-draft', 'image-variant', 'image-seal']) {
    const { payload, before } = action === 'image-draft' ? stagedInput(generationB) : stagedVariant(generationB, 112, action);
    for (const root of [{ Id: 101 }, { Id: 101, Path: before.owner.Path + '/_images' }, { Id: 101, Path: imageSnapshot(999).Path + '/(images)' }]) {
      const legacy = currentMutationScope(payload, { ...before, root });
      assert.ok(legacy.resources.some(resource => resource.key === 'image-root:100' && resource.mode === 'read'));
      conflicts(creator, legacy);
    }
    const canonical = currentMutationScope(payload, { ...before, root: { Id: 101, Path: before.owner.Path + '/(images)' } });
    conflicts(creator, canonical, false);
  }
  assert.equal(Object.hasOwn(original.before, 'root'), false, 'the historical creator snapshot stays unchanged');
});

test('v2 activation needs an exact canonical root binding before it may commute with a delayed creator', () => {
  const original = stagedInput(); delete original.before.root;
  const creator = currentMutationScope(original.payload, original.before, { legacy: true });
  const payload = { action: 'cover-presentation', type: 'Timeline', targetId: 100, expectedRevision: ownerRevision, setId: 112,
    presentation: { setId: 112, generationId: generationB, manifestHash, sourceStamps: imageManifest().sourceStamps } };
  const owner = imageSnapshot(), canonical = { Id: 101, Path: owner.Path + '/(images)' };
  for (const root of [undefined, null, { Id: 101 }, { Id: 101, Path: owner.Path + '/_images' },
    { ...canonical, Id: 0 }, { ...canonical, Path: imageSnapshot(999).Path + '/(images)' }]) {
    const selected = currentMutationScope(payload, { snapshot: owner, ...(root === undefined ? {} : { root }) });
    assert.ok(selected.resources.some(resource => resource.key === 'image-root:100' && resource.mode === 'read'));
    conflicts(creator, selected);
  }
  conflicts(creator, currentMutationScope(payload, { snapshot: owner, root: canonical }), false);
});

test('v2 generation UUID and set ID aliases fence variant, seal and deletion of that generation', () => {
  for (const action of ['image-variant', 'image-seal']) {
    const { payload, before } = stagedVariant(generationA, 102, action);
    const staged = currentMutationScope(payload, before);
    conflicts(currentDraft(), staged);
    conflicts(currentDraft(generationB), staged, false);
    conflicts(currentPresentation(generationA, 102), staged);
    conflicts(currentPresentation(), staged, false);
    assert.ok(staged.resources.some(resource => resource.key === 'image-generation:100:102' && resource.mode === 'write'));
    assert.equal(staged.resources.some(resource => resource.key.startsWith('node:')), false);
    const deletion = mutationScope({ action: 'image-delete', targetId: 100, setId: 102 }, before);
    conflicts(staged, deletion);
  }
});

test('v2 staging keeps owner and ancestor deletion/rename guards without source read fences', () => {
  const { payload, before } = stagedInput();
  before.ancestors = [2];
  const stage = currentMutationScope(payload, before);
  conflicts(stage, remove(imageSnapshot()));
  conflicts(stage, update(100, { Name: 'renamed' }, imageSnapshot()));
  conflicts(stage, remove(snapshot(2, 'Timeline')));
  conflicts(stage, update(2, { Name: 'ancestor' }, snapshot(2, 'Timeline')));
  conflicts(stage, remove(snapshot(200)), false);
  conflicts(stage, remove(snapshot(999)), false);
});

test('v2 selection retains owner/source reads and exclusively fences activations and clearing', () => {
  const selected = currentPresentation();
  assert.ok(selected.resources.some(resource => resource.key === 'image-selection:100' && resource.mode === 'write'));
  assert.ok(selected.resources.some(resource => resource.key === 'node:100' && resource.mode === 'read'));
  assert.ok(selected.resources.some(resource => resource.key === 'image-root:100' && resource.mode === 'change'));
  conflicts(selected, currentPresentation(generationA, 102));
  conflicts(selected, currentPresentation(undefined, null));
  conflicts(selected, update(100, { Title: 'changed' }, imageSnapshot()));
  conflicts(selected, update(200));
  conflicts(selected, remove(snapshot(200)));
  conflicts(selected, remove(imageSnapshot()));
  conflicts(selected, update(100, { Name: 'renamed' }, imageSnapshot()));
  conflicts(selected, update(999), false);
  conflicts(selected, v2(['image-root:100', 'write']));
});

test('v2 does not refine missing or malformed generation bindings and pre-journal mappings', () => {
  const original = stagedInput();
  const cases = [
    [{ action: 'image-draft', targetId: 100 }, {}],
    [original.payload, {}],
    [{ ...original.payload, generationId: generationB }, original.before],
    [{ ...original.payload, expectedRevision: 'unknown' }, original.before],
    [{ ...original.payload, manifest: { ...original.payload.manifest, ownerId: 999 } }, original.before],
    [{ ...original.payload, manifest: { ...original.payload.manifest, recipe: { template: 'foreign', sourceIds: [200] } } }, original.before],
    [{ ...original.payload, manifest: { ...original.payload.manifest, sourceStamps: [{ id: 201, stamp: 'c'.repeat(64) }] } }, original.before],
    [original.payload, { ...original.before, owner: imageSnapshot(999) }],
    [original.payload, { ...original.before, root: { Id: 'not-an-id' } }],
    [original.payload, { ...original.before, manifest: imageManifest(100, generationB) }],
  ];
  const { payload, before } = stagedVariant();
  cases.push([payload, {}], [payload, { ...before, setId: 999 }], [payload, { ...before, sealed: true }],
    [{ ...payload, manifestHash: 'invalid' }, before], [{ ...payload, variant: undefined }, before],
    [payload, { ...before, manifest: { generationId: generationA } }]);
  for (const [candidate, snapshot] of cases) assert.deepEqual(currentMutationScope(candidate, snapshot, { legacy: true }), v2(['project', 'write']));
  assert.deepEqual(currentMutationScope(null), v2(['project', 'write']));
  assert.deepEqual(currentMutationScope({ action: 'unknown', targetId: 100 }), v2(['project', 'write']));
  assert.deepEqual(original, stagedInput(), 'scope derivation cannot mutate the approved payload or captured state');
});

test('v2 activation refuses unverifiable set, generation, source and owner bindings', () => {
  const payload = { action: 'cover-presentation', type: 'Timeline', targetId: 100, expectedRevision: ownerRevision, setId: 112,
    presentation: { setId: 112, generationId: generationB, manifestHash, sourceStamps: imageManifest().sourceStamps } };
  const before = { snapshot: imageSnapshot() };
  const cases = [{ ...payload, presentation: { ...payload.presentation, setId: 113 } },
    { ...payload, presentation: { ...payload.presentation, generationId: 'unknown' } },
    { ...payload, presentation: { ...payload.presentation, sourceStamps: [{ id: 200, stamp: 'unknown' }] } },
    { ...payload, presentation: { ...payload.presentation, sourceStamps: [] } },
    { ...payload, setId: null, presentation: { setId: null, generationId: generationB } }];
  for (const candidate of cases) assert.deepEqual(currentMutationScope(candidate, before), v2(['project', 'write']));
  assert.deepEqual(currentMutationScope(payload, { snapshot: imageSnapshot(999) }), v2(['project', 'write']));
});

test('mixed v1 and v2 validation, conflict, containment and merge preserve logical resources', () => {
  assert.deepEqual(validateScope(v2(['node:2', 'read'], ['node:1', 'change'])), v2(['node:1', 'change'], ['node:2', 'read']));
  assert.throws(() => validateScope(scope(['image-selection:100', 'write'])), TypeError);
  assert.deepEqual(validateScope(v2(['image-selection:100', 'write'])), v2(['image-selection:100', 'write']));
  assert.throws(() => validateScope(v2(['unknown:100', 'write'])), TypeError);
  conflicts(scope(['node:1', 'read']), v2(['node:1', 'read']), false);
  conflicts(scope(['node:1', 'write']), v2(['node:1', 'read']));
  assert.equal(scopeContains(scope(['node:1', 'write']), v2(['node:1', 'read'])), true);
  assert.equal(scopeContains(v2(['node:1', 'write']), scope(['node:1', 'read'])), true);
  assert.equal(scopeContains(scope(['node:1', 'write']), v2(['image-selection:1', 'write'])), false);
  assert.equal(scopeContains(scope(['project', 'write']), currentPresentation()), true);
  assert.deepEqual(mergeScopes([scope(['node:1', 'read']), v2(['node:1', 'change'])]), v2(['node:1', 'write']));
  assert.deepEqual(mergeScopes([scope(['node:1', 'read'])]), scope(['node:1', 'read']));
  for (const members of [[scope(['project', 'write']), currentDraft()], [currentDraft(), scope(['project', 'write'])], [null, currentDraft()], [currentDraft(), null]]) {
    assert.deepEqual(mergeScopes(members), v2(['project', 'write']));
  }
  const payload = { action: 'update', targetId: 20, type: 'MediaItem', fields: { Title: 'change' } };
  const before = { snapshot: snapshot(20) };
  assert.deepEqual(currentMutationScope(payload, before), { ...mutationScope(payload, before), version: 2 });
});
