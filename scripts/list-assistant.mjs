import { randomUUID } from 'node:crypto';
import { storedCoverMime } from '../client/api/covers.mjs';
import { createClient } from './m1-client.mjs';

export const update = (row, fields) => ({ action: 'update', targetId: row.Id, expectedRevision: row.revision, fields });
export const order = (timelineId, rows) => ({
  action: 'order', timelineId, entries: rows.map(({ Id: id, revision }) => ({ id, revision })),
});

export function timelineName(url, baseUrl) {
  const link = new URL(url);
  const match = /^\/timelines\/([^/]+)\/?$/.exec(link.pathname);
  const name = match && decodeURIComponent(match[1]);
  if (link.origin !== new URL(baseUrl).origin || link.username || link.password || link.searchParams.has('with') ||
      !name || /[/\\\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new Error('Expected a timeline link for the configured site.');
  return name;
}

// A fresh client can continue from a link and its own grant. Keep plan identifiers
// outside the conversation so an interrupted apply can use the original receipt.
export async function connect(config, token, saveReceipt, options = {}) {
  const client = createClient(config);
  const capabilities = await client.verify();
  if (!capabilities.authentication.scopedCredentials || !/^tta_[a-zA-Z0-9_-]{43}$/.test(token)) throw new Error('Expected an application grant.');
  const call = (path, args) => client.request(path, { ...args, token });
  const read = async id => (await call('/content/' + id)).data;
  const lookup = async url => {
    const target = config.project + '/Timelines/' + timelineName(url, config.baseUrl);
    const { data } = await call('/lookup', { method: 'POST', body: { target } });
    if (data.Type !== 'Timeline' || data.Path.toLowerCase() !== target.toLowerCase()) throw new Error('Unexpected timeline.');
    return data;
  };
  const link = row => new URL('/timelines/' + encodeURIComponent(row.Name), config.baseUrl).href;
  async function list(kind, query = {}, anonymous = false) {
    const items = [];
    let skip = 0;
    for (;;) {
      const request = anonymous ? client.request : call;
      const result = await request('/' + kind + '?' + new URLSearchParams({ ...query, top: 100, skip, includeHidden: !anonymous }));
      items.push(...result.items);
      const next = result.page.nextSkip;
      if (next === null) return items;
      if (!Number.isSafeInteger(next) || next <= skip) throw new Error('Invalid continuation.');
      skip = next;
    }
  }
  const entries = async timelineId => (await list('entries', { timelineId })).sort((a,b) => a.Position - b.Position || a.Id - b.Id);
  const direct = commands => {
    if (!capabilities.operations?.includes('edits') || commands.length > 50 ||
        Buffer.byteLength(JSON.stringify({ commands })) > 4 * 1024 * 1024) return false;
    if (commands[0]?.action === 'order')
      return commands.length === 1 && (commands[0].entries.length <= 50 || capabilities.edits?.orderBatches);
    if (commands[0]?.action === 'delete')
      return capabilities.edits?.deleteBatch && commands.every(c => c.action === 'delete' && c.type && c.path);
    if (commands[0]?.action === 'metadata')
      return capabilities.edits?.fillMetadata === true && commands.every(c => c.action === 'metadata' && c.overwrite === false && !c.cover);
    return commands.every(c => ['create', 'update', 'cover'].includes(c.action) &&
      !(c.action === 'update' && c.fields?.Name !== undefined) && (!c.parentId || c.type === 'TimelineEntry'));
  };
  const resume = ({ planId, key, edits }) => call(edits ? '/edits' : '/plans/' + planId + '/apply',
    { method: 'POST', body: {}, idempotencyKey: key });
  async function commit(commands, { preview = false, fillMissing = false, reviewedEntries = false } = {}) {
    if (!commands.length) return [];
    if (fillMissing && !preview && capabilities.edits?.fillMissing && commands.length > 1 && !direct(commands)) {
      if (new Set(commands.map(c => c.targetId)).size !== commands.length)
        throw new Error('Supply each fill target once.');
      // Split on the command or JSON size limit. Each piece has its own receipt.
      const middle = Math.ceil(commands.length / 2);
      const first = await commit(commands.slice(0, middle), { fillMissing });
      return first.concat(await commit(commands.slice(middle), { fillMissing }));
    }
    const immediate = !preview && (!reviewedEntries || capabilities.edits?.reviewedEntries) && (!fillMissing || capabilities.edits?.fillMissing) && direct(commands);
    if (!immediate && commands.some(c => c.action === 'delete'))
      throw new Error('Recycling requires a supported site and a separate batch of up to 50 typed paths.');
    // A large DeleteBatch can outlive the repository transport timeout.
    // Keep parent and child selections together for overlap validation.
    if (immediate && commands[0].action === 'delete' && commands.length > 5 &&
        commands.every(c => c.type === commands[0].type)) {
      if (new Set(commands.map(c => c.targetId)).size !== commands.length)
        throw new Error('Supply each delete target once.');
      const deleted = [];
      for (let i = 0; i < commands.length; i += 5)
        deleted.push(...await commit(commands.slice(i, i + 5)));
      return deleted;
    }
    if (immediate) {
      const body = { commands: commands.map(command => {
        if (command.action === 'metadata')
          return { action: 'fill-metadata', targetId: command.targetId, proposal: command.proposal };
        if (fillMissing && command.action === 'update')
          return { action: 'fill-description', targetId: command.targetId, description: command.fields.Description };
        if (command.action === 'order') return { action: 'order', timelineId: command.timelineId, ids: command.entries.map(row => row.id) };
        const fields = { ...command };
        if (fillMissing && fields.action === 'cover') fields.action = 'fill-cover';
        if (!reviewedEntries) delete fields.expectedRevision;
        return fields;
      }) };
      let pending = body.commands[0].ids?.length ?? 0;
      for (;;) {
        const key = randomUUID();
        const result = await dispatch(commands, { planId: key, key, edits: true }, body);
        if (result.remaining === undefined) return completedIds(result, commands);
        if (body.commands[0].action !== 'order' || !Number.isSafeInteger(result.remaining) ||
            result.remaining < 1 || result.remaining > pending - 50 || result.completed.length)
          throw new Error('Inspect the saved order before continuing.');
        pending = result.remaining;
      }
    }
    const plan = await call('/plans', { method: 'POST', body: { commands } });
    if (plan.repositoryWrites !== 0 || !plan.id || plan.counts.commands !== commands.length) throw new Error('Invalid preview.');
    return completedIds(await dispatch(commands, { planId: plan.id, key: randomUUID() }), commands);
  }
  async function dispatch(commands, receipt, body) {
    await saveReceipt(receipt);
    let result;
    try { result = body ? await call('/edits', { method: 'POST', body, idempotencyKey: receipt.key }) : await resume(receipt); }
    catch (error) {
      if (error.result?.planId === receipt.planId && Array.isArray(error.result.completed)) {
        await options.onComplete?.(error.result, commands);
      }
      throw error;
    }
    if (!result.ok || result.planId !== receipt.planId || !Array.isArray(result.completed) ||
        (body && result.completed.some((item, index) => {
          const command = commands[index], id = item?.result?.id;
          return !command || item.index !== index || !Number.isSafeInteger(id) || id < 1 ||
            (command.action === 'delete' && item.result.deleted !== true) ||
            (command.action !== 'create' && id !== (command.timelineId ?? command.targetId));
        }))) throw new Error('Inspect the saved receipt before continuing.');
    return result;
  }
  async function completedIds(result, commands) {
    if (result.completed.length !== commands.length) throw new Error('Inspect the saved receipt before continuing.');
    await options.onComplete?.(result, commands);
    return result.completed.map(item => item.result.id);
  }
  async function audit() {
    const timelines = await list('timelines');
    const findings = [];
    for (const row of timelines) {
      const empty = !(await call('/entries?' + new URLSearchParams({ timelineId: row.Id, top: 1, includeHidden: true }))).items.length;
      const missingDescription = !row.Description?.trim();
      if (empty || missingDescription) findings.push({ id: row.Id, link: link(row), empty, missingDescription });
    }
    return { inspected: timelines.length, findings };
  }
  const schema = async type => (await call('/schemas/' + type)).data;
  async function publish(url) {
    const timeline = await lookup(url);
    const visitor = async id => (await client.request('/content/' + id)).data;
    const rows = await entries(timeline.Id);
    try {
      await visitor(timeline.Id);
      const publicIds = new Set((await list('entries', { timelineId: timeline.Id }, true)).map(row => row.Id));
      if (rows.some(row => !publicIds.has(row.Id))) throw new Error('Some entries are private.');
      for (const id of new Set(rows.map(row => row.MediaItem))) await visitor(id);
      if (timeline.CoverImageBin && timeline.CoverImageBin.Size !== 0) {
        const bytes = await client.request('/content/' + timeline.Id + '/cover', { binary: true });
        if (!bytes.length) throw new Error('Missing cover.');
      }
    } catch (error) {
      throw new Error('Could not confirm visitor access to the timeline, entries, media or cover. Check the CMS permissions.', { cause: error });
    }
    if (!timeline.IsVisible) await commit([update(timeline, { IsVisible: true })]);
    if ((await visitor(timeline.Id)).IsVisible !== true) throw new Error('Catalog visibility could not be verified.');
    return { link: link(timeline), entries: rows.length, public: true };
  }
  const cover = async id => {
    const bytes = await call('/content/' + id + '/cover', { binary: true });
    const mimeType = storedCoverMime(bytes, 'application/octet-stream');
    if (!mimeType) throw new Error('Unsupported cover.');
    return { mimeType, bytesBase64: bytes.toString('base64') };
  };
  async function progress(timelineId, changes) {
    const route = '/progress/' + timelineId;
    const { data } = await call(route);
    if (changes === undefined) return data;
    const result = await call(route, { method: 'POST', body: { expectedVersion: data.version, changes } });
    return result.data;
  }
  async function metadata(id, { preferredSources, bookSources } = {}) {
    return (await call('/providers/media/lookup', { method: 'POST',
      body: { mediaItem: { Id: id }, preferredSources, bookSources } })).data;
  }
  async function readMany(ids) {
    return (await call('/snapshots', { method: 'POST', body: { ids, includeImages: false } })).data;
  }
  return { metadata, readMany, direct, read, lookup, link, list, entries, commit, resume, audit, schema, publish, cover, progress };
}

function filmYear(film) {
  if (typeof film.title !== 'string' || !film.title.trim()) throw new Error('Film title required.');
  const date = film.releaseDate;
  if (date != null && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date)) throw new Error('Invalid release date.');
  const year = film.year ?? (date ? Number(date.slice(0, 4)) : undefined);
  if (year !== undefined && (!Number.isInteger(year) || year < 1 || year > 2100 || (date && Number(date.slice(0, 4)) !== year))) {
    throw new Error('Invalid or conflicting release year.');
  }
  return year;
}

export function matchFilm(candidates, film) {
  const normalized = value => String(value).normalize('NFC').trim().toLowerCase();
  const expected = filmYear(film);
  const year = row => row.Year || (row.ReleaseDate?.startsWith('0001-') ? undefined : Number(row.ReleaseDate?.slice(0, 4)));
  const matches = candidates.filter(row => row.Type === 'MediaItem' && normalized(row.DisplayName) === normalized(film.title)
    && [row.MediaType].flat().includes('movie') && (!year(row) || !expected || year(row) === expected));
  if (matches.length > 1 || (matches.length && expected && !year(matches[0]))) throw new Error('Ambiguous film: ' + film.title);
  return matches[0]?.Id;
}

export async function createFilmClub(site, brief) {
  if (!brief.films.length || !brief.sessions.length || brief.sessions.some(s => !Number.isInteger(s.film) || !brief.films[s.film])) {
    throw new Error('Each session must reference a film.');
  }
  const ids = [], missing = [], seen = new Set();
  for (const [index, film] of brief.films.entries()) {
    const identity = JSON.stringify([filmYear(film), film.title.normalize('NFC').trim().toLowerCase()]);
    if (seen.has(identity)) throw new Error('Repeat the session instead of duplicating a film.');
    seen.add(identity);
    ids[index] = matchFilm(await site.list('media', { search: film.title }), film);
    if (!ids[index]) missing.push(index);
  }
  if (missing.some(i => brief.films[i].year && !brief.films[i].releaseDate) &&
      !(await site.schema('MediaItem')).fields.some(field => field.name === 'Year' && field.writable)) {
    throw new Error('Provide a full release date for new films. This catalog has no writable year field.');
  }
  const created = await site.commit(missing.map(index => {
    const film = brief.films[index];
    return { action: 'create', type: 'MediaItem', fields: {
      Name: brief.name + '-film-' + index, DisplayName: film.title, Title: film.title, MediaType: 'movie',
      ...(film.releaseDate ? { ReleaseDate: film.releaseDate } : film.year ? { Year: film.year } : {}),
    } };
  }));
  missing.forEach((index, i) => { ids[index] = created[i]; });
  const [timelineId] = await site.commit([{ action: 'create', type: 'Timeline', fields: {
    Name: brief.name, DisplayName: brief.title, Description: brief.description,
    TimelineType: 'chronological', SortOrder: 'chronological', IsVisible: false,
  } }]);
  if (brief.cover) {
    const { mimeType, bytesBase64 } = brief.cover;
    const command = { action: 'cover', targetId: timelineId, mimeType, bytesBase64, fileName: 'club-cover' };
    if (!site.direct?.([command])) command.expectedRevision = (await site.read(timelineId)).revision;
    await site.commit([command]);
  }
  await site.commit(brief.sessions.map(({ film, notes }, index) => ({
    action: 'create', type: 'TimelineEntry', parentId: timelineId, fields: {
      Name: brief.name + '-session-' + index, DisplayName: brief.films[film].title,
      MediaItem: ids[film], Position: index + 1, Notes: notes,
    },
  })));
  const timeline = await site.read(timelineId);
  if (timeline.DisplayName !== brief.title || timeline.Description !== brief.description ||
      timeline.IsVisible !== false || (brief.cover && !(timeline.CoverImageBin?.Size > 0))) throw new Error('Unexpected timeline readback.');
  const rows = await site.entries(timelineId);
  if (rows.length !== brief.sessions.length || rows.some((row, i) =>
    row.Position !== i + 1 || row.MediaItem !== ids[brief.sessions[i].film] || row.Notes !== brief.sessions[i].notes)) throw new Error('Incomplete film club.');
  return { link: site.link(timeline), timeline, rows, reused: ids.length - missing.length };
}
