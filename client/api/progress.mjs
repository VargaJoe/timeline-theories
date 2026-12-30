import { assertId, assertObject, DomainError } from '../domain/content.mjs';
import { requireScope } from './plans.mjs';
import { hash } from './store.mjs';

const limit = 10000;
const conflict = () => new DomainError('progress_conflict', 'Progress changed. Reload before saving again.', 409);

function validateUpdate(input) {
  assertObject(input);
  if (Object.keys(input).some(key => !['expectedVersion', 'changes'].includes(key)) ||
      !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 ||
      !Array.isArray(input.changes) || !input.changes.length || input.changes.length > 100) {
    throw new DomainError('invalid_input', 'Provide the current progress version and 1 to 100 changes.');
  }
  const seen = new Set();
  for (const change of input.changes) {
    assertObject(change);
    const id = assertId(change.entryId);
    if (seen.has(id) || Object.keys(change).some(key => !['entryId', 'status', 'rating'].includes(key)) ||
        !Object.hasOwn(change, 'status') && !Object.hasOwn(change, 'rating') ||
        Object.hasOwn(change, 'status') && !['read', 'watched', null].includes(change.status) ||
        Object.hasOwn(change, 'rating') && ![1, 2, 3, 4, 5, null].includes(change.rating)) {
      throw new DomainError('invalid_input', 'Use each occurrence once, with a completion status or a rating from 1 to 5. Use null to clear a field.');
    }
    seen.add(id);
  }
}

// Use the caller's current timeline and occurrence snapshots. Neither saved
// progress nor a media reference proves access to an occurrence.
async function availableEntries(repo, timelineId) {
  const timeline = await repo.read(timelineId, { expectedType: 'Timeline', image: false, binarySize: false });
  const entries = new Set();
  for (;;) {
    const page = await repo.collection(timeline.Path, {
      query: '+TypeIs:TimelineEntry +Hidden:0', '$select': 'Id,ParentId,Type', '$orderby': 'Position,Id',
      '$skip': entries.size, '$top': 100, metadata: 'no',
    });
    const rows = page.results;
    if (entries.size + rows.length > limit) throw new DomainError('target_limit', 'Progress supports up to 10,000 occurrences.', 413);
    for (const row of rows) {
      const id = assertId(row.Id);
      if (row.ParentId !== timelineId || row.Type !== 'TimelineEntry' || entries.has(id)) {
        throw new DomainError('progress_membership_changed', 'Timeline entries changed. Reload the timeline.', 409);
      }
      entries.add(id);
    }
    if (page.__count == null ? rows.length < 100 : entries.size >= Number(page.__count)) return entries;
    if (!rows.length) throw new DomainError('backend_contract', 'Incomplete timeline entries.', 502);
  }
}

export async function personalProgress(context, store, timelineId, input) {
  const identity = context.identity?.Id;
  if (!context.credential || !Number.isSafeInteger(identity) || identity < 1) {
    throw new DomainError('invalid_credential', 'Sign in to track progress.', 401);
  }
  requireScope(context, 'content:read');
  requireScope(context, 'progress:read');
  assertId(timelineId);
  if (input !== undefined) {
    requireScope(context, 'progress:write');
    if (context.repo.config.readOnly) throw new DomainError('read_only', 'Writes are disabled for this target.', 403);
    validateUpdate(input);
  }
  const entries = await availableEntries(context.repo, timelineId);
  await context.check();
  // Session renewal and explicitly delegated grants share only their backend
  // user's record. Store.prefix already binds the repository, authority and project.
  const key = 'progress/' + hash({ identity, timelineId });
  const previous = await store.read(key);
  let version = previous?.data.version ?? 0;
  const marks = new Map((previous?.data.items ?? []).map(item => [item.entryId, item]));
  if (input !== undefined) {
    if (input.expectedVersion !== version || (previous && !previous.etag)) throw conflict();
    const now = new Date().toISOString();
    for (const change of input.changes) {
      const { entryId } = change;
      if (!entries.has(entryId)) throw new DomainError('progress_entry_unavailable', 'Occurrence unavailable on this timeline.', 403);
      const old = marks.get(entryId) ?? { entryId, status: null, completedAt: null, rating: null };
      const item = { ...old, ...change };
      if (item.status !== old.status) item.completedAt = item.status ? now : null;
      if (item.status || item.rating) marks.set(entryId, item);
      else marks.delete(entryId);
    }
    if (marks.size > limit) throw new DomainError('target_limit', 'Progress storage limit reached.', 413);
    await context.check();
    const result = await store.blobs.setJSON(store.prefix + key, { version: ++version, items: [...marks.values()] },
      previous ? { onlyIfMatch: previous.etag } : { onlyIfNew: true });
    if (!result.modified) throw conflict();
  }
  // Keep marks for temporarily inaccessible occurrences private, even when
  // saving changes to another occurrence during the same request.
  const items = [...marks.values()].filter(item => entries.has(item.entryId));
  const nextEntryId = [...entries].find(id => !marks.get(id)?.status) ?? null;
  await context.check();
  return { timelineId, version, items, completed: items.filter(item => item.status).length, total: entries.size, nextEntryId };
}
