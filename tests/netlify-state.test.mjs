import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash, createDecipheriv } from 'node:crypto';
import { startBlobFixture } from './helpers/netlify-blobs-fixture.mjs';
import { Store, appBinding, hash, stableJson } from '../client/api/store.mjs';
import { Coordinator } from '../client/api/coordinator.mjs';
import { MutationJournal } from '../client/api/journal.mjs';
import { DomainError } from '../client/domain/content.mjs';
import { mutationScope } from '../client/api/mutation-scopes.mjs';

// Real SDK -> actual @netlify/blobs/server HTTP endpoint and temporary disk.
// This SDK emulator checks conditions before separate filesystem awaits. These
// ordered contention checks validate protocol and fail-closed app behavior, not
// simultaneous cloud CAS atomicity. Deployment Preview supplies that last gate.
let fixture;
before(async () => { fixture = await startBlobFixture(); });
after(async () => { await fixture?.close(); });
function config(extra = {}) {
  return { repositoryUrl: 'https://fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: '/Root/' + randomUUID(), blobOptions: fixture.blobOptions, ...extra };
}
const rejectsCode = (promise, code) => assert.rejects(promise, error => error.code === code);
const owner = (extra = {}) => ({ requestId: randomUUID(), identity: 42, principal: 'session:42:fixture', ...extra });
function payload(extra = {}) { const value = { operationId: randomUUID(), action: 'update', targetId: 10, type: 'MediaItem', fields: { Title: 'Approved' }, ...extra }; return { ...value, requestHash: hash(value) }; }
const beforeSnapshot = { snapshot: { Id: 10, Type: 'MediaItem', Title: 'Before', revision: 'before' } };

test('actual SDK HTTP onlyIfNew and stale onlyIfMatch conditions reject overwrites', async () => {
  const store = new Store(config());
  const first = await store.blobs.setJSON(store.prefix + 'probe', { version: 1 }, { onlyIfNew: true });
  assert.equal(first.modified, true); assert.ok(first.etag);
  assert.equal((await store.blobs.setJSON(store.prefix + 'probe', { version: 2 }, { onlyIfNew: true })).modified, false);
  const fetched = await store.blobs.getWithMetadata(store.prefix + 'probe', { type: 'json', consistency: 'strong' });
  assert.deepEqual(fetched.data, { version: 1 });
  assert.equal((await store.blobs.setJSON(store.prefix + 'probe', { version: 2 }, { onlyIfMatch: fetched.etag })).modified, true);
  assert.equal((await store.blobs.setJSON(store.prefix + 'probe', { version: 3 }, { onlyIfMatch: first.etag })).modified, false);
});

test('token-bound encrypted grants survive independent objects and fresh revocation', async () => {
  const cfg = config(), first = new Store(cfg), restarted = new Store(cfg);
  const grant = await first.issue({ id: randomUUID(), identity: 42, binding: appBinding(cfg), scopes: ['content:read'], credential: { mode: 'Bearer', value: 'private-backend-token' }, expires: Date.now() + 60000 });
  const row = (await first.read(`grants/${hash(grant.token)}`)).data;
  assert.equal(stableJson(row).includes('private-backend-token'), false);
  assert.equal(stableJson(row).includes(grant.token), false);
  assert.deepEqual((await restarted.grant(grant.token)).credential, { mode: 'Bearer', value: 'private-backend-token' });
  assert.equal(await restarted.active(grant.id), true);
  assert.equal(await first.revoke(grant.id, 99), 0);
  assert.equal(await first.revoke(grant.id, 42), 1);
  assert.equal(await restarted.revoke(grant.id, 42), 1);
  assert.equal(await restarted.active(grant.id), false);
  await rejectsCode(restarted.grant(grant.token), 'invalid_credential');
  await rejectsCode(restarted.grant('tta_invalid'), 'invalid_credential');
  await rejectsCode(restarted.revoke('../escape', 42), 'invalid_id');
});

test('grant token_hash cannot decrypt and identity/binding/scopes/expiry are authenticated', async () => {
  const cfg = config(), store = new Store(cfg);
  const grant = await store.issue({ id: randomUUID(), identity: 42, binding: appBinding(cfg), scopes: ['content:read'], credential: { mode: 'ApiKey', value: 'backend-api-key' }, expires: Date.now() + 60000 });
  const key = `grants/${hash(grant.token)}`, original = (await store.read(key)).data;
  const bytes = Buffer.from(original.credential, 'base64');
  const wrongKey = createHash('sha256').update('timeline-theories/grant-credential/aes-256-gcm/v1\0').update(original.token_hash).digest();
  const decipher = createDecipheriv('aes-256-gcm', wrongKey, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(stableJson({ id: original.id, token_hash: original.token_hash, identity: original.identity, binding: original.binding, scopes: original.scopes, expires: original.expires })));
  decipher.setAuthTag(bytes.subarray(12, 28));
  assert.throws(() => { decipher.update(bytes.subarray(28)); decipher.final(); });
  for (const change of [{ id: randomUUID() }, { identity: 99 }, { binding: hash('another') }, { scopes: ['media:write'] }, { expires: original.expires + 60000 }]) {
    const current = await store.read(key);
    assert.equal((await store.blobs.setJSON(store.prefix + key, { ...original, ...change }, { onlyIfMatch: current.etag })).modified, true);
    await rejectsCode(store.grant(grant.token), 'invalid_credential');
  }
});

test('immutable plan/reservation/receipts bind original principal and backend recovery identity', async () => {
  const cfg = config(), first = new Store(cfg), restarted = new Store(cfg);
  const grant = await first.issue({ id: randomUUID(), identity: 42, binding: appBinding(cfg), scopes: ['media:write'], credential: { mode: 'Bearer', value: 'backend' }, expires: Date.now() + 60000 });
  const principal = `grant:${grant.id}`, plan = { id: randomUUID(), principal, requestHash: hash('approved-plan'), expires: Date.now() + 1000, steps: [] };
  await first.savePlan(plan); assert.deepEqual(await restarted.plan(plan.id, principal), plan);
  await rejectsCode(restarted.plan(plan.id, 'session:42:other'), 'plan_unavailable');
  await rejectsCode(first.savePlan({ ...plan, expires: plan.expires + 1 }), 'plan_conflict');
  await first.revoke(grant.id, 42);
  assert.deepEqual(await restarted.recoveryPlan(plan.id, 42), plan);
  await rejectsCode(restarted.recoveryPlan(plan.id, 99), 'plan_unavailable');
  assert.equal(await first.reserve(principal, 'same-request', plan), null);
  await rejectsCode(restarted.reserve(principal, 'same-request', { ...plan, id: randomUUID() }), 'idempotency_conflict');
  const result = { ok: true, completed: [{ id: 10 }] };
  await first.finish(principal, 'same-request', result);
  assert.deepEqual(await restarted.reserve(principal, 'same-request', plan), result);
  await rejectsCode(first.finish(principal, 'same-request', { ok: false }), 'idempotency_conflict');
  await first.audit(principal, 'apply', 'completed', [10]);
  const audits = await first.blobs.list({ prefix: first.prefix + 'audit/' }); assert.equal(audits.blobs.length, 1);
});

test('durable pending fence precedes dispatch and immutable receipts precede fence removal', async () => {
  const cfg = config(), store = new Store(cfg), restarted = new Store(cfg), principal = 'session:42:fixture', command = payload();
  assert.equal((await store.prepareMutation(principal, command, beforeSnapshot)).created, true);
  assert.equal((await restarted.prepareMutation(principal, command, beforeSnapshot)).created, false);
  assert.equal((await restarted.pendingMutations()).length, 1);
  const blocked = payload();
  await assert.rejects(restarted.prepareMutation('session:99:other', blocked, beforeSnapshot), error => {
    assert.equal(error.code, 'pending_recovery_required'); assert.deepEqual(error.details, { blockedBeforeWrite: true }); return true;
  });
  assert.equal(await restarted.mutationRow('session:99:other', blocked.operationId), null);
  await rejectsCode(restarted.prepareMutation(principal, payload(), beforeSnapshot), 'pending_recovery_required');
  const result = { id: 10, revision: 'after' };
  await restarted.completeMutation(principal, command, result);
  assert.deepEqual(await store.pendingMutations(), []);
  assert.deepEqual(JSON.parse((await store.mutationRow(principal, command.operationId)).result), result);
  await rejectsCode(store.prepareMutation(principal, { ...command, requestHash: hash('changed') }, beforeSnapshot), 'idempotency_conflict');
  const partial = payload(); await store.prepareMutation(principal, partial, beforeSnapshot);
  await store.partialMutation(principal, partial, { ok: false, completed: [{ id: 10 }] });
  assert.equal((await restarted.mutationRow(principal, partial.operationId)).state, 'partial');
});

test('global recovery rejection identifies only an absent single current operation and preserves the older fence', async () => {
  const store = new Store(config()), principal = 'session:42:current', journal = new MutationJournal(store, principal, {}), previous = payload(), completed = payload();
  await store.prepareMutation(principal, completed, beforeSnapshot);
  await store.completeMutation(principal, completed, { id: 10, revision: 'after' });
  await store.prepareMutation('session:99:private-original', previous, beforeSnapshot);
  const before = await store.pendingMutations(), absent = randomUUID();
  await assert.rejects(journal.assertRecoveryBoundary([absent]), error => {
    assert.equal(error.code, 'pending_recovery_required'); assert.deepEqual(error.details, { blockedBeforeWrite: true }); return true;
  });
  for (const ids of [[completed.operationId], [absent, randomUUID()]]) await assert.rejects(journal.assertRecoveryBoundary(ids), error => {
    assert.equal(error.code, 'pending_recovery_required'); assert.equal(error.details, undefined); return true;
  });
  assert.deepEqual(await store.pendingMutations(), before);
  assert.equal(await store.mutationRow(principal, absent), null);
});

test('interrupted receipt archive retains a recoverable pending fence and never redispatches', async () => {
  let interrupt = false;
  const cfg = config(), interrupted = new Store({ ...cfg, blobOptions: { ...cfg.blobOptions, fetch: async (url, options) => {
    if (interrupt && String(url).includes('/pending-mutations') && options?.method?.toLowerCase() === 'put') throw new Error('simulated invocation termination before fence cleanup');
    return fetch(url, options);
  } } });
  const principal = 'session:42:fixture', command = payload();
  await interrupted.prepareMutation(principal, command, beforeSnapshot);
  interrupt = true;
  await assert.rejects(interrupted.completeMutation(principal, command, { id: 10, revision: 'after' }), /simulated invocation/);
  const restarted = new Store(cfg);
  assert.equal((await restarted.pendingMutations()).length, 1);
  assert.equal((await restarted.mutationRow(principal, command.operationId)).state, 'completed');
  let dispatched = 0;
  const journal = new MutationJournal(restarted, principal, { write: async () => { dispatched++; } });
  assert.equal(await journal.isPending(command), true);
  assert.equal((await journal.mutation(command)).replayed, true);
  assert.equal(dispatched, 0); assert.deepEqual(await restarted.pendingMutations(), []);
  assert.equal(await journal.isPending(command), false);
});

test('uncertain native update recovery checks postconditions and never repeats dispatch', async () => {
  const cfg = config(), store = new Store(cfg), principal = 'session:42:fixture', command = payload();
  let writes = 0, current = beforeSnapshot.snapshot;
  const repo = { read: async () => current, write: async () => { writes++; throw new Error('transport outcome unknown'); } };
  const journal = new MutationJournal(store, principal, repo);
  await assert.rejects(journal.mutation(command), /transport outcome unknown/);
  assert.equal(await journal.isPending(command), true);
  const resumed = new MutationJournal(new Store(cfg), principal, repo);
  await rejectsCode(resumed.assertRecoveryBoundary([randomUUID()]), 'pending_recovery_required');
  await resumed.assertRecoveryBoundary([command.operationId]);
  await rejectsCode(resumed.mutation(command), 'uncertain_update'); assert.equal(writes, 1);
  current = { ...current, Title: 'Approved', revision: 'after' };
  const result = await resumed.mutation(command);
  assert.equal(result.result.reconciled, true); assert.equal(writes, 1);
  assert.deepEqual(await store.pendingMutations(), []);
});

test('native create/delete/order/cover recovery preserves action-specific postconditions', async () => {
  const cfg = config(), principal = 'session:42:fixture';
  const create = payload({ action: 'create', parentId: 1, type: 'MediaItem', fields: { Name: 'reserved', Title: 'Approved' } });
  const store = new Store(cfg);
  await store.prepareMutation(principal, create, { path: '/Root/reserved', parent: { Id: 1 } });
  const created = { Id: 10, ParentId: 1, Type: 'MediaItem', Name: 'reserved', Title: 'Approved', revision: 'created' };
  const createJournal = new MutationJournal(store, principal, { read: async () => created });
  assert.equal((await createJournal.receipt(create)).result.id, 10);
  const remove = payload({ action: 'delete' }); await store.prepareMutation(principal, remove, beforeSnapshot);
  const removeJournal = new MutationJournal(store, principal, { read: async () => { throw new DomainError('missing', 'missing', 404); } });
  assert.equal((await removeJournal.receipt(remove)).result.deleted, true);
  const order = payload({ action: 'order', entries: [{ id: 10, position: 1 }, { id: 11, position: 2 }] });
  await store.prepareMutation(principal, order, { members: [] });
  let members = [{ Id: 10, Position: 1, revision: 'a' }, { Id: 11, Position: 7, revision: 'b' }];
  const orderJournal = new MutationJournal(store, principal, { children: async () => members });
  await rejectsCode(orderJournal.receipt(order), 'partial_order_conflict');
  members = [{ Id: 10, Position: 1, revision: 'a' }, { Id: 11, Position: 2, revision: 'b' }];
  assert.equal((await orderJournal.receipt(order)).result.atomic, false);
  const bytes = Buffer.from('approved binary'), cover = payload({ action: 'cover', fields: {}, bytesBase64: bytes.toString('base64') });
  await store.prepareMutation(principal, cover, beforeSnapshot);
  let coverBytes = Buffer.from('wrong');
  const coverJournal = new MutationJournal(store, principal, { read: async () => ({ ...beforeSnapshot.snapshot, revision: 'after' }), coverBytes: async () => coverBytes });
  await rejectsCode(coverJournal.receipt(cover), 'uncertain_cover_conflict');
  coverBytes = bytes;
  assert.equal((await coverJournal.receipt(cover)).result.reconciled, true);
});

test('independent coordinators exclude held contenders and persist a released tombstone', async () => {
  const cfg = config(), first = new Coordinator(cfg), second = new Coordinator(cfg), options = owner({ planId: randomUUID(), jobId: randomUUID() });
  let finish, held;
  const acquired = new Promise(resolve => { held = resolve; });
  const active = first.run(async guard => { await guard.assertOwner(); held(); await new Promise(resolve => { finish = resolve; }); return 'finished'; }, options);
  await acquired;
  const inspected = await second.inspect(); assert.equal(inspected.state, 'held'); assert.equal(inspected.owner.requestId, options.requestId); assert.equal(inspected.owner.jobId, options.jobId);
  let dispatch = 0;
  await rejectsCode(second.run(async () => { dispatch++; }, owner()), 'coordinator_busy'); assert.equal(dispatch, 0);
  finish(); assert.equal(await active, 'finished');
  const released = await new Coordinator(cfg).inspect(); assert.equal(released.state, 'released'); assert.ok(released.etag); assert.notEqual(released.etag, inspected.etag);
  assert.equal(await second.run(async guard => { await guard.assertOwner(); return 'next'; }, owner()), 'next');
});

test('stopped-invocation recovery requires exact original identity and stale owners cannot release successors', async () => {
  const cfg = config(), first = new Coordinator(cfg), restarted = new Coordinator(cfg), options = owner({ planId: randomUUID(), jobId: randomUUID() });
  const stopped = await first.acquire(options);
  await rejectsCode(restarted.releaseAbandoned(options.requestId, 99), 'coordinator_owner_conflict');
  await rejectsCode(restarted.releaseAbandoned(randomUUID(), 42), 'coordinator_owner_conflict');
  await rejectsCode(restarted.run(async () => {}, owner({ waitMs: 10 })), 'coordinator_busy');
  assert.deepEqual(await restarted.releaseAbandoned(options.requestId, 42), { released: true, requestId: options.requestId, planId: options.planId, jobId: options.jobId });
  await rejectsCode(restarted.acquire(options), 'coordinator_request_reused');
  const successor = await restarted.acquire(owner());
  await rejectsCode(first.assertHeld(stopped), 'coordinator_owner_lost');
  await rejectsCode(first.releaseOwned(stopped), 'coordinator_owner_lost');
  await rejectsCode(first.releaseAbandoned(options.requestId, 42), 'coordinator_owner_conflict');
  assert.equal((await restarted.inspect()).owner.requestId, successor.requestId);
  await restarted.releaseOwned(successor);
});

test('application writer errors release only their own record and binding state fails closed', async () => {
  const cfg = config(), coordinator = new Coordinator(cfg);
  await assert.rejects(coordinator.run(async () => { throw new Error('expected action failure'); }, owner()), /expected action failure/);
  assert.equal((await coordinator.inspect()).state, 'released');
  const current = await coordinator.record();
  await coordinator.blobs.setJSON(coordinator.prefix + 'writer', { ...current.data, binding: hash('tampered') }, { onlyIfMatch: current.etag });
  await rejectsCode(coordinator.run(async () => {}, owner()), 'coordinator_binding_mismatch');
});

test('missing SDK ETags fail closed before any application dispatch', async () => {
  const cfg = config();
  const hiddenTags = { ...cfg.blobOptions, fetch: async (url, options) => {
    const response = await fetch(url, options);
    if (options?.method?.toLowerCase() === 'get' && !new Headers(options?.headers).get('accept')?.includes('signed-url')) {
      const headers = new Headers(response.headers); headers.delete('etag');
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  } };
  let dispatched = 0;
  const coordinator = new Coordinator({ ...cfg, blobOptions: hiddenTags });
  await rejectsCode(coordinator.run(async () => { dispatched++; }, owner()), 'coordinator_state_invalid');
  assert.equal(dispatched, 0);
  const plain = new Store(cfg), principal = 'session:42:fixture', command = payload();
  await plain.prepareMutation(principal, command, beforeSnapshot);
  const hidden = new Store({ ...cfg, blobOptions: hiddenTags });
  await rejectsCode(hidden.completeMutation(principal, command, { id: 10 }), 'state_invalid');
  assert.equal((await plain.pendingMutations()).length, 1);
});

test('independent held writers coexist across identities and releases preserve every other nonce', async () => {
  for (const otherIdentity of [42, 99]) {
    const cfg=config(), a=new Coordinator(cfg), b=new Coordinator(cfg);
    const p=payload(), q=payload({targetId:11});
    const scopeA=mutationScope(p,beforeSnapshot), scopeB=mutationScope(q,{snapshot:{...beforeSnapshot.snapshot,Id:11}});
    const first=await a.acquire(owner({scope:scopeA,operationId:p.operationId}));
    assert.equal((await a.record()).data.owner,null,'A v1 stop handler must never match a v2 held owner');
    const second=await b.acquire(owner({identity:otherIdentity,principal:`session:${otherIdentity}:other`,scope:scopeB,operationId:q.operationId}));
    assert.equal((await a.inspect()).owners.length,2);
    await a.assertHeld(first); await b.assertHeld(second);
    await rejectsCode(new Coordinator(cfg).acquire(owner({scope:scopeA})), 'coordinator_busy');
    await rejectsCode(b.releaseAbandoned(first.requestId,99),'coordinator_owner_conflict');
    await a.releaseAbandoned(first.requestId,42);
    assert.equal((await b.record()).data.owner,null,'A released owner tombstone must not shadow remaining holders');
    await b.assertHeld(second);
    assert.equal((await b.inspect({operationId:q.operationId})).owner.requestId,second.requestId);
    await rejectsCode(a.assertHeld(first),'coordinator_owner_lost');
    await b.releaseOwned(second); assert.equal((await a.inspect()).state,'released');
  }
});

test('multiple pending mutations admit disjoint targets but atomically reject overlapping writes regardless of identity', async () => {
  const cfg=config(), a=new Store(cfg), b=new Store(cfg), first=payload(), second=payload({targetId:11});
  await a.prepareMutation('session:42:first',first,beforeSnapshot);
  const original=await a.mutationRow('session:42:first',first.operationId);
  await b.prepareMutation('session:99:other',second,{snapshot:{...beforeSnapshot.snapshot,Id:11}});
  assert.equal((await a.pendingMutations()).length,2);
  for (const principal of ['session:42:renewed','session:99:other']) {
    await rejectsCode(b.prepareMutation(principal,payload(),beforeSnapshot),'pending_recovery_required');
    const journal=new MutationJournal(b,principal,{});
    await rejectsCode(journal.assertRecoveryBoundary([payload()],mutationScope(first,beforeSnapshot)),'pending_recovery_required');
  }
  assert.deepEqual(await a.mutationRow('session:42:first',first.operationId),original);
  await b.completeMutation('session:99:other',second,{id:11});
  assert.deepEqual(await a.pendingMutations(),[original]);
  await a.completeMutation('session:42:first',first,{id:10}); assert.deepEqual(await a.pendingMutations(),[]);
});

test('legacy held writer scope is derived without releasing it; independent admission retains original stop ownership', async () => {
  const cfg=config(), store=new Store(cfg), coordinator=new Coordinator(cfg), command=payload();
  await store.prepareMutation('session:42:legacy',command,beforeSnapshot);
  await store.updatePending(state=>{for(const row of Object.values(state.entries)) delete row.scope;return state;});
  const legacy=owner({principal:'session:42:legacy',operationId:command.operationId,nonce:randomUUID(),startedAt:new Date().toISOString()});
  await store.immutable(`writer-requests/${legacy.requestId}`,legacy);
  await store.blobs.setJSON(store.prefix+'writer',{binding:store.binding,state:'held',owner:legacy},{onlyIfNew:true});
  const saved=await store.pendingMutations();
  const independent=await coordinator.acquire(owner({identity:99,principal:'session:99:independent',scope:mutationScope(payload({targetId:11}),{snapshot:{Id:11,Type:'MediaItem'}})}));
  assert.equal((await coordinator.inspect({operationId:command.operationId})).state,'held');
  assert.deepEqual(await store.pendingMutations(),saved);
  await coordinator.assertHeld(independent);
  await coordinator.releaseAbandoned(legacy.requestId,42);
  await coordinator.assertHeld(independent);
  assert.deepEqual(await store.pendingMutations(),saved,'Releasing a stopped writer does not clear its uncertain native intent');
  await coordinator.releaseOwned(independent);
});

test('empty read-only coordination does not block a held writer or take its ownership', async () => {
  const cfg=config(), a=new Coordinator(cfg), held=await a.acquire(owner());
  await new Coordinator(cfg).run(async guard=>guard.assertOwner(),owner({scope:{version:1,resources:[]}}));
  await a.assertHeld(held); await a.releaseOwned(held);
});

test('malformed held legacy indexes never become an implicitly released owner', async () => {
  for (const extra of [{owner:null},{}, {owner:[]}]) {
    const cfg=config(), store=new Store(cfg), value={binding:store.binding,state:'held',...extra};
    await store.blobs.setJSON(store.prefix+'writer',value,{onlyIfNew:true});
    const coordinator=new Coordinator(cfg);
    await rejectsCode(coordinator.inspect(),'coordinator_state_invalid');
    await rejectsCode(coordinator.acquire(owner({scope:mutationScope(payload(),beforeSnapshot)})),'coordinator_state_invalid');
    assert.deepEqual((await store.read('writer')).data,value);
  }
});

test('legacy held plan derives captured ancestry from each prepared operation', async () => {
  const cfg=config(), store=new Store(cfg), coordinator=new Coordinator(cfg), principal='session:42:legacy-plan';
  const command=payload({targetId:300,type:'TimelineEntry'}), captured={snapshot:{Id:300,Type:'TimelineEntry',ParentId:100,Name:'entry',MediaItem:200}};
  await store.prepareMutation(principal,command,captured);
  const planId=randomUUID(); await store.savePlan({id:planId,principal,requestHash:hash('plan'),steps:[{payload:command}]});
  const legacy=owner({principal,planId,nonce:randomUUID(),startedAt:new Date().toISOString()});
  await store.immutable(`writer-requests/${legacy.requestId}`,legacy);
  await store.blobs.setJSON(store.prefix+'writer',{binding:store.binding,state:'held',owner:legacy},{onlyIfNew:true});
  const rename=mutationScope(payload({targetId:100,type:'Timeline',fields:{Name:'renamed'}}),{snapshot:{Id:100,Type:'Timeline',ParentId:2,Name:'before'}});
  await rejectsCode(coordinator.acquire(owner({identity:99,principal:'session:99:other',scope:rename})),'coordinator_busy');
  const unrelated=await coordinator.acquire(owner({scope:mutationScope(payload({targetId:999}),{snapshot:{Id:999,Type:'MediaItem'}})}));
  await coordinator.assertHeld(unrelated); await coordinator.releaseOwned(unrelated);
  assert.equal((await coordinator.inspect({planId})).owner.requestId,legacy.requestId);
});
