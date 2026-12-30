import { assertId, assertObject, DomainError, FIELDS, validateFields } from './content.mjs';

const format = 'timeline-catalog/1';
const fail = message => { throw new DomainError('invalid_catalog', message); };
const invalidReceipt = () => { throw new DomainError('catalog_receipt', 'Unexpected save receipt. Check the saved content before retrying.', 409); };

function checkKeys(object, allowed) {
  assertObject(object);
  if (Object.keys(object).some(key => !allowed.includes(key))) fail('Unexpected catalog property.');
}

async function readTarget(adapter, id, types = ['Timeline']) {
  const row = await adapter.read(assertId(id));
  if (row?.Id !== id || !types.includes(row.Type)) fail('Unavailable or incorrect catalog reference.');
  return row;
}

function revision(row) {
  if (typeof row.revision !== 'string' || !row.revision) fail('A current revision is required.');
  return row.revision;
}

async function occurrences(adapter, timelineId) {
  const rows = await adapter.entries(timelineId);
  if (!Array.isArray(rows)) fail('Expected the complete list of occurrences.');
  const byId = new Map();
  for (const row of rows) {
    if (row?.Type !== 'TimelineEntry' || row.ParentId !== timelineId || byId.has(assertId(row.Id))) {
      fail('Each occurrence must belong to this timeline and appear once.');
    }
    byId.set(row.Id, row);
  }
  return byId;
}

// Keep command batches within the plan limits even for long descriptions and notes.
async function commit(adapter, commands, usedIds) {
  const result = [];
  const encoder = new TextEncoder();
  let batch = [], size = 0;
  async function flush() {
    const ids = await adapter.commit(batch);
    if (!Array.isArray(ids) || ids.length !== batch.length) invalidReceipt();
    for (const [index, id] of ids.entries()) {
      if (!Number.isSafeInteger(id) || id < 1) invalidReceipt();
      if (batch[index].action === 'update') {
        if (id !== batch[index].targetId) invalidReceipt();
      } else {
        if (usedIds.has(id)) invalidReceipt();
        usedIds.add(id);
      }
      result.push(id);
    }
    batch = [];
    size = 0;
  }
  for (const command of commands) {
    const bytes = encoder.encode(JSON.stringify(command)).length;
    if (batch.length && (batch.length >= 100 || size + bytes > 16 * 1024 * 1024)) await flush();
    batch.push(command);
    size += bytes;
  }
  if (batch.length) await flush();
  return result;
}

function copyFields(row, overrides) {
  const fields = Object.fromEntries(FIELDS[row.Type].filter(key => row[key] != null).map(key => [key, row[key]]));
  return validateFields(row.Type, { ...fields, ...overrides, Name: 'copy-' + crypto.randomUUID() }, { create: true });
}

export async function cloneTimeline(adapter, timelineId, options) {
  checkKeys(options, ['title', 'skipOptional']);
  const { title, skipOptional = false } = options;
  if (typeof title !== 'string' || !title.trim() || typeof skipOptional !== 'boolean') fail('Provide a title and an optional boolean skipOptional flag.');
  const source = await readTarget(adapter, timelineId);
  const timeline = copyFields(source, { DisplayName: title.trim(), IsVisible: false });
  const rows = await occurrences(adapter, timelineId);
  const retained = [...rows.values()].filter(row => !skipOptional || row.IsOptional !== true);
  // Source IDs break position ties. Assign the copy its own continuous sequence
  // so newly allocated IDs cannot change the order of tied or repeated works.
  retained.sort((a, b) => a.Position - b.Position || a.Id - b.Id);
  const fields = retained.map((row, index) => copyFields(row, { Position: index + 1 }));
  const media = new Set(fields.map(row => row.MediaItem));
  const { links } = readCatalogTags(source.Tags);
  for (const id of links) await readTarget(adapter, id);
  for (const id of media) await readTarget(adapter, id, ['MediaItem', 'BookMediaItem']);

  const used = new Set([timelineId, ...rows.keys(), ...media, ...links]);
  const [copyId] = await commit(adapter, [{ action: 'create', type: 'Timeline', fields: timeline }], used);
  try {
    const copy = await readTarget(adapter, copyId);
    if (copy.Name !== timeline.Name || copy.IsVisible !== false) invalidReceipt();
    const commands = fields.map(values => ({ action: 'create', type: 'TimelineEntry', parentId: copyId, fields: values }));
    const entryIds = await commit(adapter, commands, used);
    return { timelineId: copyId, entryIds, skipped: rows.size - retained.length };
  } catch (cause) {
    // A created parent or partial occurrence batch must never trigger automatic
    // deletion or creation of another copy.
    const error = new DomainError('catalog_copy_incomplete', 'Check the saved copy before retrying. Timeline ID ' + copyId + '.', 409, { timelineId: copyId });
    error.cause = cause;
    throw error;
  }
}

