import { getStore } from '@netlify/blobs';
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../domain/content.mjs';
import { mutationScope, currentMutationScope, scopesConflict, validateScope } from './mutation-scopes.mjs';

export const hash = value => createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');
export const WRITER_REQUEST_DISCOVERY_LIMIT = 200;
export function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableJson(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function pendingMutationScope(row) {
  try {
    const payload = JSON.parse(row.payload), before = JSON.parse(row.before_state);
    const { requestHash, ...original } = payload;
    if (row.operation_id !== payload.operationId || row.request_hash !== requestHash || hash(original) !== requestHash) throw Error('Invalid pending binding');
    // Validate the immutable historical representation before refining effects.
    // Reinterpreting v1 as v2 would make valid saved rows fail closed globally.
    const derived = row.scope?.version === 2 ? currentMutationScope(payload, before)
      : mutationScope(payload, before, { legacy: row.scope === undefined });
    if (row.scope !== undefined && stableJson(validateScope(row.scope)) !== stableJson(derived)) throw Error('Invalid pending scope');
    return currentMutationScope(payload, before, { legacy: row.scope === undefined });
  } catch { return { version: 1, resources: [{ key: 'project', mode: 'write' }] }; }
}
export function assertUuid(value, label = 'ID') {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new DomainError('invalid_id', `${label} must be a UUID.`);
  return value;
}
export const appBinding = config => hash({ repository: config.repositoryUrl, authority: config.authority, project: config.projectRoot });
/** Site-wide private state. Reads deliberately bypass the edge cache. Replacing
 * a Function must preserve its records, so this is never deployment-scoped. */
export function openAppState(config = {}) {
  const binding = appBinding(config);
  return { binding, prefix: `v1/${binding}/`, blobs: getStore({ ...config.blobOptions, name: config.blobStoreName || 'timeline-app-state-v1', consistency: 'strong' }) };
}
function assertPrincipal(principal) {
  if (typeof principal !== 'string' || !principal || principal.length > 256) throw new DomainError('invalid_principal', 'A bounded application principal is required.');
}
function assertHash(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new DomainError('invalid_request_hash', 'A SHA-256 payload hash is required.');
}
function keyFor(principal, id) { assertPrincipal(principal); return hash({ principal, id }); }
function grantAAD(row) {
  return Buffer.from(stableJson({ id: row.id, token_hash: row.token_hash, identity: row.identity, binding: row.binding, scopes: row.scopes, expires: row.expires }));
}
// The original random bearer token is the only credential key material. A state
// store reader who possesses token_hash still cannot decrypt backend credentials.
function credentialKey(token) { return createHash('sha256').update('timeline-theories/grant-credential/aes-256-gcm/v1\0').update(token).digest(); }
function encryptCredential(value, token, row) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', credentialKey(token), iv);
  cipher.setAAD(grantAAD(row));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64');
}
function decryptCredential(value, token, row) {
  try {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length < 29) throw new Error('Invalid ciphertext');
    const cipher = createDecipheriv('aes-256-gcm', credentialKey(token), bytes.subarray(0, 12));
    cipher.setAAD(grantAAD(row)); cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
  } catch { throw new DomainError('invalid_credential', 'Credential is unavailable or its immutable grant was changed.', 401); }
}
const unavailable = () => new DomainError('invalid_credential', 'Credential is expired, revoked or unavailable.', 401);

