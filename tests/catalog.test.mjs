import assert from 'node:assert/strict';
import test from 'node:test';
import { bulkUpdateEntries, cloneTimeline, readCatalogTags, updateCatalogTags } from '../client/domain/catalog.mjs';
import { validateFields } from '../client/domain/content.mjs';

function fixture() {
  const contents = new Map(), commits = [], reads = [];
  const add = (Id, Type, fields) => contents.set(Id, { Id, Type, Name: 'original-' + Id, revision: 'v1', ...fields });
  add(1, 'Timeline', {
    DisplayName: 'Full list', IsVisible: true, TimelineType: ['chronological'], SortOrder: ['release'],
    Tags: 'drama, science fiction', Description: 'Intro', CoverImageUrl: 'https://example.org/poster.jpg',
  });
  add(2, 'Timeline', { DisplayName: 'Related' });
  add(3, 'MediaItem', { DisplayName: 'Film' });
  add(4, 'BookMediaItem', { DisplayName: 'Book' });
  for (const [Id, Position, MediaItem] of [[13, 30, 3], [12, 10, 4], [11, 10, 3]]) {
    add(Id, 'TimelineEntry', {
      DisplayName: 'Scene ' + Id, ParentId: 1, MediaItem, Position, Description: 'Description ' + Id,
      Notes: 'Note ' + Id, ChronologicalDate: '2000-01-01T10:00:00Z', ChronologicalDescription: 'Beginning',
      EntryLabel: ['mainstory'], IsOptional: Id === 12, ArcGroup: 'Arc', Importance: ['important'],
      ReleaseOrderPosition: 20 - Id, CreatedBy: 66,
    });
  }
  add(14, 'TimelineEntry', { ParentId: 2, MediaItem: 4, Position: 1 });
  let next = 100;
  return {
    contents, commits, reads,
    async read(id) { reads.push(id); return structuredClone(contents.get(id)); },
    async entries(id) { return structuredClone([...contents.values()].filter(row => row.ParentId === id)); },
    async commit(commands) {
      commits.push(commands);
      return commands.map(command => {
        if (command.action === 'create') {
          const fields = validateFields(command.type, command.fields, { create: true });
          add(++next, command.type, { ...fields, ParentId: command.parentId });
          return next;
        }
        assert.equal(command.action, 'update');
        const row = contents.get(command.targetId);
        assert.equal(command.expectedRevision, row.revision);
        Object.assign(row, validateFields(row.Type, command.fields), { revision: row.revision + '+' });
        return command.targetId;
      });
    },
  };
}

test('full and short copies have independent names and order, preserve repeated occurrences and share only their works', async () => {
  const adapter = fixture();
  const source = structuredClone(adapter.contents);
  const full = await cloneTimeline(adapter, 1, { title: ' Full cut ' });
  const short = await cloneTimeline(adapter, 1, { title: 'Short cut', skipOptional: true });
  assert.equal(full.skipped, 0);
  assert.equal(short.skipped, 1);
  const timeline = await adapter.read(full.timelineId);
  assert.equal(timeline.DisplayName, 'Full cut');
  assert.equal(timeline.IsVisible, false);
  for (const field of ['TimelineType', 'SortOrder', 'Description', 'Tags', 'CoverImageUrl']) {
    assert.deepEqual(timeline[field], source.get(1)[field]);
  }
  const entries = await adapter.entries(full.timelineId);
  assert.deepEqual(entries.map(row => row.Id), full.entryIds);
  assert.deepEqual(entries.map(row => row.MediaItem), [3, 4, 3]);
  for (const [index, row] of entries.entries()) {
    assert.equal(row.Position, index + 1);
    assert.equal(row.CreatedBy, undefined);
    for (const key of ['DisplayName', 'Description', 'ChronologicalDate', 'ChronologicalDescription', 'Notes',
      'EntryLabel', 'IsOptional', 'ArcGroup', 'Importance', 'ReleaseOrderPosition']) {
      assert.deepEqual(row[key], source.get(11 + index)[key]);
    }
  }
  const cut = await adapter.entries(short.timelineId);
  assert.deepEqual(cut.map(row => [row.Position, row.MediaItem, row.Notes]), [[1, 3, 'Note 11'], [2, 3, 'Note 13']]);
  assert.equal(adapter.reads.filter(id => id === 3).length, 2, 'verify one shared media reference per copy');
  const all = [...adapter.contents.values()];
  assert.equal(new Set(all.map(row => row.Name)).size, all.length);
  assert.equal(all.filter(row => row.Type.endsWith('MediaItem')).length, 2);
  await bulkUpdateEntries(adapter, short.timelineId, [short.entryIds[0]], { ArcGroup: 'New arc' });
  for (const [id, row] of source) assert.deepEqual(adapter.contents.get(id), row);
});

