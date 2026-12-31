import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMaintenance, previewMaintenance, scanMaintenance } from '../client/domain/maintenance.mjs';
import { exportPortable } from '../client/domain/portable.mjs';

const consolidate = { kind: 'consolidate', sourceId: 2, targetId: 3 };
const repair = { kind: 'repair', entryIds: [14, 15], targetId: 5 };
const bulk = { kind: 'bulk', entryIds: [11, 12], fields: { EntryLabel: 'cameo', IsOptional: true } };

function entry(Id, MediaItem, Position) {
  return {
    Id, MediaItem, Position, ParentId: 1, Type: 'TimelineEntry', DisplayName: 'Scene ' + Id, revision: 'r' + Id,
    ReleaseOrderPosition: 100 - Id, Notes: 'Note ' + Id, ArcGroup: 'Part A', IsOptional: false, EntryLabel: ['mainstory'],
  };
}

function fixture() {
  const content = new Map([
    [1, { Type: 'Timeline', DisplayName: 'List' }],
    [2, { Type: 'MediaItem', DisplayName: 'Original', Title: '  A FILM', MediaType: ['movie'] }],
    [3, { Type: 'MediaItem', DisplayName: 'Second edition', Title: 'A Film', MediaType: 'movie' }],
    [4, { Type: 'MediaItem', DisplayName: 'Film', Title: 'A Film', Subtitle: 'A sequel', MediaType: 'movie' }],
    [5, { Type: 'BookMediaItem', DisplayName: 'Novel', MediaType: 'book' }],
    [6, { Type: 'Timeline', DisplayName: 'Other list' }],
  ]);
  const rows = [
    entry(11, 2, 20), entry(12, 2, 10), entry(13, 3, 10), entry(14, null, 25), entry(15, 70, 30),
    entry(16, 71, 40), entry(17, 4, 50), entry(18, 70, 60), { ...entry(19, 2, 1), ParentId: 6 },
  ];
  const errors = new Map([[70, 404], [71, 403]]);
  const reads = [], writes = [];
  return {
    content, rows, errors, reads, writes,
    async read(id) {
      reads.push(id);
      if (errors.has(id)) throw Object.assign(new Error('Read failed'), { status: errors.get(id) });
      if (content.has(id)) return { Id: id, revision: 'r' + id, CoverImageBin: null, image: { state: 'legacy' }, ...content.get(id) };
    },
    async entries(id) { return structuredClone(rows.filter(row => row.ParentId === id)); },
    async schema(type) {
      assert.equal(type, 'TimelineEntry');
      return { fields: ['MediaItem', 'EntryLabel', 'Importance', 'ArcGroup', 'IsOptional'].map(name =>
        ({ name, supported: true, writable: true })) };
    },
    async commit(commands) {
      writes.push(commands);
      return commands.map(({ action, targetId, expectedRevision, fields }) => {
        assert.equal(action, 'update');
        const row = rows.find(row => row.Id === targetId);
        assert.equal(row.revision, expectedRevision);
        Object.assign(row, fields);
        return targetId;
      });
    },
  };
}

test('scan separates unreadable references from candidates and reads each distinct work once', async () => {
  const site = fixture();
  site.rows.push(entry(20, 6, 70), entry(21, -1, 80));
  const report = await scanMaintenance(site, 1);
  assert.equal(report.occurrences, 10);
  assert.equal(report.mediaCount, 3);
  assert.deepEqual(report.duplicates, [
    { sourceIds: [2, 3], titles: ['Original', 'Second edition'], reason: 'Matching media type and title' },
  ]);
  assert.deepEqual(report.broken.map(row => [row.entryId, row.mediaId, row.reason, row.repairable]), [
    [14, null, 'missing', true], [15, 70, 'unavailable', true], [16, 71, 'unavailable', false],
    [18, 70, 'unavailable', true], [20, 6, 'invalid', true], [21, null, 'invalid', false],
  ]);
  assert.deepEqual(site.reads, [1, 2, 3, 70, 71, 4, 6]);
  assert.deepEqual(site.writes, []);
  await assert.rejects(exportPortable(site, 1));
});

test('scan stops on lookup failures, inconsistent snapshots and malformed membership', async () => {
  for (const corrupt of [
    site => site.errors.set(70, 503),
    site => site.errors.set(70, 401),
    site => { site.content.get(2).Id = 99; },
    site => site.rows.push(site.rows[0]),
    site => { site.entries = async () => site.rows; },
  ]) {
    const site = fixture();
    corrupt(site);
    await assert.rejects(scanMaintenance(site, 1));
    assert.deepEqual(site.writes, []);
  }
});

test('consolidation only relinks this timeline, preserving shared originals, repetition, notes and both orders', async () => {
  const site = fixture();
  const original = structuredClone(site.content), expected = structuredClone(site.rows);
  const plan = await previewMaintenance(site, 1, consolidate);
  assert.deepEqual(site.writes, []);
  assert.equal(plan.targetTitle, 'Second edition');
  assert.deepEqual(plan.changes.map(row => [row.entryId, row.before, row.after]),
    [[12, { MediaItem: 2 }, { MediaItem: 3 }], [11, { MediaItem: 2 }, { MediaItem: 3 }]]);
  const saved = JSON.parse(JSON.stringify(plan));
  assert.deepEqual(await applyMaintenance(site, Object.fromEntries(Object.entries(saved).reverse())), [12, 11]);
  expected[0].MediaItem = expected[1].MediaItem = 3;
  assert.deepEqual(site.rows, expected);
  assert.deepEqual(site.content, original);
  assert.deepEqual((await scanMaintenance(site, 1)).duplicates, []);
  await assert.rejects(applyMaintenance(site, plan));
  assert.equal(site.writes.length, 1);
});

