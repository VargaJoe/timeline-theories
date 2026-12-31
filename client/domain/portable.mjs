import { assertId, assertObject, DomainError, FIELDS, validateFields } from './content.mjs';
import { readCatalogTags } from './catalog.mjs';

const FORMAT = 'timeline-theories/1';
export const PORTABLE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const BATCH_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MEDIA = ['MediaItem', 'BookMediaItem'];
const extensions = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const encoder = new TextEncoder();
const jsonSize = value => encoder.encode(JSON.stringify(value)).byteLength;

function fail(message) {
  throw new DomainError('invalid_portable_archive', message);
}

function exactKeys(value, keys) {
  assertObject(value);
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    fail('Missing or unexpected archive property. Expected ' + keys.join(', ') + '.');
  }
}

function checkSize(bytes) {
  if (bytes > PORTABLE_MAX_BYTES) throw new DomainError('archive_limit', 'Portable JSON exceeds 64 MiB.', 413);
}

// Keep the same formats and signatures as the native cover command. Require
// canonical base64 and an exact byte count even when the source HEAD omitted it.
function checkedCover(value, expectedBytes) {
  assertObject(value);
  const { mimeType, bytesBase64 } = value;
  if (typeof mimeType !== 'string' || !Object.hasOwn(extensions, mimeType) || typeof bytesBase64 !== 'string' ||
      !bytesBase64.length || bytesBase64.length > 4 * Math.ceil(MAX_COVER_BYTES / 3)) fail('Unsupported or oversized cover.');
  let bytes;
  try { bytes = atob(bytesBase64); } catch { fail('Invalid cover encoding.'); }
  if (bytes.length > MAX_COVER_BYTES || btoa(bytes) !== bytesBase64 ||
      (expectedBytes !== undefined && expectedBytes !== bytes.length)) fail('Incomplete or invalid cover data.');
  const matches = mimeType === 'image/png' ? bytes.startsWith('\x89PNG\r\n\x1a\n')
    : mimeType === 'image/jpeg' ? bytes.startsWith('\xff\xd8\xff')
      : bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP';
  if (!matches) fail('Cover signature does not match its format.');
  return { mimeType, bytesBase64, byteLength: bytes.length };
}

function checkTimelineTags(raw) {
  if (!raw) return;
  const { links, legacy } = readCatalogTags(raw);
  if (links.length) fail('This archive cannot transfer links to other timelines. Export a copy without those links.');
  // Clearing all tags restores the legacy string. It must not be another
  // catalog envelope that would activate source-repository links later.
  let data;
  try { data = JSON.parse(legacy); } catch { return; } // Plain text from older timelines.
  if (typeof data?.format === 'string' && data.format.startsWith('timeline-catalog/')) {
    fail('Cannot transfer invalid, nested or unsupported catalog data.');
  }
}

function checkedRecord(record, types, ids) {
  const entry = types.includes('TimelineEntry');
  exactKeys(record, entry ? ['type', 'sourceId', 'fields'] : ['type', 'sourceId', 'fields', 'cover']);
  const { type, sourceId } = record;
  if (!types.includes(type)) fail('Unexpected content type in archive.');
  if (ids.has(assertId(sourceId))) fail('Duplicate source ID in archive.');
  ids.add(sourceId);
  assertObject(record.fields);
  if (type === 'Timeline') checkTimelineTags(record.fields.Tags);
  if (Object.hasOwn(record.fields, 'Name')) fail('Repository names are not portable fields.');
  // Validate the full create contract before the first write. The target will
  // generate a fresh path segment for each record, including legacy names.
  const fields = validateFields(type, { ...record.fields, Name: 'portable' }, { create: true });
  delete fields.Name;
  // SenseNet uses DateTime.MinValue for an empty date.
  for (const key of ['ReleaseDate', 'ChronologicalDate']) {
    if (fields[key] === '0001-01-01T00:00:00Z') fields[key] = null;
  }
  if (jsonSize(fields) > BATCH_BYTES - 1024) fail('Record exceeds the import batch size.');
  const result = { type, sourceId, fields: structuredClone(fields) };
  if (entry) {
    if (!Number.isInteger(fields.Position)) fail('Each occurrence requires a saved Position.');
  } else if (record.cover === null) {
    if (fields.CoverImageUrl) fail('An external cover requires an embedded copy.');
    result.cover = null;
  } else {
    exactKeys(record.cover, ['mimeType', 'bytesBase64', 'byteLength']);
    if (!Number.isSafeInteger(record.cover.byteLength)) fail('Cover byte count is missing or invalid.');
    result.cover = checkedCover(record.cover, record.cover.byteLength);
  }
  return result;
}

