import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFields } from '../client/domain/content.mjs';
import { exportPortable, importPortable, portableQuality, scanPortableQuality, validatePortable } from '../client/domain/portable.mjs';

const png = {
  mimeType: 'image/png',
  bytesBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};
const bytes = atob(png.bytesBase64).length;
const owner = (Id, Type, fields) => ({
  Id, Type, Name: 'legacy name ' + Id, Path: '/Root/private/' + Id, revision: 'v1',
  CoverImageBin: null, image: { state: 'legacy' }, ...fields,
});
const entry = (Id, Position, MediaItem) => ({
  Id, Type: 'TimelineEntry', ParentId: 1, Name: 'old-' + Id, DisplayName: 'Scene ' + Id, Position, MediaItem,
  Notes: 'Note ' + Id, ReleaseOrderPosition: 100 - Position, ChronologicalDate: '2002-02-01T00:00:00Z',
  IsOptional: Id === 4, ArcGroup: 'Arc', EntryLabel: ['mainstory'], Importance: 'important',
});

function source() {
  const contents = new Map([
    [1, owner(1, 'Timeline', { DisplayName: 'My list', IsVisible: true, SortOrder: ['release'],
      CoverImageBin: { Size: bytes, ContentType: 'image/png' } })],
    [2, owner(2, 'BookMediaItem', { DisplayName: 'Novel', Author: 'Writer', ISBN: '0-123-45',
      PublicationYear: 2000, MediaType: ['book'], Genre: ['action', 'drama'], SeriesName: 'Books',
      CoverImageBin: { Size: null, ContentType: 'application/octet-stream' } })],
    [3, owner(3, 'MediaItem', { DisplayName: 'Film', Subtitle: 'A', MediaType: ['movie'], Rating: 0,
      Tags: 'drama', ExternalLinks: '{"imdb":"tt123"}', CoverImageBin: { Size: 0, ContentType: null } })],
  ]);
  const rows = [entry(4, 17, 2), entry(5, 0, 3), entry(6, 8, 2)];
  const calls = [];
  return {
    contents, rows, calls,
    read: async id => structuredClone(contents.get(id)),
    entries: async id => { assert.equal(id, 1); return structuredClone(rows); },
    cover: async id => { calls.push(id); return png; },
  };
}

function destination() {
  const contents = new Map(), covers = new Map(), batches = [];
  let next = 800;
  return {
    contents, covers, batches,
    read: async id => structuredClone(contents.get(id)),
    entries: async id => [...contents.values()].filter(row => row.ParentId === id),
    cover: async id => covers.get(id),
    commit: async commands => {
      batches.push(commands);
      return commands.map(command => {
        if (command.action === 'cover') {
          const current = contents.get(command.targetId);
          assert.equal(current.revision, command.expectedRevision);
          current.CoverImageBin = { Size: atob(command.bytesBase64).length, ContentType: command.mimeType };
          covers.set(current.Id, { mimeType: command.mimeType, bytesBase64: command.bytesBase64 });
          return current.Id;
        }
        assert.equal(command.action, 'create');
        const fields = validateFields(command.type, command.fields, { create: true });
        const id = next += 11;
        contents.set(id, owner(id, command.type, { ParentId: command.parentId, ...fields }));
        return id;
      });
    },
  };
}

test('portable JSON restores distinct media, repeated occurrences, ordering and binary originals under new IDs', async () => {
  const from = source(), to = destination();
  const archive = JSON.parse(JSON.stringify(await exportPortable(from, 1)));
  assert.deepEqual(from.calls, [1, 2]);
  assert.doesNotMatch(JSON.stringify(archive), /legacy name|\/Root|revision|ParentId|CoverImageBin/);
  assert.deepEqual(archive.entries.map(row => row.sourceId), [5, 6, 4]);
  const result = await importPortable(to, archive);
  assert.equal(result.covers, 2);
  assert.equal(result.mediaIds.length, 2);
  const [book, movie] = result.mediaIds;
  const timeline = to.contents.get(result.timelineId);
  assert.equal(timeline.IsVisible, false);
  assert.equal(archive.timeline.fields.IsVisible, true);
  assert.equal(timeline.DisplayName, 'My list');
  assert.deepEqual(to.covers, new Map([[timeline.Id, png], [book, png]]));
  assert.ok([...to.contents.values()].every(row => /^copy-[a-f0-9-]+$/.test(row.Name)));
  const restored = await exportPortable(to, timeline.Id);
  assert.deepEqual(restored.media.find(row => row.sourceId === book).fields, archive.media[0].fields);
  assert.deepEqual(restored.media.find(row => row.sourceId === movie).fields, archive.media[1].fields);
  assert.deepEqual(restored.entries.map(row => row.fields.MediaItem), [movie, book, book]);
  const withoutRef = row => ({ ...row.fields, MediaItem: undefined });
  assert.deepEqual(restored.entries.map(withoutRef), archive.entries.map(withoutRef));
  assert.deepEqual(restored.entries.map(row => row.sourceId), result.entryIds);
  await importPortable(to, archive);
  assert.equal(new Set([...to.contents.values()].map(row => row.Name)).size, 12);
});

