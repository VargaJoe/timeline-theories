import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/content.mjs';
import { Store, openAppState, assertUuid, stableJson, pendingMutationScope } from './store.mjs';
import { currentMutationScope as mutationScope, mergeScopes, scopesConflict, validateScope } from './mutation-scopes.mjs';

const globalScope = () => ({ version: 1, resources: [{ key: 'project', mode: 'write' }] });
const matches = (owner, query) => Object.entries(query).every(([key, value]) => owner?.[key] === value);
const publicOwner = owner => { if (!owner) return null; const { nonce, scope, ...value } = owner; void nonce; void scope; return value; };

/** A CAS index admits independent resource owners concurrently. Nonce, scope
 * and request binding remain immutable. Other owners cannot revoke a writer.
 * Legacy held invocations are retained, never timed out or implicitly released.
 * Native writers outside this application do not share these guarantees. */
export class Coordinator {
  constructor(config) { Object.assign(this, openAppState(config)); this.store = new Store(config); }
  async record() { return this.blobs.getWithMetadata(this.prefix + 'writer', { type: 'json', consistency: 'strong' }); }
  checkBinding(value) {
    if (value.binding !== this.binding) throw new DomainError('coordinator_binding_mismatch', 'This writer belongs to a different repository/auth/project.', 503);
    if (!['held', 'released'].includes(value.state)) throw new DomainError('coordinator_state_invalid', 'The shared writer state is invalid.', 503);
    if (value.owners === undefined && value.state === 'held' && (!value.owner || typeof value.owner !== 'object' || Array.isArray(value.owner)))
      throw new DomainError('coordinator_state_invalid', 'The original held writer binding is unavailable.', 503);
    if (value.owners !== undefined && (!value.owners || typeof value.owners !== 'object' || Array.isArray(value.owners)
      || (Object.keys(value.owners).length > 0) !== (value.state === 'held'))) throw new DomainError('coordinator_state_invalid', 'The scoped writer index is invalid.', 503);
  }
  owners(value) {
    this.checkBinding(value);
    const owners = value.owners ?? (value.state === 'held' && value.owner ? { [value.owner.requestId]: value.owner } : {});
    for (const [id, owner] of Object.entries(owners)) {
      assertUuid(id, 'Held request ID'); assertUuid(owner.nonce, 'Held writer nonce');
      if (id !== owner.requestId || !Number.isSafeInteger(owner.identity) || owner.identity < 1 || typeof owner.principal !== 'string' || !owner.principal)
        throw new DomainError('coordinator_state_invalid', 'The held invocation binding is invalid.', 503);
      if (owner.scope !== undefined) validateScope(owner.scope);
    }
    return owners;
  }
  async inspect(query = {}) {
    const record = await this.record();
    if (!record) return { state: 'released', owner: null };
    const active = Object.values(this.owners(record.data)).filter(owner => matches(owner, query));
    const owner = active.length === 1 ? active[0] : active.length ? null : matches(record.data.owner, query) ? record.data.owner : null;
    return { state: active.length ? 'held' : 'released', owner: publicOwner(owner), etag: record.etag,
      ...(active.length > 1 ? { owners: active.map(publicOwner) } : {}) };
  }
  async legacyScope(owner) {
    if (owner.scope?.version === 2) return validateScope(owner.scope);
    // Historical records prove provenance, not stop. Derive only affected
    // resources, without borrowing the current caller's identity or ACL.
    const registered = (await this.store.read(`writer-requests/${owner.requestId}`))?.data;
    if (!registered || ['requestId', 'identity', 'principal', 'nonce', 'operationId', 'planId'].some(key => registered[key] !== owner[key])) return owner.scope ? validateScope(owner.scope) : globalScope();
    if (owner.operationId) {
      const row = await this.store.mutationRow(owner.principal, owner.operationId);
      if (row) return pendingMutationScope(row);
      const mapping = (await this.store.read(`image-job-operations/${owner.operationId}`))?.data;
      if (mapping?.principal === owner.principal && mapping.identity === owner.identity && mapping.image?.operationId === owner.operationId)
        return mutationScope(mapping.image, {}, { legacy: true });
    }
    if (owner.planId) {
      const plan = (await this.store.read(`plans/${owner.planId}`))?.data;
      if (plan?.principal === owner.principal && Array.isArray(plan.steps)) {
        const scopes=[];
        for (const step of plan.steps) {
          const row=await this.store.mutationRow(owner.principal,step.payload.operationId);
          scopes.push(row ? pendingMutationScope(row) : mutationScope(step.payload,{}, {legacy:true}));
        }
        return mergeScopes(scopes);
      }
    }
    return owner.scope ? validateScope(owner.scope) : globalScope();
  }
  async acquire(options) {
    const { requestId, identity, principal, planId, jobId, operationId, waitMs = 0 } = options;
    assertUuid(requestId, 'Request ID');
    if (!Number.isSafeInteger(identity) || identity < 1 || typeof principal !== 'string' || !principal || principal.length > 256 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 5000) throw new DomainError('invalid_writer_owner', 'Writer requires an authenticated identity, principal and bounded wait.');
    for (const [label, value] of Object.entries({ planId, jobId, operationId })) if (value !== undefined) assertUuid(value, label);
    const scope = validateScope(options.scope ?? globalScope()), deadline = Date.now() + waitMs;
    const owner = { requestId, identity, principal, nonce: randomUUID(), startedAt: new Date().toISOString(), scope,
      ...(planId ? { planId } : {}), ...(jobId ? { jobId } : {}), ...(operationId ? { operationId } : {}) };
    const registered = await this.blobs.setJSON(this.prefix + `writer-requests/${requestId}`, owner, { onlyIfNew: true });
    if (!registered.modified) throw new DomainError('coordinator_request_reused', 'A writer invocation UUID cannot be reused. Retry with a fresh invocation request ID.', 409);
    for (let attempt = 0; attempt < 200; attempt++) {
      let record = await this.record();
      if (!record) {
        await this.blobs.setJSON(this.prefix + 'writer', { binding: this.binding, state: 'released', owner: null, owners: {}, transition: randomUUID() }, { onlyIfNew: true });
        record = await this.record();
      }
      if (!record?.etag) throw new DomainError('coordinator_state_invalid', 'Shared writer ETag is unavailable.', 503);
      const owners = { ...this.owners(record.data) }; let conflict = false;
      for (const [id, held] of Object.entries(owners)) {
        const heldScope = await this.legacyScope(held);
        if (scopesConflict(scope, heldScope)) { conflict = true; break; }
        // The effective v2 footprint is for comparison only. An older holder's
        // original raw scope/nonce must survive for its exact guard/release.
      }
      if (!conflict) {
        // A pre-deploy v1 stop handler only understands top-level owner. Keep
        // that slot empty while v2 resources are held, so it cannot release
        // one holder by overwriting the entire scoped index.
        const result = await this.blobs.setJSON(this.prefix + 'writer', { binding: this.binding, state: 'held', owner: null, owners: { ...owners, [requestId]: owner }, transition: randomUUID() }, { onlyIfMatch: record.etag });
        if (result.modified) {
          if (!result.etag) throw new DomainError('coordinator_state_invalid', 'Acquired writer ETag is unavailable.', 503);
          return { ...owner, etag: result.etag };
        }
        continue;
      }
      if (Date.now() >= deadline) throw new DomainError('coordinator_busy', 'A conflicting application writer is held. Retry the saved operation; stopped invocations require exact original-owner recovery.', 409);
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))));
    }
    throw new DomainError('coordinator_state_busy', 'The writer index changed repeatedly; retry the same saved operation.', 503);
  }
  async assertHeld(owner) {
    const record = await this.record(), held = record && this.owners(record.data)[owner.requestId];
    if (!held || held.nonce !== owner.nonce || held.identity !== owner.identity || held.principal !== owner.principal
      || stableJson(held.scope) !== stableJson(owner.scope)) throw new DomainError('coordinator_owner_lost', 'This invocation no longer owns its resources; no new backend write may be dispatched.', 409);
    return record;
  }
  async release(owner, { stopped = false } = {}) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const record = await this.record(), owners = record && { ...this.owners(record.data) }, held = owners?.[owner.requestId];
      if (!record?.etag || !held || held.identity !== owner.identity || !stopped && (held.nonce !== owner.nonce || stableJson(held.scope) !== stableJson(owner.scope)))
        throw new DomainError(stopped ? 'coordinator_owner_conflict' : 'coordinator_owner_lost', 'The exact held invocation is unavailable or changed.', 409);
      delete owners[owner.requestId];
      const remaining=Object.keys(owners).length;
      const result = await this.blobs.setJSON(this.prefix + 'writer', { binding: this.binding, state: remaining ? 'held' : 'released', owner: remaining ? null : held, owners, transition: randomUUID(), releasedAt: new Date().toISOString(), ...(stopped ? { stoppedInvocationConfirmed: true } : {}) }, { onlyIfMatch: record.etag });
      if (result.modified) return held;
    }
    throw new DomainError('coordinator_state_busy', 'The writer index changed repeatedly; the original invocation was preserved.', 503);
  }
  async releaseOwned(owner) { return this.release(owner); }
  async run(action, options = {}) {
    const owner = await this.acquire(options);
    const guard = { requestId: owner.requestId, scope: owner.scope, assertOwner: () => this.assertHeld(owner) };
    try { return await action(guard); } finally { await this.releaseOwned(owner); }
  }
  /** Stop attestation is exact and original-identity bound. No unrelated owner
   * is released, even when several independent invocations are held. */
  async releaseAbandoned(stoppedRequestId, identity) {
    assertUuid(stoppedRequestId, 'Stopped request ID');
    if (!Number.isSafeInteger(identity) || identity < 1) throw new DomainError('invalid_writer_owner', 'An authenticated original backend identity is required.');
    const held = await this.release({ requestId: stoppedRequestId, identity }, { stopped: true });
    return { released: true, requestId: stoppedRequestId, ...(held.planId ? { planId: held.planId } : {}), ...(held.jobId ? { jobId: held.jobId } : {}) };
  }
  close() {}
}