test('an empty source or an entirely optional cut creates only the private parent', async () => {
  for (const empty of [true, false]) {
    const adapter = fixture();
    for (const id of [11, 12, 13]) {
      if (empty) adapter.contents.delete(id);
      else adapter.contents.get(id).IsOptional = true;
    }
    const result = await cloneTimeline(adapter, 1, { title: 'Empty', skipOptional: true });
    assert.deepEqual(result.entryIds, []);
    assert.equal(result.skipped, empty ? 0 : 3);
    assert.equal(adapter.commits.length, 1);
    assert.equal(adapter.commits[0].length, 1);
    assert.equal(adapter.contents.get(result.timelineId).IsVisible, false);
  }
});

test('invalid references or source membership stop the copy before any save', async () => {
  for (const corrupt of [
    adapter => adapter.contents.delete(4),
    adapter => { adapter.contents.get(11).MediaItem = 2; },
    adapter => { adapter.contents.get(3).Id = 4; },
    adapter => { adapter.entries = async () => [adapter.contents.get(14)]; },
    adapter => { adapter.entries = async () => [adapter.contents.get(11), adapter.contents.get(11)]; },
    adapter => { adapter.contents.get(1).Tags = JSON.stringify({ format: 'timeline-catalog/1', tags: [], links: [9], legacy: '' }); },
  ]) {
    const adapter = fixture();
    corrupt(adapter);
    await assert.rejects(cloneTimeline(adapter, 1, { title: 'Copy' }), { code: 'invalid_catalog' });
    assert.deepEqual(adapter.commits, []);
  }
});

test('unexpected save results stop the copy without writing to the original or retrying', async () => {
  const adapter = fixture();
  const commit = adapter.commit;
  adapter.commit = async commands => commands[0].type === 'Timeline' ? commit(commands) : [1, 2, 3];
  await assert.rejects(cloneTimeline(adapter, 1, { title: 'Copy' }), { code: 'catalog_copy_incomplete', details: { timelineId: 101 } });
  assert.equal(adapter.commits.length, 1);
  assert.equal((await adapter.entries(1)).length, 3);
});

test('bulk edits validate the entire selection, guard revisions and skip unchanged fields', async () => {
  const adapter = fixture();
  for (const ids of [[], [11, 11], [11, 14], [11, 999]]) {
    await assert.rejects(bulkUpdateEntries(adapter, 1, ids, { ArcGroup: 'Act 1' }));
  }
  await assert.rejects(bulkUpdateEntries(adapter, 1, [12], { MediaItem: 3 }));
  await assert.rejects(bulkUpdateEntries(adapter, 1, [12], { IsOptional: 'true' }));
  assert.deepEqual(await bulkUpdateEntries(adapter, 1, [12], { IsOptional: true }), []);
  assert.deepEqual(adapter.commits, []);
  assert.deepEqual(await bulkUpdateEntries(adapter, 1, [11, 12], { ArcGroup: 'Act 1', IsOptional: true }), [11, 12]);
  assert.deepEqual(adapter.commits[0], [
    { action: 'update', targetId: 11, expectedRevision: 'v1', fields: { ArcGroup: 'Act 1', IsOptional: true } },
    { action: 'update', targetId: 12, expectedRevision: 'v1', fields: { ArcGroup: 'Act 1' } },
  ]);
  assert.equal(adapter.contents.get(13).ArcGroup, 'Arc');
});

test('catalog tags preserve unrelated text, support checked cross-references and restore legacy data on clear', async () => {
  for (const legacy of ['  Sci Fi , family\r\n', '{"other":"untouched"}', '{"format":"timeline-catalog/1","extra":3}', '{incomplete']) {
    const adapter = fixture();
    adapter.contents.get(1).Tags = legacy;
    const saved = await updateCatalogTags(adapter, 1, { tags: [' One ', 'one', 'Two'], links: [2, 2], expectedRevision: 'v1' });
    assert.deepEqual(saved, { tags: ['One', 'Two'], links: [2], legacy });
    assert.deepEqual(readCatalogTags(adapter.contents.get(1).Tags), saved);
    assert.equal(adapter.reads.filter(id => id === 2).length, 1);
    await assert.rejects(updateCatalogTags(adapter, 1, { tags: [], expectedRevision: 'v1' }), { code: 'revision_conflict' });
    assert.deepEqual(await updateCatalogTags(adapter, 1, { tags: [] }), { tags: [], links: [2], legacy });
    await updateCatalogTags(adapter, 1, { links: [] });
    assert.equal(adapter.contents.get(1).Tags, legacy);
  }
});

test('self-links, media links, inaccessible targets and attempts to replace legacy values cannot write', async () => {
  const adapter = fixture();
  for (const change of [{ links: [1] }, { links: [2, 3] }, { links: [99] }, { links: ['2'] },
    { legacy: 'new' }, { tags: [''] }, { tags: ['x'.repeat(1001)] }]) {
    await assert.rejects(updateCatalogTags(adapter, 1, change));
  }
  assert.deepEqual(adapter.commits, []);
});