test('invalid archive variants fail before any mutation, including failures at the last occurrence', async () => {
  const fixture = await exportPortable(source(), 1);
  const to = destination();
  for (const corrupt of [
    a => { a.format = 'timeline-theories/2'; },
    a => { a.timeline.fields.Name = '../override'; },
    a => { a.media[0].fields.Path = '/Root'; },
    a => { a.media[1].fields.CoverImageUrl = 'https://example.test/absent.png'; },
    a => { a.media[0].cover.bytesBase64 = 'invalid'; },
    a => { a.media[0].cover.mimeType = 'image/jpeg'; },
    a => { a.media[0].cover.byteLength--; },
    a => { delete a.timeline.cover; },
    a => { a.media.push({ ...a.media[1], sourceId: 444 }); },
    a => { a.entries[2].fields.MediaItem = 444; },
    a => { a.entries[2].sourceId = a.timeline.sourceId; },
    a => { a.entries[2].fields.Position = -5; },
    a => { delete a.entries[2].fields.Position; },
    a => { a.entries[2].fields.ChronologicalDate = '2025-02-29'; },
    a => { a.entries[2].parentId = 999; },
    a => { a.entries = Array(5001).fill(a.entries[0]); },
  ]) {
    const archive = structuredClone(fixture);
    corrupt(archive);
    await assert.rejects(importPortable(to, archive), Error, String(corrupt));
  }
  assert.deepEqual(to.batches, []);
});

test('capture refuses incomplete, mismatched and unsupported snapshots or covers', async () => {
  for (const corrupt of [
    from => { from.contents.get(2).image.state = 'active'; },
    from => { from.contents.get(2).image.state = 'blocked'; },
    from => { from.contents.get(2).CoverImageBin.ContentType = 'image/gif'; },
    from => { delete from.contents.get(2).CoverImageBin; },
    from => { from.contents.get(2).Id = 99; },
    from => { from.rows[1].ParentId = 2; },
    from => { from.contents.get(1).CoverImageBin.Size++; },
    from => { from.cover = async () => null; },
    from => { from.cover = async id => { from.contents.get(id).revision = 'changed'; return png; }; },
  ]) {
    const from = source();
    corrupt(from);
    await assert.rejects(exportPortable(from, 1), Error, String(corrupt));
  }
});

test('URL-only covers are captured via the adapter and require no network on import', async () => {
  const from = source(), to = destination();
  from.contents.get(3).CoverImageUrl = 'https://image.tmdb.org/cover.png';
  const archive = await exportPortable(from, 1);
  assert.deepEqual(from.calls, [1, 2, 3]);
  const result = await importPortable(to, archive);
  assert.deepEqual(to.covers.get(result.mediaIds[1]), png);
  assert.equal(result.covers, 3);
});

test('quality suggests review of distinct records only and never merges repeated references', async () => {
  const from = source();
  assert.deepEqual(portableQuality(await exportPortable(from, 1)).duplicates, []);
  from.contents.set(7, owner(7, 'MediaItem', { DisplayName: ' FILM ', Subtitle: 'a', MediaType: 'movie' }));
  from.contents.set(8, owner(8, 'BookMediaItem', { DisplayName: 'Other', ISBN: '012345', MediaType: 'book', ReleaseDate: '0001-01-01' }));
  from.rows.push(entry(9, 20, 7), entry(10, 23, 8));
  const archive = await exportPortable(from, 1);
  const report = portableQuality(archive);
  assert.deepEqual(report.duplicates.map(group => group.sourceIds), [[2, 8], [3, 7]]);
  assert.deepEqual(report.missing.find(row => row.sourceId === 8).fields, ['Description', 'CoverImage', 'ReleaseDate', 'Author']);
  assert.deepEqual(report.missing.find(row => row.sourceId === 2).fields, ['Description']);
  assert.equal(validatePortable(archive).media.length, 4);
});

test('a partial receipt or mismatched readback stops the import without issuing a cover or retry', async () => {
  const fixture = await exportPortable(source(), 1);
  for (const broken of ['short', 'duplicate', 'mismatch', 'concurrent cover']) {
    const to = destination();
    const create = to.commit;
    to.commit = async commands => {
      const ids = await create(commands);
      if (broken === 'short') return ids.slice(1);
      if (broken === 'duplicate') return ids.map(() => ids[0]);
      if (broken === 'mismatch') to.contents.get(ids[0]).Name = 'unrelated';
      else to.contents.get(ids[0]).CoverImageBin = { Size: bytes };
      return ids;
    };
    await assert.rejects(importPortable(to, fixture), /receipt|verify/);
    assert.equal(to.batches.length, 1);
    assert.equal(to.covers.size, 0);
  }
});

test('import owns its reviewed values while earlier commands are pending', async () => {
  const archive = await exportPortable(source(), 1);
  const to = destination();
  const create = to.commit;
  to.commit = async commands => {
    archive.entries[0].fields.Notes = 'later edit';
    archive.entries[1].fields.EntryLabel[0] = 'flashback';
    archive.timeline.cover.bytesBase64 = '';
    return create(commands);
  };
  const result = await importPortable(to, archive);
  assert.equal(to.contents.get(result.entryIds[0]).Notes, 'Note 5');
  assert.deepEqual(to.contents.get(result.entryIds[1]).EntryLabel, ['mainstory']);
  assert.deepEqual(to.covers.get(result.timelineId), png);
});