test('repair needs explicit selected occurrences and a readable media target, including an unused book', async () => {
  const site = fixture();
  const plan = await previewMaintenance(site, 1, repair);
  assert.deepEqual(plan.changes.map(row => row.before.MediaItem), [null, 70]);
  assert.deepEqual(await applyMaintenance(site, plan), [14, 15]);
  assert.deepEqual(site.rows.filter(row => row.MediaItem === 5).map(row => row.Id), [14, 15]);
  assert.deepEqual((await scanMaintenance(site, 1)).broken.map(row => row.entryId), [16, 18]);
});

test('no relinking of denied or recovered references, readable occurrences or unverified duplicates', async () => {
  const site = fixture();
  for (const request of [
    { ...repair, entryIds: [16] }, { ...repair, entryIds: [14, 12] }, { ...repair, entryIds: [19] },
    { ...repair, targetId: 6 }, { ...repair, targetId: 71 }, { ...repair, targetId: 70 },
    { ...consolidate, targetId: 2 }, { ...consolidate, targetId: 4 }, { ...consolidate, targetId: 5 },
  ]) await assert.rejects(previewMaintenance(site, 1, request));
  const plan = await previewMaintenance(site, 1, repair);
  site.errors.set(70, 403);
  await assert.rejects(applyMaintenance(site, plan), /access/);
  site.errors.delete(70);
  site.content.set(70, site.content.get(2));
  await assert.rejects(applyMaintenance(site, plan), /unavailable references/);
  delete site.rows[3].MediaItem;
  await assert.rejects(previewMaintenance(site, 1, { ...repair, entryIds: [14] }), /access/);
  assert.deepEqual(site.writes, []);
});

test('bulk corrections skip unchanged choices and only write explicitly changed fields', async () => {
  const site = fixture();
  site.rows[0].EntryLabel = ['cameo'];
  site.rows[1].IsOptional = true;
  const plan = await previewMaintenance(site, 1, bulk);
  assert.deepEqual(plan.changes.map(row => row.after), [{ EntryLabel: 'cameo' }, { IsOptional: true }]);
  assert.deepEqual(await applyMaintenance(site, plan), [12, 11]);
  assert.deepEqual(await applyMaintenance(site, await previewMaintenance(site, 1, bulk)), []);
  assert.equal(site.writes.length, 1);
  for (const fields of [
    { Name: 'renamed' }, { Position: 3 }, { Notes: '' }, { ReleaseOrderPosition: 1 }, { MediaItem: 5 },
    { EntryLabel: 'unknown' }, { Importance: [] }, { ArcGroup: 4 }, { IsOptional: 'true' }, {},
  ]) await assert.rejects(previewMaintenance(site, 1, { ...bulk, fields }));
  for (const entryIds of [[], [11, 11], [11, 19], [11, '12']]) {
    await assert.rejects(previewMaintenance(site, 1, { ...bulk, entryIds }));
  }
  site.schema = async () => ({ fields: [{ name: 'EntryLabel', supported: true, writable: true, choices: ['other'] }] });
  await assert.rejects(previewMaintenance(site, 1, bulk), /Unsupported choice/);
  assert.equal(site.writes.length, 1);
});

test('apply rechecks duplicate membership, revisions, schema, selection and reviewed values before committing', async () => {
  for (const change of [
    site => { site.rows[0].revision = 'changed'; },
    site => { site.content.get(1).revision = 'changed'; },
    site => { site.content.get(2).revision = 'changed'; },
    site => { site.content.get(3).revision = 'changed'; },
    site => { site.content.get(3).Title = 'New'; },
    site => { site.rows.push(entry(20, 2, 70)); },
    site => { site.schema = async () => ({ fields: [] }); },
    (site, plan) => { plan.changes[0].after.Notes = 'injected'; },
    (site, plan) => { plan.changes.pop(); },
    (site, plan) => { plan.request.targetId = 4; },
  ]) {
    const site = fixture(), plan = await previewMaintenance(site, 1, consolidate);
    change(site, plan);
    await assert.rejects(applyMaintenance(site, plan));
    assert.deepEqual(site.writes, []);
  }
});

test('a short, reordered or mismatched receipt never triggers an automatic retry', async () => {
  for (const ids of [[12], [11, 12], [12, 12]]) {
    const site = fixture();
    site.commit = async commands => { site.writes.push(commands); return ids; };
    await assert.rejects(applyMaintenance(site, await previewMaintenance(site, 1, bulk)), /receipt/);
    assert.equal(site.writes.length, 1);
  }
});

test('a healthy catalog uses one batch for distinct media and falls back only on missing targets', async () => {
  const site = fixture();
  site.rows.splice(3);
  const batches = [];
  site.readMany = async ids => {
    batches.push(ids);
    return ids.map(Id => ({ Id, ...site.content.get(Id) }));
  };
  const report = await scanMaintenance(site, 1);
  assert.deepEqual(batches, [[2, 3]]);
  assert.equal(report.duplicates.length, 1);
  assert.deepEqual(site.reads, [1]);
  site.readMany = async () => { throw Object.assign(new Error('Missing record'), { status: 404 }); };
  assert.equal((await scanMaintenance(site, 1)).mediaCount, 2);
  assert.deepEqual(site.reads, [1, 1, 2, 3]);
});