export class Store {
  constructor(config = {}) { Object.assign(this, openAppState(config)); }
  async read(key) { return this.blobs.getWithMetadata(this.prefix + key, { type: 'json', consistency: 'strong' }); }
  async immutable(key, value, conflict = 'state_conflict') {
    const written = await this.blobs.setJSON(this.prefix + key, value, { onlyIfNew: true });
    if (written.modified) return value;
    const saved = await this.read(key);
    if (!saved || stableJson(saved.data) !== stableJson(value)) throw new DomainError(conflict, 'This immutable state record already has different content.', 409);
    return saved.data;
  }
  async issue({ id, identity, binding, scopes, credential, expires }) {
    assertUuid(id, 'Grant ID');
    if (!Number.isSafeInteger(identity) || identity < 1 || binding !== this.binding || !Array.isArray(scopes) || !scopes.length || scopes.some(scope => typeof scope !== 'string') || new Set(scopes).size !== scopes.length || !Number.isSafeInteger(expires) || expires <= Date.now() || !credential || !['ApiKey','Bearer'].includes(credential.mode) || typeof credential.value !== 'string' || !credential.value) throw new DomainError('invalid_grant', 'Grant identity, binding, scopes, backend credential and expiry must be explicit.');
    const token = 'tta_' + randomBytes(32).toString('base64url');
    const row = { id, token_hash: hash(token), identity, binding, scopes: [...scopes], expires };
    row.credential = encryptCredential(credential, token, row);
    // An interrupted issuance leaves only an unusable index. The random token
    // is not returned until both immutable writes complete successfully.
    await this.immutable(`grant-ids/${id}`, { id, token_hash: row.token_hash, identity }, 'grant_conflict');
    await this.immutable(`grants/${row.token_hash}`, row, 'grant_conflict');
    return { id, token, scopes: row.scopes, expiresAt: new Date(expires).toISOString(), identity };
  }
  async grant(token) {
    if (typeof token !== 'string' || !/^tta_[A-Za-z0-9_-]{43}$/.test(token)) throw unavailable();
    const tokenHash = hash(token), record = await this.read(`grants/${tokenHash}`);
    if (!record || record.data.token_hash !== tokenHash) throw unavailable();
    const row = record.data;
    if (!uuidPattern.test(row.id) || row.expires <= Date.now() || await this.read(`revocations/${row.id}`)) throw unavailable();
    const credential = decryptCredential(row.credential, token, row);
    if (!await this.active(row.id)) throw unavailable();
    return { ...row, revoked: 0, credential };
  }
  async active(id) {
    assertUuid(id, 'Grant ID');
    const indexed = await this.read(`grant-ids/${id}`);
    if (!indexed) return false;
    const row = await this.read(`grants/${indexed.data.token_hash}`);
    if (!row || row.data.id !== id || row.data.identity !== indexed.data.identity || row.data.expires <= Date.now()) return false;
    // The revocation fence is the final strong read before the caller's
    // dispatch check returns, independent of a held content writer.
    return !await this.read(`revocations/${id}`);
  }
  async revoke(id, identity) {
    assertUuid(id, 'Grant ID');
    const indexed = await this.read(`grant-ids/${id}`);
    if (!indexed || indexed.data.identity !== identity) return 0;
    const result = await this.blobs.setJSON(this.prefix + `revocations/${id}`, { id, identity }, { onlyIfNew: true });
    if (result.modified) return 1;
    const saved = await this.read(`revocations/${id}`);
    if (saved?.data.id !== id || saved.data.identity !== identity) throw new DomainError('state_invalid', 'The grant revocation record is unavailable or inconsistent.', 503);
    return 1;
  }
  async savePlan(plan) {
    assertUuid(plan.id, 'Plan ID'); assertPrincipal(plan.principal); assertHash(plan.requestHash);
    return this.immutable(`plans/${plan.id}`, plan, 'plan_conflict');
  }
  async plan(id, principal) {
    assertUuid(id, 'Plan ID'); assertPrincipal(principal);
    const row = await this.read(`plans/${id}`);
    if (!row || row.data.principal !== principal) throw new DomainError('plan_unavailable', 'Plan is unavailable for this credential.', 404);
    return row.data;
  }
  async recoveryPlan(id, identity) {
    assertUuid(id, 'Plan ID');
    const row = await this.read(`plans/${id}`);
    let owned = false;
    if (row?.data.principal.startsWith('grant:')) {
      const grantId = row.data.principal.slice(6);
      if (uuidPattern.test(grantId)) owned = (await this.read(`grant-ids/${grantId}`))?.data.identity === identity;
    } else owned = row?.data.principal.startsWith(`session:${identity}:`) === true;
    if (!owned) throw new DomainError('plan_unavailable', 'Recovery plan is unavailable for this backend identity.', 404);
    return row.data;
  }
  async recoveryMutation(operationId, identity, principal) {
    assertUuid(operationId, 'Operation ID'); assertPrincipal(principal);
    const aliasKey = `image-recoveries/${identity}/${operationId}`;
    const alias = await this.read(aliasKey);
    const row = await this.mutationRow(alias?.data.principal || principal, operationId) || (await this.pendingMutations()).find(item => item.operation_id === operationId);
    let owned = false;
    if (row?.principal.startsWith('grant:')) {
      const grantId = row.principal.slice(6);
      if (uuidPattern.test(grantId)) owned = (await this.read(`grant-ids/${grantId}`))?.data.identity === identity;
    } else owned = row?.principal.startsWith(`session:${identity}:`) === true;
    if (!owned) throw new DomainError('operation_unavailable', 'Image recovery is unavailable for this backend identity.', 404);
    const payload = JSON.parse(row.payload);
    if (!['image-draft','image-variant','image-seal','image-delete'].includes(payload.action)) throw new DomainError('operation_unavailable', 'This is not a dedicated image operation.', 404);
    await this.immutable(aliasKey, { operationId, identity, principal: row.principal }, 'idempotency_conflict');
    return row;
  }
  async reserve(principal, key, plan) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) throw new DomainError('invalid_idempotency_key', 'Idempotency-Key must contain 8..128 safe characters.');
    assertUuid(plan.id, 'Plan ID'); assertHash(plan.requestHash);
    const slot = keyFor(principal, key);
    await this.immutable(`operations/${slot}/reservation`, { principal, key, request_hash: plan.requestHash, plan_id: plan.id }, 'idempotency_conflict');
    return (await this.read(`operations/${slot}/receipt`))?.data.result ?? null;
  }
  async finish(principal, key, result) {
    const slot = keyFor(principal, key), reserved = await this.read(`operations/${slot}/reservation`);
    if (!reserved) throw new DomainError('operation_unavailable', 'A saved operation reservation is required.', 409);
    await this.immutable(`operations/${slot}/receipt`, { ...reserved.data, state: result.ok ? 'completed' : 'partial', result }, 'idempotency_conflict');
  }
  async audit(principal, operation, outcome, targets) {
    assertPrincipal(principal);
    await this.immutable(`audit/${randomUUID()}`, { at: Date.now(), principal, operation, outcome, targets });
  }
  async mutationRow(principal, operationId) {
    assertUuid(operationId, 'Operation ID');
    const slot = keyFor(principal, operationId), receipt = await this.read(`mutation-receipts/${slot}`);
    if (receipt) return receipt.data;
    return (await this.read('pending-mutations'))?.data.entries?.[slot] ?? null;
  }
  async pendingMutations() { return Object.values((await this.read('pending-mutations'))?.data.entries ?? {}); }
  async principalIdentity(principal) {
    const session = typeof principal === 'string' && /^session:([1-9][0-9]*):.+$/.exec(principal);
    if (session && Number.isSafeInteger(Number(session[1]))) return Number(session[1]);
    if (typeof principal === 'string' && principal.startsWith('grant:') && uuidPattern.test(principal.slice(6))) {
      const identity = (await this.read(`grant-ids/${principal.slice(6)}`))?.data.identity;
      if (Number.isSafeInteger(identity) && identity > 0) return identity;
    }
    return null;
  }
  async conflictsWithPending(principal, payload, scope, other) {
    if (scopesConflict(scope, pendingMutationScope(other))) return true;
    // Additive staging no longer fences another editor. The original account
    // still cannot evade its own uncertain publication with a fresh session,
    // delegated credential or generation/key on that same owner.
    const imageActions = ['image-draft', 'image-variant', 'image-seal', 'image-delete', 'cover-presentation'];
    if (!imageActions.includes(payload?.action)) return false;
    let saved; try { saved = JSON.parse(other.payload); } catch { return true; }
    if (!imageActions.includes(saved.action) || saved.targetId !== payload.targetId) return false;
    if (other.principal === principal) return true;
    const [current, original] = await Promise.all([this.principalIdentity(principal), this.principalIdentity(other.principal)]);
    // Missing/corrupt grant provenance does not prove a pending draft foreign.
    return current === null || original === null || current === original;
  }
  // Keep the original request references, never bytes or credentials. A
  // different login by the same account has a different operation principal.
  async indexImageRequest(binding, requestId, operationId, draft) {
    const key = 'image-requests/' + hash(binding);
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.read(key);
      if (!current && !draft) return; // A pre-index draft still needs legacy discovery.
      const requests = current?.data ?? {};
      if (Object.hasOwn(requests, operationId)) return;
      if (current && !current.etag || Object.keys(requests).length >= WRITER_REQUEST_DISCOVERY_LIMIT)
        throw new DomainError('state_invalid', 'The saved image request index is unavailable.', 503);
      const next = { ...requests, [operationId]: requestId };
      const result = await this.blobs.setJSON(this.prefix + key, next, current ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
      if (result.modified) return;
    }
    throw new DomainError('state_busy', 'The saved image requests changed. Retry this same step.', 503);
  }
  async imageRequestRegistrations(binding, legacy = () => this.writerRequestRegistrations()) {
    const saved = await this.read('image-requests/' + hash(binding));
    if (!saved) return legacy();
    const pairs = Object.entries(saved.data);
    if (!pairs.length || pairs.length > WRITER_REQUEST_DISCOVERY_LIMIT || pairs.some(([op, id]) => !uuidPattern.test(op) || !uuidPattern.test(id)))
      return { complete: false, registrations: [] };
    const result = await this.readRegistrations(pairs.map(([, id]) => 'writer-requests/' + id));
    if (result.registrations.length !== pairs.length || result.registrations.some(item =>
      item.identity !== binding.identity || saved.data[item.operationId] !== item.requestId)) return { complete: false, registrations: [] };
    return result;
  }
  async writerRequestRegistrations() {
    const prefix = this.prefix + 'writer-requests/', keys = []; let pages = 0;
    // Listing only finds candidates. Exact strong reads below establish each
    // immutable registration; a partial scan never supplies a guessed request.
    for await (const page of this.blobs.list({ prefix, paginate: true })) {
      if (++pages > WRITER_REQUEST_DISCOVERY_LIMIT || !Array.isArray(page.blobs) || page.blobs.length > WRITER_REQUEST_DISCOVERY_LIMIT - keys.length) return { complete: false, registrations: [] };
      for (const item of page.blobs) {
        if (typeof item.key !== 'string' || !item.key.startsWith(prefix) || !uuidPattern.test(item.key.slice(prefix.length))) return { complete: false, registrations: [] };
        keys.push(item.key.slice(this.prefix.length));
      }
    }
    return this.readRegistrations(keys);
  }
  async readRegistrations(keys) {
    const registrations = [];
    for (let offset = 0; offset < keys.length; offset += 4) {
      const rows = await Promise.all(keys.slice(offset, offset + 4).map(key => this.read(key)));
      for (let index = 0; index < rows.length; index++) {
        const value = rows[index]?.data, requestId = keys[offset + index].slice('writer-requests/'.length);
        if (!value || value.requestId !== requestId || typeof value.principal !== 'string' || !value.principal || value.principal.length > 256 || !Number.isSafeInteger(value.identity) || value.identity < 1) return { complete: false, registrations: [] };
        if (value.operationId === undefined) continue; // Plan registrations are unrelated.
        if (!uuidPattern.test(value.operationId)) return { complete: false, registrations: [] };
        registrations.push({ requestId, principal: value.principal, identity: value.identity, operationId: value.operationId });
      }
    }
    return { complete: true, registrations };
  }
  async updatePending(change) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const previous = await this.read('pending-mutations');
      const state = previous?.data ?? { version: 1, entries: {} };
      const next = await change(structuredClone(state));
      if (!next) return false;
      if (previous && !previous.etag) throw new DomainError('state_invalid', 'Shared pending state ETag is unavailable.', 503);
      const result = await this.blobs.setJSON(this.prefix + 'pending-mutations', next, previous ? { onlyIfMatch: previous.etag } : { onlyIfNew: true });
      if (result.modified) return true;
    }
    throw new DomainError('state_busy', 'Shared pending state changed repeatedly; retry the same saved plan/key.', 503);
  }
  async prepareMutation(principal, payload, before) {
    assertUuid(payload.operationId, 'Operation ID'); assertHash(payload.requestHash);
    const slot = keyFor(principal, payload.operationId), existing = await this.mutationRow(principal, payload.operationId);
    if (existing) {
      if (existing.request_hash !== payload.requestHash) throw new DomainError('idempotency_conflict', 'Operation ID already exists with different content.', 409);
      return { row: existing, created: false };
    }
    const scope = currentMutationScope(payload, before);
    const row = { principal, operation_id: payload.operationId, request_hash: payload.requestHash, payload: JSON.stringify(payload), before_state: JSON.stringify(before), scope, state: 'pending', result: null, started: Date.now() };
    let created = false;
    try { await this.updatePending(async state => {
      created = false;
      const current = state.entries[slot];
      if (current) {
        if (current.request_hash !== payload.requestHash) throw new DomainError('idempotency_conflict', 'Operation ID already exists with different content.', 409);
        return null;
      }
      for (const other of Object.values(state.entries)) {
        if (await this.conflictsWithPending(principal, payload, scope, other)) throw new DomainError('pending_recovery_required', 'A saved operation for this account or an overlapping content change needs recovery before this publication can continue.', 409);
      }
      state.entries[slot] = row; created = true; return state;
    }); } catch (error) {
      // Recheck receipts as well as pending state before promising that this
      // operation has never prepared a dispatch. A failed read stays closed.
      if (error instanceof DomainError && error.code === 'pending_recovery_required' && !await this.mutationRow(principal, payload.operationId)) {
        throw new DomainError(error.code, error.message, error.status, { blockedBeforeWrite: true });
      }
      throw error;
    }
    return { row: await this.mutationRow(principal, payload.operationId), created };
  }
  async terminalMutation(principal, payload, result, state) {
    assertUuid(payload.operationId, 'Operation ID'); assertHash(payload.requestHash);
    const slot = keyFor(principal, payload.operationId), row = await this.mutationRow(principal, payload.operationId);
    if (!row || row.request_hash !== payload.requestHash) throw new DomainError('idempotency_conflict', 'A matching pending mutation is required.', 409);
    const terminal = { ...row, state, result: JSON.stringify(result) };
    // Archive BEFORE removing the shared pending fence. A crash leaves either
    // pending+receipt or receipt, never an untracked dispatched mutation.
    await this.immutable(`mutation-receipts/${slot}`, terminal, 'idempotency_conflict');
    await this.updatePending(pending => {
      const current = pending.entries[slot];
      if (!current) return null;
      if (current.request_hash !== payload.requestHash) throw new DomainError('idempotency_conflict', 'Shared mutation fence changed unexpectedly.', 409);
      delete pending.entries[slot]; return pending;
    });
  }
  async completeMutation(principal, payload, result) { return this.terminalMutation(principal, payload, result, 'completed'); }
  async partialMutation(principal, payload, result) { return this.terminalMutation(principal, payload, result, 'partial'); }
  close() {}
}
export function constantEqual(a, b) {
  const aa = Buffer.from(a), bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