test('empty lists and over one page of repeated occurrences retain order across batches', async () => {
  const from = source(), to = destination();
  from.rows.length = 0;
  const empty = await importPortable(to, await exportPortable(from, 1));
  assert.deepEqual(empty.entryIds, []);
  assert.deepEqual(empty.mediaIds, []);
  for (let i = 100; i >= 0; i--) from.rows.push(entry(50 + i, i, 3));
  const restored = await importPortable(to, await exportPortable(from, 1));
  assert.equal(restored.entryIds.length, 101);
  assert.deepEqual(restored.entryIds.map(id => to.contents.get(id).Position), Array.from({ length: 101 }, (_, i) => i));
  assert.deepEqual(to.batches.slice(-2).map(batch => batch.length), [100, 1]);
});

test('standalone quality scan does not fetch covers or require exportable images and links', async () => {
  const from = source();
  from.contents.get(1).Tags = JSON.stringify({ format: 'timeline-catalog/1', tags: [], links: [42], legacy: '' });
  from.contents.get(1).image.state = 'active';
  from.contents.get(3).ReleaseDate = '0001-01-01T00:00:00.000Z';
  from.contents.get(3).CoverImageUrl = 'https://example.test/cover.png';
  const report = await scanPortableQuality(from, 1);
  assert.equal(report.occurrences, 3);
  assert.equal(report.mediaCount, 2);
  assert.equal(report.mediaNames[2], 'legacy name 2');
  assert.deepEqual(report.missing.find(row => row.sourceId === 3).fields, ['Description', 'ReleaseDate']);
  assert.deepEqual(report.missing.find(row => row.sourceId === 2).fields, ['Description']);
  assert.deepEqual(report.duplicates, []);
  assert.deepEqual(from.calls, []);
});

test('catalog links, including malformed link payloads, cannot be carried across repositories', async () => {
  const from = source(), to = destination();
  const archive = await exportPortable(from, 1);
  for (const links of [[42], ['42']]) {
    const raw = JSON.stringify({ format: 'timeline-catalog/1', tags: ['tag'], links, legacy: 'old' });
    from.contents.get(1).Tags = raw;
    await assert.rejects(exportPortable(from, 1), /links|catalog/);
    archive.timeline.fields.Tags = raw;
    await assert.rejects(importPortable(to, archive), /links|catalog/);
  }
  archive.timeline.fields.Tags = JSON.stringify({ format: 'timeline-catalog/1', tags: ['tag'], links: [],
    legacy: JSON.stringify({ format: 'timeline-catalog/1', tags: [], links: [42], legacy: '' }) });
  await assert.rejects(importPortable(to, archive), /nested/);
  assert.deepEqual(to.batches, []);
});

test('standalone tags and original legacy text survive with a supported timeline schema', async () => {
  const from = source(), to = destination();
  const tags = JSON.stringify({ format: 'timeline-catalog/1', tags: ['tag'], links: [], legacy: 'old' });
  from.contents.get(1).Tags = tags;
  to.schema = async () => ({ fields: ['Tags', 'SeriesName'].map(name => ({ name, supported: true, writable: true })) });
  const result = await importPortable(to, await exportPortable(from, 1));
  assert.equal(to.contents.get(result.timelineId).Tags, tags);
  assert.equal(to.contents.get(result.timelineId).Name, result.timelineName);
});

test('optional metadata survives when supported, never disappears into an incompatible schema, and ignores empty placeholders', async () => {
  const from = source(), to = destination();
  from.contents.get(3).Year = 1999;
  from.contents.get(3).ReleaseDate = '1999-02-01';
  from.contents.get(3).ChronologicalDate = '0001-01-01T00:00:00.000Z';
  const archive = await exportPortable(from, 1);
  to.schema = async () => ({ fields: [] });
  await assert.rejects(importPortable(to, archive), /SeriesName/);
  archive.media[0].fields.SeriesName = '';
  await assert.rejects(importPortable(to, archive), /Year/);
  assert.deepEqual(to.batches, []);
  to.schema = async () => ({ fields: [{ name: 'Year', supported: true, writable: true }] });
  const withYear = await importPortable(to, archive);
  assert.equal(to.contents.get(withYear.mediaIds[1]).Year, 1999);
  archive.media[1].fields.Year = 0;
  to.schema = async () => ({ fields: [] });
  const withoutYear = await importPortable(to, archive);
  const movie = to.contents.get(withoutYear.mediaIds[1]);
  assert.equal(Object.hasOwn(movie, 'Year'), false);
  assert.equal(Object.hasOwn(to.contents.get(withoutYear.mediaIds[0]), 'SeriesName'), false);
  assert.equal(movie.ReleaseDate, '1999-02-01T00:00:00Z');
  assert.equal(movie.ChronologicalDate, null);
});
