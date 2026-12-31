import { bulkUpdateEntries, cloneTimeline, readCatalogTags, updateCatalogTags } from '../client/domain/catalog.mjs';
import { combinedLink, combineTimelines } from '../client/domain/combined-timelines.mjs';
import { hasReleasePositions } from '../client/domain/entry-order.mjs';
import { exportPortable, importPortable } from '../client/domain/portable.mjs';
import { scanMaintenance, previewMaintenance, applyMaintenance } from '../client/domain/maintenance.mjs';
import { previewEnrichment, applyEnrichment } from './lib/enrich.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { connect, createFilmClub, order, update } from './list-assistant.mjs';

function needsCover(row) {
  return row.image?.state === 'legacy' && !row.CoverImageUrl && (row.CoverImageBin === null || row.CoverImageBin?.Size === 0);
}

export async function execute(site, task) {
  switch (task.action) {
    case 'progress':
      return site.progress((await site.lookup(task.link)).Id, task.changes);
    case 'quality':
      return scanMaintenance(site, (await site.lookup(task.link)).Id);
    case 'preview-metadata':
      return previewEnrichment(site, task);
    case 'apply-metadata':
      return { updated: await applyEnrichment(site, task.preview) };
    case 'preview-maintenance':
      return previewMaintenance(site, (await site.lookup(task.link)).Id, task.request);
    case 'apply-maintenance': {
      if ((await site.lookup(task.link)).Id !== task.preview?.timelineId) throw new Error('Preview belongs to another timeline.');
      return { updated: await applyMaintenance(site, task.preview) };
    }
    case 'export':
      return exportPortable(site, (await site.lookup(task.link)).Id);
    case 'restore': {
      const result = await importPortable(site, task.archive);
      return { ...result, link: site.link(await site.read(result.timelineId)) };
    }
    case 'combine': {
      const mediaById = new Map();
      const sources = [];
      for (const url of [task.link, task.with]) {
        const timeline = await site.lookup(url);
        const entries = await site.entries(timeline.Id);
        sources.push({ timeline, entries, mediaById });
      }
      if (task.order === 'release') {
        const entries = sources.flatMap(source => source.entries);
        // Check across both complete lists before any arc or optional filters.
        if (!hasReleasePositions(entries.map(e => ({ releaseOrderPosition: e.ReleaseOrderPosition })))) {
          const ids = [...new Set(entries.map(e => e.MediaItem).filter(Boolean))];
          for (let i = 0; i < ids.length; i += 100) {
            const batch = ids.slice(i, i + 100);
            const rows = site.readMany ? await site.readMany(batch) : await Promise.all(batch.map(id => site.read(id)));
            if (rows.length !== batch.length || rows.some((row, j) => row?.Id !== batch[j])) throw new Error('Unexpected media snapshots.');
            for (const row of rows) mediaById.set(row.Id, row);
          }
        }
      }
      const result = combineTimelines(sources, task);
      return {
        link: combinedLink(site.link(sources[0].timeline), sources[1].timeline.Name, task),
        total: result.total, arcs: result.arcs,
        items: result.items.map(({ source, entry, arc, optional }) => ({
          source: site.link(source), id: entry.Id, title: entry.DisplayName, mediaId: entry.MediaItem, arc, optional,
        })),
      };
    }
    case 'catalog': {
      const rows = await site.list('timelines');
      const available = new Set(rows.map(row => row.Id));
      return { inspected: rows.length, items: rows.map(row => {
        const { links, tags } = readCatalogTags(row.Tags);
        return { link: site.link(row), tags, unavailable: links.filter(id => !available.has(id)), needsCover: needsCover(row) };
      }) };
    }
    case 'fill-covers': {
      const commands = [];
      for (const { link, bytesBase64, mimeType } of task.lists) {
        const row = await site.lookup(link);
        if (!needsCover(row)) continue;
        commands.push({ action: 'cover', targetId: row.Id, expectedRevision: row.revision, bytesBase64, mimeType, fileName: 'timeline-cover' });
      }
      return { updated: await site.commit(commands, { fillMissing: true }) };
    }
    case 'clone': {
      const row = await site.lookup(task.link);
      const result = await cloneTimeline(site, row.Id, { title: task.title, skipOptional: task.skipOptional });
      return { ...result, link: site.link(await site.read(result.timelineId)) };
    }
    case 'group': {
      const row = await site.lookup(task.link);
      return { updated: await bulkUpdateEntries(site, row.Id, task.entryIds, task.fields) };
    }
    case 'organize': {
      const row = await site.lookup(task.link);
      const links = task.related === undefined ? undefined : await Promise.all(task.related.map(async url => (await site.lookup(url)).Id));
      return updateCatalogTags(site, row.Id, { tags: task.tags, links, expectedRevision: row.revision });
    }
    case 'publish':
      return site.publish(task.link);
    case 'audit':
      return site.audit();
    case 'film-club':
      if (task.privateParentVerified !== true) throw new Error('Confirm private inheritance on the configured Timelines parent before creating a draft.');
      return createFilmClub(site, task);
    case 'inspect': {
      const timeline = await site.lookup(task.link);
      return { timeline, entries: await site.entries(timeline.Id) };
    }
    case 'edit': {
      const timeline = await site.lookup(task.link);
      let rows = await site.entries(timeline.Id);
      const ids = task.order ?? rows.map(row => row.Id);
      const byId = new Map(rows.map(row => [row.Id, row]));
      if (ids.length !== rows.length || new Set(ids).size !== rows.length || ids.some(id => !byId.has(id))) {
        throw new Error('Use all occurrence IDs exactly once.');
      }
      const notes = Object.entries(task.notes ?? {});
      for (const [id, text] of notes) {
        if (String(Number(id)) !== id || !byId.has(Number(id)) || typeof text !== 'string') throw new Error('Notes must target occurrences of this list.');
      }
      if (ids.some((id, i) => rows[i].Id !== id)) {
        const commands = [order(timeline.Id, ids.map(id => byId.get(id)))];
        await site.commit(commands);
        // A long reorder can span several independent requests before a note edit.
        if ((notes.length && ids.length > 50) || !site.direct?.(commands)) {
          rows = await site.entries(timeline.Id);
          if (rows.length !== ids.length || rows.some((row, i) => row.Id !== ids[i])) throw new Error('Unexpected order.');
        }
      }
      const changes = [];
      for (const [id, text] of notes) {
        const row = rows.find(item => item.Id === Number(id));
        if (!row) throw new Error('Occurrence unavailable.');
        if (row.Notes !== text && row.Notes !== byId.get(row.Id).Notes) throw new Error('Review the changed note before continuing.');
        if (row.Notes !== text) changes.push(update(row, { Notes: text }));
      }
      await site.commit(changes);
      const result = await site.entries(timeline.Id);
      if (ids.length !== result.length || result.some((row, i) => row.Id !== ids[i] ||
          (Object.hasOwn(task.notes ?? {}, row.Id) && row.Notes !== task.notes[row.Id]))) throw new Error('Unexpected readback.');
      return { link: site.link(timeline), entries: result };
    }
    case 'delete': {
      const { targetId, type, path } = task;
      if (!Number.isSafeInteger(targetId) || targetId < 1 || typeof type !== 'string' || !type ||
          typeof path !== 'string' || !path) throw new Error('Supply the selected ID, type and path.');
      return { deleted: await site.commit([{ action: 'delete', targetId, type, path }]) };
    }
    case 'describe': {
      const rows = await Promise.all(task.lists.map(item => site.lookup(item.link)));
      const commands = rows.map((row, i) => {
        const text = task.lists[i].description;
        if (row.Description?.trim() || typeof text !== 'string' || !text.trim()) throw new Error('Only missing descriptions can be filled.');
        return update(row, { Description: text });
      });
      await site.commit(commands, { fillMissing: true });
      return Promise.all(rows.map(async (row, i) => {
        const saved = await site.read(row.Id);
        if (saved.Description !== task.lists[i].description) throw new Error('Unexpected description.');
        return site.link(saved);
      }));
    }
    default:
      throw new Error('Unknown assistant task.');
  }
}

async function run() {
  const [configFile, grantFile, inputFile, directory] = process.argv.slice(2);
  if (!directory) throw new Error('Supply config, grant, task and private receipt directory.');
  const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const config = load(configFile);
  const grant = load(grantFile);
  const site = await connect(config, grant.token, receipt => {
    fs.writeFileSync(path.join(directory, receipt.planId + '.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
    console.error('Saved receipt ' + receipt.planId);
  });
  const result = await execute(site, load(inputFile));
  console.log(JSON.stringify(result, null, 2));
}
if (import.meta.main) run().catch(error => {
  console.error(error.code ?? error.message, error.jobId ?? '', error.result?.completed?.map(item => item.result?.id) ?? []);
  process.exitCode = 1;
});
