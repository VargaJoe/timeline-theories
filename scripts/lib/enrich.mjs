import { assertId, metadataDiff, suggestedMetadata, METADATA_FILL_FIELDS } from '../../client/domain/content.mjs';
import { MEDIA_SOURCES } from '../../client/domain/media-sources.mjs';

const allowed = new Set(METADATA_FILL_FIELDS);

function selection(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50) throw new Error('Choose 1 to 50 media IDs.');
  return [...new Set(ids.map(id => assertId(id)))];
}

async function current(site, ids) {
  const rows = site.readMany ? await site.readMany(ids) : await Promise.all(ids.map(id => site.read(id)));
  if (rows.length !== ids.length || !ids.every((id, i) => rows[i]?.Id === id &&
      ['MediaItem', 'BookMediaItem'].includes(rows[i].Type) && rows[i].revision)) {
    throw new Error('Expected the selected saved library items.');
  }
  return new Map(rows.map(row => [row.Id, row]));
}

export async function previewEnrichment(site, task) {
  const { preferredSources, bookSources } = task;
  for (const [sources, supported] of [[preferredSources, MEDIA_SOURCES], [bookSources, ['openlibrary','googlebooks']]]) {
    if (sources !== undefined && (!Array.isArray(sources) || !sources.length ||
      sources.some(source => !supported.includes(source)))) throw new Error('Choose supported sources.');
  }
  const changes = [], skipped = [];
  for (const [id, row] of await current(site, selection(task.mediaIds))) {
    const data = await site.metadata(id, { preferredSources, bookSources });
    const fields = data && suggestedMetadata(row, data);
    if (!fields || !Object.keys(fields).length) {
      skipped.push({ id, reason: 'No matching data' });
      continue;
    }
    const result = metadataDiff(row, { fields, sources: data.sources });
    if (!result.diff.length) {
      skipped.push({ id, reason: 'No gaps to fill' });
      continue;
    }
    changes.push({ id, title: row.DisplayName, revision: row.revision, fields: result.fields, sources: result.sources });
  }
  return { changes, skipped };
}

export async function applyEnrichment(site, preview) {
  if (!Array.isArray(preview?.changes)) throw new Error('Supply reviewed changes.');
  if (!preview.changes.length) return [];
  const ids = selection(preview.changes.map(change => change.id));
  if (ids.length !== preview.changes.length) throw new Error('Review each work only once.');
  const commands = [];
  const rows = await current(site, ids);
  for (const { id, revision, fields, sources } of preview.changes) {
    const row = rows.get(id);
    if (row.revision !== revision || Object.keys(fields).some(field => !allowed.has(field))) {
      throw new Error('Review a fresh metadata preview before saving.');
    }
    const result = metadataDiff(row, { fields, sources });
    if (result.protected.length || !result.diff.length) throw new Error('Only missing metadata may be filled.');
    commands.push({ action: 'metadata', targetId: id, expectedRevision: revision, overwrite: false,
      proposal: { fields: result.fields, sources: result.sources } });
  }
  return site.commit(commands);
}
