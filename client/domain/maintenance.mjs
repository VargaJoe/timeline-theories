import { assertId, assertObject, DomainError, validateFields } from './content.mjs';
import { snapshotQuality } from './portable.mjs';

const isId = value => Number.isSafeInteger(value) && value > 0;
const fail = message => { throw new DomainError('invalid_maintenance', message); };
const title = row => row.DisplayName || row.Title || row.Name || '#' + row.Id;
const choices = ['EntryLabel', 'Importance'];

function revision(row) {
  if (typeof row.revision !== 'string' || !row.revision) fail('A current revision is required.');
  return row.revision;
}

function describe(row) {
  return {
    entryId: row.Id, title: title(row), position: row.Position ?? null,
    mediaId: isId(row.MediaItem) ? row.MediaItem : null,
  };
}

async function loadTimeline(site, timelineId) {
  const timeline = await site.read(assertId(timelineId));
  if (timeline?.Id !== timelineId || timeline.Type !== 'Timeline') fail('Expected the selected timeline.');
  const rows = await site.entries(timelineId);
  if (!Array.isArray(rows) || rows.length > 5000) fail('Expected up to 5,000 occurrences.');
  const ids = new Set([timelineId]);
  for (const row of rows) {
    if (row?.Type !== 'TimelineEntry' || row.ParentId !== timelineId || ids.has(assertId(row.Id))) {
      fail('Each occurrence must belong to this timeline and appear once.');
    }
    ids.add(row.Id);
  }
  return { timeline, rows: [...rows].sort((a, b) => a.Position - b.Position || a.Id - b.Id) };
}

// Missing expansion and denied reads do not prove deletion. Only a readable
// media snapshot may be used as a replacement or a duplicate candidate.
async function inspectReference(site, id) {
  if (id == null) return { reason: 'missing', repairable: id === null };
  if (!isId(id)) return { reason: 'invalid', repairable: false };
  let media;
  try { media = await site.read(id); }
  catch (error) {
    if ([403, 404].includes(error?.status) && !['scope_denied', 'route_unavailable'].includes(error.code)) {
      return { reason: 'unavailable', repairable: error.status === 404 };
    }
    throw error;
  }
  if (media == null) return { reason: 'unavailable', repairable: false };
  if (media.Id !== id) fail('Unexpected content ID in reference lookup.');
  if (!['MediaItem', 'BookMediaItem'].includes(media.Type)) return { reason: 'invalid', repairable: true };
  return { media };
}

async function inspectEntries(site, rows) {
  const checked = new Map(), broken = [], media = [];
  if (site.readMany) {
    const ids = [...new Set(rows.map(row => row.MediaItem).filter(isId))];
    for (let i = 0; i < ids.length; i += 100) {
      const slice = ids.slice(i, i + 100);
      let records;
      try { records = await site.readMany(slice); }
      catch (error) {
        // A missing target rejects the whole batch. Only that batch needs
        // individual checks to distinguish denied and missing references.
        if ([403, 404].includes(error?.status)) continue;
        throw error;
      }
      if (!Array.isArray(records) || records.length !== slice.length) fail('Incomplete media batch.');
      records.forEach((row, index) => {
        if (row?.Id !== slice[index]) fail('Unexpected content ID in media batch.');
        if (['MediaItem', 'BookMediaItem'].includes(row.Type)) {
          checked.set(row.Id, { media: row });
          media.push(row);
        }
      });
    }
  }
  for (const row of rows) {
    const id = row.MediaItem;
    if (!checked.has(id)) {
      const result = await inspectReference(site, id);
      checked.set(id, result);
      if (result.media) media.push(result.media);
    }
    const { reason, repairable } = checked.get(id);
    if (reason) broken.push({ ...describe(row), reason, repairable });
  }
  return { broken, media };
}

export async function scanMaintenance(site, timelineId) {
  const { timeline, rows } = await loadTimeline(site, timelineId);
  const { broken, media } = await inspectEntries(site, rows);
  return { ...snapshotQuality(timeline, media, rows.length), broken, entries: rows.map(describe) };
}

function checkKeys(value, allowed) {
  assertObject(value);
  if (Object.keys(value).some(key => !allowed.includes(key))) fail('Unexpected maintenance property.');
}

