import { DomainError, assertId, assertObject } from '../domain/content.mjs';
import { validateImageVariant } from './image-assets.mjs';
import { recoverImage } from './image-recovery.mjs';
import { scopesConflict } from './mutation-scopes.mjs';
import { requireScope } from './plans.mjs';
import { assertUuid, hash } from './store.mjs';
import { cacheImageSteps, checkedReceipt, conflict, originalSteps, pending, related, savedObject, sessionOf, unavailable } from './image-step-history.mjs';

async function authorizedSet(context, input, sources) {
  const { ownerId, setId, generationId } = input;
  const { images } = context.repo;
  const set = await images.set(setId, ownerId, { write: true, sealed: false, sources, variantUpload: true });
  const { owner } = set;
  if (owner.Id !== ownerId) throw unavailable();
  if (set.Id !== setId || set.GenerationId !== generationId || set.root.value.activeSetId === setId || set.root.value.generationId === generationId) throw conflict();
  if (owner.revision !== set.ownerRevision) throw new DomainError('revision_conflict', 'The owner or its selected cover changed after this draft was created.', 409);
  const creator = await context.repo.api(setId, null, { query: { '$select': 'Id,CreatedById', metadata: 'no' } });
  if (creator?.Id !== setId || creator.CreatedById !== context.identity.Id) throw unavailable();
  return set;
}

async function unfinishedStep(store, coordinator, set, steps) {
  // A terminal receipt and its pending fence may temporarily coexist. Only
  // the existing exact-key recovery protocol may remove that fence.
  let unfinished;
  for (const row of await store.pendingMutations()) {
    // Unrelated cover plans may contain much larger original image payloads.
    // Apply the image metadata limit only to this generation's journal rows.
    let payload;
    try { payload = JSON.parse(row.payload); assertObject(payload); } catch { throw pending(); }
    if (!related(payload, set)) continue;
    const step = steps.find(item => item.operationId === row.operation_id && item.row.principal === row.principal);
    if (unfinished || !step || row.state !== 'pending' || row.result !== null || step.row.payload !== row.payload
      || step.row.before_state !== row.before_state || step.row.request_hash !== row.request_hash) throw pending();
    unfinished = step;
  }
  // A writer may have acquired its scope but not prepared its journal yet.
  // Only compare active footprints here. Never infer a stop from history.
  const record = await coordinator.record();
  if (record) {
    const generation = { version: 2, resources: [set.Id, set.GenerationId.toLowerCase()].map(id => ({
      key: `image-generation:${set.owner.Id}:${id}`, mode: 'write',
    })) };
    for (const owner of Object.values(coordinator.owners(record.data))) {
      if (steps.some(step => step.operationId === owner.operationId) || scopesConflict(generation, await coordinator.legacyScope(owner))) throw pending();
    }
  }
  return unfinished;
}

/** Reconstruct browser progress from the original account's journal and
 * current native files. No bytes, stop attestation or new native write. */
export async function resumeImageSet(context, input, store, coordinator) {
  requireScope(context, 'covers:write');
  if (!context.credential || context.grant || !sessionOf(context.principal, context.identity.Id)) throw new DomainError('session_required', 'Use the authenticated backend owner session to resume an image draft.', 403);
  assertObject(input);
  if (Object.keys(input).some(key => !['ownerId', 'setId', 'generationId'].includes(key))) throw new DomainError('invalid_input', 'Resume accepts only the owner, set and generation IDs.');
  assertId(input.ownerId); assertId(input.setId); assertUuid(input.generationId, 'Image generation ID');
  await context.check();
  const set = await authorizedSet(context, input, false);
  const history = await originalSteps(context, store, set);
  const { draft, variants } = history;
  const steps = [draft, ...variants];
  const unfinished = await unfinishedStep(store, coordinator, set, steps);
  if (draft.row.state === 'completed') checkedReceipt(draft, set);
  else if (draft !== unfinished || draft.row.state !== 'pending' || variants.length) throw pending();
  const rows = await context.repo.images.entries(set.Path, 4, set.Id);
  for (const step of variants) {
    if (step.row.state !== 'partial') continue;
    const failure = savedObject(step.row.result);
    if (unfinished || failure.ok !== false || failure.uncertain || failure.outcomeUnconfirmed || failure.abandoned ||
        rows.some(row => row.Name?.startsWith(step.variant.name + '.'))) throw pending();
    throw new DomainError('image_step_failed', 'This upload ended unsuccessfully before saving a file. The draft is preserved. Prepare a new preview.', 409);
  }
  if (rows.length !== variants.length) throw unfinished ? pending() : conflict();
  const uploaded = [];
  for (const step of variants) {
    const row = rows.find(item => typeof item.Name === 'string' && item.Name.startsWith(step.variant.name + '.'));
    if (!row || row.Type !== 'File' || row.CreatedById !== context.identity.Id || row.ParentId !== set.Id
      || row.Path !== set.Path + '/' + row.Name || uploaded.some(item => item.id === row.Id)) throw conflict();
    const variant = validateImageVariant({ ...step.variant, id: row.Id });
    if (step.row.state === 'completed') {
      if (checkedReceipt(step, set).id !== row.Id) throw conflict();
    } else if (step !== unfinished || step.row.state !== 'pending') throw pending();
    const { file } = await context.repo.images.file(set, variant);
    if (file.Id !== row.Id || file.Path !== row.Path) throw conflict();
    uploaded.push(variant);
  }
  // Renew ACLs after the bounded history scan, before any reconciliation
  // or disclosure. The owner revision also binds the selected cover.
  await context.check();
  const current = await authorizedSet(context, input, true);
  if (current.ownerRevision !== set.ownerRevision || hash(current.manifest) !== hash(set.manifest)) throw conflict();
  if (await unfinishedStep(store, coordinator, current, steps) !== unfinished) throw pending();
  if (unfinished) {
    await cacheImageSteps(store, history);
    const { operationId, key } = unfinished;
    const recovered = await recoverImage(context, { operationId }, key, store, coordinator);
    if (recovered.status !== 200 || recovered.value.confirmed !== true || recovered.value.pending || !recovered.value.result) throw pending();
    const row = await store.mutationRow(unfinished.row.principal, operationId);
    if (!row || row.principal !== unfinished.row.principal || row.operation_id !== operationId
      || row.request_hash !== unfinished.row.request_hash || row.payload !== unfinished.row.payload) throw conflict();
    const file = checkedReceipt({ ...unfinished, row }, set);
    if (file && !uploaded.some(variant => variant.id === file.id && variant.name === file.name)) throw conflict();
    const after = await authorizedSet(context, input, true);
    if (after.ownerRevision !== set.ownerRevision || hash(after.manifest) !== hash(set.manifest)) throw conflict();
  }
  if (hash(await context.repo.images.entries(set.Path, 4, set.Id)) !== hash(rows)) throw conflict();
  await context.check();
  if (!unfinished) await cacheImageSteps(store, history);
  return { ...input, ownerRevision: set.ownerRevision, manifest: set.manifest, uploaded: uploaded.sort((a, b) => a.width - b.width) };
}