export function validatePortable(archive) {
  exactKeys(archive, ['format', 'timeline', 'media', 'entries']);
  if (archive.format !== FORMAT) fail('Unsupported portable archive version.');
  if (!Array.isArray(archive.media) || !Array.isArray(archive.entries) ||
      archive.entries.length > MAX_ENTRIES || archive.media.length > archive.entries.length) {
    fail('Expected up to 5,000 occurrences and their referenced media.');
  }
  const ids = new Set();
  const timeline = checkedRecord(archive.timeline, ['Timeline'], ids);
  const media = Array.from(archive.media, row => checkedRecord(row, MEDIA, ids));
  const entries = Array.from(archive.entries, row => checkedRecord(row, ['TimelineEntry'], ids));
  const mediaIds = new Set(media.map(row => row.sourceId));
  const references = new Set(entries.map(row => row.fields.MediaItem));
  if (references.size !== mediaIds.size || [...references].some(id => !mediaIds.has(id))) {
    fail('Each occurrence must reference included media and every media item must be used.');
  }
  entries.sort((a, b) => a.fields.Position - b.fields.Position || a.sourceId - b.sourceId);
  const result = { format: FORMAT, timeline, media, entries };
  checkSize(jsonSize(result));
  return result;
}

function capture(snapshot, types) {
  assertObject(snapshot);
  const { Id, Type } = snapshot;
  if (!types.includes(Type)) fail('Unexpected source content type.');
  // Only application fields travel. Backend paths, identity, ACLs and
  // revisions belong to the source repository.
  const fields = Object.fromEntries(FIELDS[Type]
    .filter(key => key !== 'Name' && snapshot[key] != null)
    .map(key => [key, snapshot[key]]));
  return { type: Type, sourceId: assertId(Id), fields };
}

async function captureOwner(adapter, id, types) {
  const snapshot = await adapter.read(assertId(id));
  const record = capture(snapshot, types);
  if (record.type === 'Timeline') {
    checkTimelineTags(snapshot.Tags);
    if (snapshot.Tags && !record.fields.Tags) fail('This application cannot transfer timeline tags.');
  }
  if (snapshot.Id !== id || !Object.hasOwn(snapshot, 'CoverImageBin') || !snapshot.revision) {
    fail('A full owner snapshot is required for ID ' + id + '.');
  }
  if (snapshot.image?.state !== 'legacy') {
    fail('Cannot capture an active, unavailable or unknown image presentation for ID ' + id + '.');
  }
  const binary = snapshot.CoverImageBin;
  if (binary !== null) assertObject(binary);
  const size = binary?.Size;
  if (size != null && (!Number.isSafeInteger(size) || size < 0 || size > MAX_COVER_BYTES)) fail('Unsupported cover size for ID ' + id + '.');
  // Empty CMS binary placeholders have Size=0. A missing Content-Length
  // (Size=null) on a populated binary still requires a bounded GET.
  const hasBinary = binary !== null && size !== 0;
  if (hasBinary && size == null && binary.ContentType !== 'application/octet-stream' &&
      !Object.hasOwn(extensions, binary.ContentType)) fail('Unsupported source cover for ID ' + id + '.');
  record.cover = null;
  if (hasBinary || snapshot.CoverImageUrl) {
    const cover = await adapter.cover(id);
    if (!cover) fail('Could not capture the cover for ID ' + id + '.');
    record.cover = checkedCover(cover, hasBinary ? size ?? undefined : undefined);
    const after = await adapter.read(id);
    if (after.Id !== id || after.revision !== snapshot.revision) fail('Cover owner changed during export. Retry with a fresh snapshot.');
  }
  return record;
}

