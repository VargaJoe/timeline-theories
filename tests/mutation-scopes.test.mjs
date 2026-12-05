import test from 'node:test';
import assert from 'node:assert/strict';
import { mutationScope, mergeScopes, scopesConflict, validateScope, scopeContains } from '../client/api/mutation-scopes.mjs';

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
  const bad = [null, {}, { ...scope(['node:1', 'read']), version: 2 }, scope(['unknown:1', 'read']), scope(['node:01', 'read']), scope(['node:1', 'execute']), scope(['project', 'read']), scope(['name:1:UPPER', 'write']), scope(['name:1:' + 'a'.repeat(2048), 'write']), scope(['image-generation:1:unsafe', 'write']), { version: 1, resources: Array.from({ length: 60001 }, () => ({ key: 'node:1', mode: 'read' })) }];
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