function validateRequest(request) {
  assertObject(request);
  const { kind, targetId, sourceId, entryIds, fields } = request;
  if (kind === 'consolidate') {
    checkKeys(request, ['kind', 'sourceId', 'targetId']);
    if (assertId(sourceId) === assertId(targetId)) fail('Select two distinct media IDs.');
  } else {
    if (!['repair', 'bulk'].includes(kind)) fail('Unknown maintenance operation.');
    checkKeys(request, ['kind', 'entryIds', kind === 'bulk' ? 'fields' : 'targetId']);
    if (!Array.isArray(entryIds) || !entryIds.length || entryIds.length > 5000 ||
        new Set(entryIds).size !== entryIds.length || !entryIds.every(isId)) {
      fail('Select distinct occurrence IDs.');
    }
  }
  if (kind !== 'bulk') return validateFields('TimelineEntry', { MediaItem: assertId(targetId) });
  checkKeys(fields, [...choices, 'IsOptional', 'ArcGroup']);
  if (Object.values(fields).some(value => value === undefined || Array.isArray(value))) fail('Provide a single value per field.');
  return validateFields('TimelineEntry', fields);
}

async function checkSchema(site, fields) {
  if (!site.schema) return;
  const schema = await site.schema('TimelineEntry');
  for (const [key, value] of Object.entries(fields)) {
    const field = schema.fields.find(item => item.name === key);
    if (!field?.supported || !field.writable) fail('Field is unavailable for editing: ' + key);
    if (field.choices && value && !field.choices.includes(value)) fail('Unsupported choice for ' + key);
  }
}

function changeFor(row, fields) {
  const before = {}, after = {};
  for (const [key, value] of Object.entries(fields)) {
    const old = row[key] ?? null;
    const current = choices.includes(key) && Array.isArray(old) ? old[0] ?? '' : old;
    if (current === value) continue;
    before[key] = old;
    after[key] = value;
  }
  if (Object.keys(after).length) return { ...describe(row), revision: revision(row), before, after };
}

export async function previewMaintenance(site, timelineId, input) {
  const request = structuredClone(input);
  const fields = validateRequest(request);
  const { timeline, rows } = await loadTimeline(site, timelineId);
  const { kind, targetId, sourceId, entryIds } = request;
  const ids = new Set(entryIds);
  const selected = rows.filter(row => kind === 'consolidate' ? row.MediaItem === sourceId : ids.has(row.Id));
  if (!selected.length || (kind !== 'consolidate' && selected.length !== ids.size)) {
    fail('Selection is unavailable on this timeline.');
  }
  let source, target;
  if (kind !== 'bulk') {
    target = (await inspectReference(site, targetId)).media;
    if (!target) fail('Select a readable replacement from the media library.');
    if (kind === 'consolidate') {
      source = (await inspectReference(site, sourceId)).media;
      if (!source || !rows.some(row => row.MediaItem === targetId) ||
          !snapshotQuality(timeline, [source, target], rows.length).duplicates.length) {
        fail('Both IDs must be current duplicate candidates on this timeline.');
      }
    } else {
      const { broken } = await inspectEntries(site, selected);
      if (broken.length !== selected.length) fail('Repair only unavailable references.');
      if (broken.some(row => !row.repairable)) fail('Cannot verify the original reference. Check access before repairing it.');
    }
  }
  await checkSchema(site, fields);
  return {
    timelineId, timelineRevision: revision(timeline), request,
    sourceRevision: source ? revision(source) : null,
    targetRevision: target ? revision(target) : null, targetTitle: target ? title(target) : null,
    changes: selected.map(row => changeFor(row, fields)).filter(Boolean),
  };
}

// A JSON round trip through another client may reorder object keys, but the
// sequence of reviewed changes and the values themselves must still match.
function comparable(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

export async function applyMaintenance(site, preview) {
  assertObject(preview);
  const reviewed = structuredClone(preview);
  const fresh = await previewMaintenance(site, reviewed.timelineId, reviewed.request);
  if (comparable(fresh) !== comparable(reviewed)) {
    throw new DomainError('revision_conflict', 'Selection changed. Review a new preview before applying.', 409);
  }
  const commands = fresh.changes.map(change => ({
    action: 'update', targetId: change.entryId, expectedRevision: change.revision, fields: change.after,
  }));
  if (!commands.length) return [];
  // Keep the reviewed entry revisions through dispatch, including re-links.
  const ids = await site.commit(commands, { reviewedEntries: true });
  if (!Array.isArray(ids) || commands.length !== ids.length || commands.some((item, index) => ids[index] !== item.targetId)) {
    throw new DomainError('maintenance_receipt', 'Unexpected save receipt. Check saved entries before retrying.', 409);
  }
  return ids;
}