async function captureEntries(adapter, timelineId) {
  const rows = await adapter.entries(timelineId);
  if (!Array.isArray(rows) || rows.length > MAX_ENTRIES) fail('Expected up to 5,000 occurrences.');
  return rows.map(row => {
    const entry = capture(row, ['TimelineEntry']);
    if (row.ParentId !== timelineId) fail('Occurrence belongs to another timeline.');
    return entry;
  });
}

export async function exportPortable(adapter, timelineId) {
  const timeline = await captureOwner(adapter, timelineId, ['Timeline']);
  const entries = await captureEntries(adapter, timelineId);
  const archive = { format: FORMAT, timeline, media: [], entries };
  let size = jsonSize(archive);
  checkSize(size);
  for (const id of new Set(entries.map(entry => assertId(entry.fields.MediaItem)))) {
    const item = await captureOwner(adapter, id, MEDIA);
    size += jsonSize(item) + (archive.media.length ? 1 : 0);
    checkSize(size);
    archive.media.push(item);
  }
  return validatePortable(archive);
}

async function createBatch(adapter, commands, created) {
  const ids = await adapter.commit(commands);
  if (!Array.isArray(ids) || ids.length !== commands.length) fail('Incomplete creation receipt. Inspect the target before retrying.');
  for (const id of ids) {
    if (created.has(assertId(id))) fail('Duplicate creation receipt. Inspect the target before retrying.');
    created.add(id);
  }
  return ids;
}

async function createRecords(adapter, commands, created) {
  const ids = [];
  let batch = [], size = 0;
  for (const command of commands) {
    const bytes = jsonSize(command);
    if (batch.length && (batch.length >= 100 || size + bytes > BATCH_BYTES)) {
      ids.push(...await createBatch(adapter, batch, created));
      batch = [];
      size = 0;
    }
    batch.push(command);
    size += bytes;
  }
  if (batch.length) ids.push(...await createBatch(adapter, batch, created));
  return ids;
}

async function checkOptionalFields(adapter, owners) {
  if (!adapter.schema) return;
  for (const type of new Set(owners.map(row => row.type))) {
    const optional = type === 'Timeline' ? ['Tags'] : ['Year', 'SeriesName'];
    const records = owners.filter(row => row.type === type);
    if (!records.some(row => optional.some(key => Object.hasOwn(row.fields, key)))) continue;
    const { fields } = await adapter.schema(type);
    for (const key of optional) {
      if (fields.some(field => field.name === key && field.supported && field.writable)) continue;
      for (const row of records) {
        // Empty optional values from a newer CTD carry no metadata. Never
        // discard real values when restoring to an older target schema.
        if (row.fields[key]) fail('The target does not support writing ' + type + '.' + key + '.');
        delete row.fields[key];
      }
    }
  }
}

export async function importPortable(adapter, archive) {
  const { timeline, media, entries } = validatePortable(archive);
  const created = new Set();
  const prefix = 'copy-' + crypto.randomUUID() + '-';
  const name = row => prefix + row.sourceId;
  const owners = [timeline, ...media];
  await checkOptionalFields(adapter, owners);
  const ownerIds = await createRecords(adapter, owners.map(row => ({
    action: 'create', type: row.type, fields: { ...row.fields, Name: name(row), ...(row === timeline && { IsVisible: false }) },
  })), created);
  const [timelineId, ...mediaIds] = ownerIds;
  const bySource = new Map(media.map((row, i) => [row.sourceId, mediaIds[i]]));
  let covers = 0;
  for (const [index, row] of owners.entries()) {
    if (!row.cover) continue;
    const targetId = ownerIds[index];
    const target = await adapter.read(targetId);
    if (target.Id !== targetId || target.Name !== name(row) || target.Type !== row.type || !target.revision ||
        target.image?.state !== 'legacy' || (target.CoverImageBin !== null && target.CoverImageBin?.Size !== 0)) {
      fail('Cannot verify the newly created cover target.');
    }
    const { mimeType, bytesBase64 } = row.cover;
    const receipt = await adapter.commit([{ action: 'cover', targetId, expectedRevision: target.revision,
      bytesBase64, mimeType, fileName: 'cover.' + extensions[mimeType] }]);
    if (!Array.isArray(receipt) || receipt.length !== 1 || receipt[0] !== targetId) fail('Unexpected cover receipt.');
    covers++;
  }
  const entryIds = await createRecords(adapter, entries.map(row => ({
    action: 'create', type: 'TimelineEntry', parentId: timelineId,
    fields: { ...row.fields, Name: name(row), MediaItem: bySource.get(row.fields.MediaItem) },
  })), created);
  return { timelineId, timelineName: name(timeline), mediaIds, entryIds, covers };
}