export async function bulkUpdateEntries(adapter, timelineId, entryIds, fields) {
  checkKeys(fields, ['ArcGroup', 'IsOptional']);
  const values = validateFields('TimelineEntry', fields);
  if (!Array.isArray(entryIds) || !entryIds.length || new Set(entryIds).size !== entryIds.length) {
    fail('Select one or more distinct occurrences.');
  }
  await readTarget(adapter, timelineId);
  const rows = await occurrences(adapter, timelineId);
  const commands = [];
  for (const id of entryIds) {
    const row = rows.get(assertId(id));
    if (!row) fail('Selected occurrence unavailable on this timeline.');
    const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => row[key] !== value));
    if (Object.keys(changed).length) commands.push({ action: 'update', targetId: id, expectedRevision: revision(row), fields: changed });
  }
  return commit(adapter, commands);
}

function normalizeTags(values) {
  if (!Array.isArray(values)) fail('Expected a list of tags.');
  const tags = new Map();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim() || value.length > 1000) fail('Each tag must be nonempty and at most 1,000 characters.');
    const trimmed = value.trim(), key = trimmed.normalize('NFC').toLowerCase();
    if (!tags.has(key)) tags.set(key, trimmed);
  }
  return [...tags.values()];
}

function normalizeLinks(values) {
  if (!Array.isArray(values)) fail('Expected a list of timeline IDs.');
  return [...new Set(values.map(assertId))];
}

// Only recognize our complete format. Preserve CSV, unrelated JSON, future
// extensions and damaged payloads verbatim instead of guessing at their fields.
export function readCatalogTags(raw) {
  if (raw != null && typeof raw !== 'string') fail('Timeline tags must be text.');
  const original = { tags: [], links: [], legacy: raw ?? '' };
  if (!raw) return original;
  try {
    const data = JSON.parse(raw);
    if (data?.format !== format || typeof data.legacy !== 'string') return original;
    checkKeys(data, ['format', 'tags', 'links', 'legacy']);
    return { tags: normalizeTags(data.tags), links: normalizeLinks(data.links), legacy: data.legacy };
  } catch {
    return original;
  }
}

export async function updateCatalogTags(adapter, timelineId, changes) {
  checkKeys(changes, ['tags', 'links', 'expectedRevision']);
  if (changes.tags === undefined && changes.links === undefined) fail('Specify tags or timeline links.');
  const source = await readTarget(adapter, timelineId);
  const expectedRevision = revision(source);
  if (changes.expectedRevision !== undefined && changes.expectedRevision !== expectedRevision) {
    throw new DomainError('revision_conflict', 'Timeline changed. Reload before editing its tags or links.', 409);
  }
  const current = readCatalogTags(source.Tags);
  const tags = changes.tags === undefined ? current.tags : normalizeTags(changes.tags);
  const links = changes.links === undefined ? current.links : normalizeLinks(changes.links);
  if (changes.links !== undefined) {
    if (links.includes(timelineId)) fail('A timeline cannot link to itself.');
    for (const id of links) await readTarget(adapter, id);
  }
  const next = { tags, links, legacy: current.legacy };
  const Tags = tags.length || links.length ? JSON.stringify({ format, ...next }) : current.legacy;
  if (Tags !== (source.Tags ?? '')) {
    const fields = validateFields('Timeline', { Tags });
    await commit(adapter, [{ action: 'update', targetId: timelineId, expectedRevision, fields }]);
  }
  return next;
}
