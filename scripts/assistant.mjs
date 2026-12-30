import fs from 'node:fs';
import path from 'node:path';
import { connect, createFilmClub, order, update } from './list-assistant.mjs';

export async function execute(site, task) {
  switch (task.action) {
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
        await site.commit([order(timeline.Id, ids.map(id => byId.get(id)))]);
        rows = await site.entries(timeline.Id);
        if (rows.length !== ids.length || rows.some((row, i) => row.Id !== ids[i])) throw new Error('Unexpected order.');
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
    case 'describe': {
      const rows = await Promise.all(task.lists.map(item => site.lookup(item.link)));
      const commands = rows.map((row, i) => {
        const text = task.lists[i].description;
        if (row.Description?.trim() || typeof text !== 'string' || !text.trim()) throw new Error('Only missing descriptions can be filled.');
        return update(row, { Description: text });
      });
      await site.commit(commands);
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
    console.error('Saved plan ' + receipt.planId);
  });
  const result = await execute(site, load(inputFile));
  console.log(JSON.stringify(result, null, 2));
}
if (import.meta.main) run().catch(error => {
  console.error(error.code ?? error.message, error.jobId ?? '', error.result?.completed?.map(item => item.result?.id) ?? []);
  process.exitCode = 1;
});