export function portableQuality(archive) {
  return qualityReport(validatePortable(archive));
}

/** A scan reads cover indicators only; external URLs and binaries are never downloaded. */
export async function scanPortableQuality(adapter, timelineId) {
  const timeline = await adapter.read(assertId(timelineId));
  if (timeline?.Id !== timelineId || timeline.Type !== 'Timeline') fail('Unexpected timeline in quality scan.');
  const entries = await captureEntries(adapter, timelineId);
  const media = [];
  for (const id of new Set(entries.map(row => row.fields.MediaItem))) {
    const snapshot = await adapter.read(assertId(id));
    if (snapshot?.Id !== id) fail('Unexpected content ID in quality scan.');
    media.push(snapshot);
  }
  return snapshotQuality(timeline, media, entries.length);
}

// Maintenance can inspect the readable subset even when a reference blocks export.
export function snapshotQuality(timelineSnapshot, mediaSnapshots, occurrences) {
  const mediaNames = {};
  function inspect(snapshot, types) {
    const row = capture(snapshot, types);
    if (types === MEDIA && typeof snapshot.Name === 'string') mediaNames[row.sourceId] = snapshot.Name;
    const binary = snapshot.CoverImageBin;
    row.cover = snapshot.HasSelectedCover || ['active', 'blocked'].includes(snapshot.image?.state) || snapshot.CoverImageUrl ||
      (binary && binary.Size !== 0 && (binary.Size > 0 || binary.ContentType));
    return row;
  }
  const timeline = inspect(timelineSnapshot, ['Timeline']);
  const media = mediaSnapshots.map(snapshot => inspect(snapshot, MEDIA));
  return { ...qualityReport({ timeline, media }), mediaCount: media.length, occurrences, mediaNames };
}

function qualityReport({ timeline, media }) {
  const missing = [], groups = new Map();
  const normalize = value => (value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  function group(key, reason, row) {
    if (!groups.has(key)) groups.set(key, { reason, sourceIds: [], titles: [] });
    const candidate = groups.get(key);
    candidate.sourceIds.push(row.sourceId);
    candidate.titles.push(row.fields.DisplayName);
  }
  for (const row of [timeline, ...media]) {
    const { type, sourceId, fields } = row;
    const gaps = [];
    if (!fields.Description?.trim()) gaps.push('Description');
    if (!row.cover) gaps.push('CoverImage');
    if (row !== timeline) {
      const kind = Array.isArray(fields.MediaType) ? fields.MediaType[0] : fields.MediaType;
      if (!kind) gaps.push('MediaType');
      const release = fields.ReleaseDate && Date.parse(fields.ReleaseDate) > Date.parse('0001-01-01T00:00:00Z');
      if (!release && !fields.Year && !fields.PublicationYear) gaps.push('ReleaseDate');
      if (type === 'BookMediaItem') {
        if (!fields.Author?.trim()) gaps.push('Author');
        const isbn = fields.ISBN?.replace(/[-\s]/g, '').toUpperCase();
        if (!isbn) gaps.push('ISBN');
        else group('isbn:' + isbn, 'Matching ISBN', row);
      }
      const title = normalize(fields.Title) || normalize(fields.DisplayName);
      if (title && kind) group(JSON.stringify([kind, title, normalize(fields.Subtitle)]), 'Matching media type and title', row);
    }
    if (gaps.length) missing.push({ type, sourceId, title: fields.DisplayName, fields: gaps });
  }
  return { missing, duplicates: [...groups.values()].filter(group => group.sourceIds.length > 1) };
}
