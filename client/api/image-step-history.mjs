import { DomainError, assertObject } from '../domain/content.mjs';
import { imageOperationId, validateImageVariant } from './image-assets.mjs';
import { hash, pendingMutationScope } from './store.mjs';

export const unavailable = () => new DomainError('image_resume_unavailable', 'This saved draft could not be verified for the current account.', 404);
export const conflict = () => new DomainError('image_draft_conflict', 'The saved draft or an uploaded size differs from the original publication.', 409);
export const pending = () => new DomainError('image_recovery_required', 'An unfinished step needs its original recovery before this draft can continue.', 409);
export const sessionOf = (principal, identity) => Number.isSafeInteger(identity) && identity > 0 && typeof principal === 'string'
  && principal.startsWith(`session:${identity}:`) && principal.length > `session:${identity}:`.length;

export function savedObject(text) {
  try {
    if (typeof text !== 'string' || Buffer.byteLength(text) > 32768) throw conflict();
    const value = JSON.parse(text);
    assertObject(value);
    return value;
  } catch { throw conflict(); }
}

export function related(payload, set) {
  return Number.isSafeInteger(set.Id) && payload.setId === set.Id || payload.targetId === set.owner.Id && payload.generationId === set.GenerationId;
}

function checkedStep(row, payload, set) {
  const draft = payload.action === 'image-draft';
  if (!draft && payload.action !== 'image-variant') throw pending();
  const variant = draft ? null : validateImageVariant(payload.variant, { withId: false });
  const key = `${set.GenerationId}:${draft ? 'draft' : variant.name}`;
  const operationId = imageOperationId(row.principal, key, payload.action);
  const original = { operationId, action: payload.action, targetId: set.owner.Id,
    ...(draft ? { generationId: set.GenerationId, expectedRevision: payload.expectedRevision, manifest: set.manifest }
      : { setId: set.Id, manifestHash: hash(set.manifest), variant }) };
  if (draft && (typeof payload.expectedRevision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(payload.expectedRevision))) throw conflict();
  if (operationId !== row.operation_id || row.request_hash !== hash(original) || hash(payload) !== hash({ ...original, requestHash: row.request_hash })
    || pendingMutationScope(row).resources.some(resource => resource.key === 'project')) throw conflict();
  const before = JSON.parse(row.before_state);
  if (before.owner?.Id !== set.owner.Id || (draft ? before.owner.revision !== payload.expectedRevision : hash(before.manifest) !== hash(set.manifest))) throw conflict();
  return { row, key, operationId, variant };
}

export function checkedReceipt(step, set) {
  const { row, variant } = step;
  if (row.state !== 'completed') throw pending();
  const result = savedObject(row.result);
  const file = variant && validateImageVariant(result.variant);
  const expected = { id: set.owner.Id, setId: set.Id, generationId: set.GenerationId,
    ...(file ? { variant: { ...variant, id: file.id } } : { sealed: false, ownerRevision: set.ownerRevision, manifest: set.manifest }),
    ...(result.reconciled === true ? { reconciled: true } : {}) };
  if (hash(result) !== hash(expected)) throw conflict();
  return file;
}

export async function originalSteps(context, store, set) {
  const binding = { identity: context.identity.Id, ownerId: set.owner.Id, generationId: set.GenerationId };
  let legacy = false;
  const { complete, registrations } = await store.imageRequestRegistrations(binding, () => {
    legacy = true;
    return store.writerRequestRegistrations();
  });
  if (!complete) throw unavailable();
  const own = registrations.filter(item => item.identity === context.identity.Id && sessionOf(item.principal, item.identity));
  const operations = [...new Map(own.map(item => [item.operationId, item])).values()];
  const steps = new Map();
  // Check receipts even for sizes absent from the folder. A deleted upload
  // must not be re-sent under the renewed session's different operation ID.
  for (let offset = 0; offset < operations.length; offset += 4) {
    const batch = operations.slice(offset, offset + 4);
    const rows = await Promise.all(batch.map(item => store.mutationRow(item.principal, item.operationId)));
    for (const [index, row] of rows.entries()) {
      if (!row) continue; // Registration can precede a rejected acquisition.
      const payload = savedObject(row.payload);
      if (!related(payload, set)) continue;
      if (row.principal !== batch[index].principal || row.operation_id !== batch[index].operationId
        || registrations.some(item => item.operationId === row.operation_id && (item.principal !== row.principal || item.identity !== context.identity.Id))) throw conflict();
      const step = checkedStep(row, payload, set);
      step.requestId = batch[index].requestId;
      if (steps.has(step.key)) throw conflict();
      steps.set(step.key, step);
    }
  }
  const draft = steps.get(`${set.GenerationId}:draft`);
  if (!draft) throw unavailable();
  if (steps.size > 4) throw conflict();
  return { draft, variants: [...steps.values()].filter(step => step.variant), legacy, binding };
}

export async function cacheImageSteps(store, { legacy, binding, draft, variants }) {
  if (!legacy) return;
  // Only fully validated, exact operation and registration pairs are cached.
  const entries = [draft, ...variants].map(step => [step.operationId, step.requestId]);
  await store.immutable('image-requests/' + hash(binding), Object.fromEntries(entries));
}

// A standalone recovery itself registers a writer. Preserve the legacy
// references before that registration can push the project past the limit.
export async function preserveRecoveryHistory(context, store, row, payload, key) {
  if (!sessionOf(row.principal, context.identity.Id) || !['image-draft', 'image-variant'].includes(payload.action)) return;
  const draft = payload.action === 'image-draft';
  const manifest = draft ? payload.manifest : JSON.parse(row.before_state)?.manifest;
  if (!manifest || manifest.ownerId !== payload.targetId || manifest.projectPath !== context.repo.paths?.root ||
      key !== manifest.generationId + ':' + (draft ? 'draft' : payload.variant?.name)) return;
  const binding = { identity: context.identity.Id, ownerId: payload.targetId, generationId: manifest.generationId };
  if (await store.read('image-requests/' + hash(binding))) return;
  // A replay of an already completed draft can have subsequent uploads.
  const setId = draft ? (row.state === 'completed' ? savedObject(row.result).setId : null) : payload.setId;
  const set = { Id: setId, GenerationId: manifest.generationId, owner: { Id: payload.targetId }, manifest };
  let history;
  try { history = await originalSteps(context, store, set); }
  catch (error) {
    // A missing legacy index must not disable explicit original-key recovery.
    if (['image_resume_unavailable', 'image_draft_conflict', 'image_recovery_required'].includes(error.code)) return;
    throw error;
  }
  if (![history.draft, ...history.variants].some(step => step.operationId === row.operation_id && step.row.principal === row.principal)) return;
  await context.check();
  await cacheImageSteps(store, history);
}
