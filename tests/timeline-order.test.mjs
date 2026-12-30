import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from '../client/node_modules/typescript/lib/typescript.js';

// Use the reader and order functions together, substituting only their SDK dependencies.
const files = ['services/contentValues', 'services/timelineDetailReader', 'pages/timelineOrder', 'pages/moveOccurrence'];
const source = files.map(file => fs.readFileSync(new URL('../client/' + file + '.ts', import.meta.url), 'utf8')
  .replace(/^import .* from .*;\r?$/gm, '')).join('\n');
const fixture = [
  fs.readFileSync(new URL('../client/domain/entry-order.mjs', import.meta.url), 'utf8'),
  "const timelinesPath = '/Timelines', mediaLibraryPath = '/MediaLibrary', safeName = name => name;",
  "const TIMELINE_ENTRY_CONTENT_TYPE = 'TimelineEntry', MEDIA_ITEM_CONTENT_TYPE = 'MediaItem', BOOK_CONTENT_TYPE = 'BookMediaItem';",
  'const captureOperationContext = () => () => {}, readPresentations = async () => new Map();',
  'export const reader = {};',
];
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { reader, moveOccurrence, occurrenceId, readTimelineEntryPages, visibleEntries, resolveOrder, orderParams, readerLink, timelineListSearch } =
  await import('data:text/javascript;base64,' + Buffer.from(fixture.join('\n') + compiled.outputText).toString('base64'));

test('default and shared views preserve the selected order across readers without forwarding private queries', () => {
  const params = new URLSearchParams('filter=a&tag=one&tag=two&order=story');
  assert.equal(orderParams(params, 'release').toString(), 'filter=a&tag=one&tag=two&order=release');
  assert.equal(params.get('order'), 'story');
  for (const publisher of [true, false]) {
    for (const invalid of [null, '', 'other', 'publisher']) {
      assert.equal(resolveOrder(invalid, publisher), publisher ? 'publisher' : 'manual');
    }
    for (const order of ['manual', 'release', 'story', ...(publisher ? ['publisher'] : [])]) {
      const link = readerLink('https://example.org/timelines/a%20b?q=personal&order=story#anchor', order);
      assert.equal(link, 'https://example.org/timelines/a%20b?order=' + order);
      assert.equal(resolveOrder(new URL(link).searchParams.get('order'), publisher), order);
    }
  }
  assert.equal(timelineListSearch({ q: 'a & b', filter: 's' }), 'q=a+%26+b');
  assert.equal(timelineListSearch({ q: '', filter: 'all' }), 'filter=all');
  assert.equal(timelineListSearch(null), '');
});

const ids = rows => rows.map(row => row.id);
test('normal and publisher defaults stream in SDK order, manual on a publisher series uses position then numeric ID', () => {
  const rows = [{ id: '12', position: 2 }, { id: '10', position: 1 }, { id: '2', position: 1 }];
  assert.equal(visibleEntries(rows, 'publisher', true, false), rows);
  assert.equal(visibleEntries(rows, 'manual', false, false), rows);
  assert.deepEqual(visibleEntries(rows, 'manual', true, false), []);
  assert.deepEqual(ids(visibleEntries(rows, 'manual', true, true)), ['2', '10', '12']);
  assert.deepEqual(ids(rows), ['12', '10', '2']);
});

test('release positions win only when the entire sequence is valid and unambiguous', () => {
  const rows = [
    { id: '9', position: 1, releaseOrderPosition: 10, mediaItem: { PublicationYear: 2000 } },
    { id: '3', position: 2, releaseOrderPosition: 0, mediaItem: { PublicationYear: 2001 } },
  ];
  assert.deepEqual(ids(visibleEntries(rows, 'release', false, true)), ['3', '9']);
  for (const value of [undefined, null, 0, -1, 0.1]) {
    rows[0].releaseOrderPosition = value;
    assert.deepEqual(ids(visibleEntries(rows, 'release', false, true)), ['9', '3']);
  }
});

test('partial dates, invalid dates, unknown references and equal dates produce deterministic ranks', () => {
  const rows = [
    { id: '7', position: 1, mediaItem: null },
    { id: '11', position: 2, mediaItem: { ReleaseDate: '2000-01-01T00:00:00' } },
    { id: '3', position: 2, mediaItem: { ReleaseDate: '2000-01-01T01:00:00+01:00' } },
    { id: '4', position: 3, mediaItem: { ReleaseDate: '0001-01-01T00:00:00Z', PublicationYear: 2000 } },
    { id: '5', position: 4, mediaItem: { ReleaseDate: '2000-12-31T23:59:59.999Z' } },
    { id: '6', position: 5, mediaItem: { ReleaseDate: '2001-01-01' } },
    { id: '8', position: 6, mediaItem: { ReleaseDate: '1900-02-29', PublicationYear: 0 } },
    { id: '1', position: 7, mediaItem: { ReleaseDate: 'not a date' } },
  ];
  assert.deepEqual(ids(visibleEntries(rows, 'release', false, true)), ['3', '11', '5', '4', '6', '7', '8', '1']);
});

test('a late duplicate changes the entire release order across SDK pages while repeated works keep their own story dates and notes', async () => {
  const path = '/Timelines/sample';
  const media = { Id: 41, Name: 'shared', Path: '/MediaLibrary/shared', Type: 'MediaItem', Year: 2000 };
  const rows = Array.from({ length: 205 }, (_, i) => ({
    Id: i + 1, Position: i + 1, Name: String(i), Path: path + '/' + i, Type: 'TimelineEntry',
    MediaItem: i === 204 ? [media] : media, Notes: 'note ' + i,
    ReleaseOrderPosition: 205 - i,
    ChronologicalDate: i === 204 ? '1920-01-01' : i === 0 ? '1970-01-01' : '0001-01-01T00:00:00',
  }));
  rows[203].ReleaseOrderPosition = 1;
  rows[129].MediaItem = { ...media, Id: 42, Type: 'BookMediaItem', PublicationYear: 1950 };
  rows[102].MediaItem = { ...media, Id: 43, ReleaseDate: '1950-12-31' };
  const skips = [];
  reader.loadCollection = ({ oDataOptions: { select, orderby, top, skip } }) => {
    assert.deepEqual(orderby, ['Position', 'Id']);
    for (const key of ['ChronologicalDate', 'ReleaseOrderPosition', 'MediaItem/ReleaseDate', 'MediaItem/Year', 'MediaItem/PublicationYear']) {
      assert.ok(select.includes(key));
    }
    skips.push(skip);
    return { d: { results: rows.slice(skip, skip + top), __count: rows.length } };
  };
  const entries = [];
  for await (const page of readTimelineEntryPages({ name: 'sample', id: '77' }, new AbortController().signal)) {
    entries.push(...page);
    for (const order of ['story', 'release']) assert.deepEqual(visibleEntries(entries, order, false, false), []);
  }
  assert.deepEqual(skips, [0, 100, 200]);
  const story = visibleEntries(entries, 'story', false, true);
  assert.deepEqual(story.slice(0, 2).map(row => [row.mediaItem.Id, row.notes]), [[41, 'note 204'], [41, 'note 0']]);
  const release = visibleEntries(entries, 'release', false, true);
  assert.deepEqual(ids(release.slice(0, 4)), ['103', '130', '1', '2']);
  assert.equal(new Set(ids(release)).size, rows.length);
  assert.deepEqual(ids(entries.slice(0, 2)), ['1', '2']);
});

test('return targets identify an occurrence independently of its rank and shared media', () => {
  const entry = { id: '32', timelineId: 7, mediaItem: { Id: 41 }, position: 1 };
  assert.equal(occurrenceId(entry), occurrenceId({ ...entry, position: 4 }));
  assert.notEqual(occurrenceId(entry), occurrenceId({ ...entry, id: '33' }));
  assert.notEqual(occurrenceId(entry), occurrenceId({ ...entry, timelineId: 8 }));
});

test('manual draft moves only the requested occurrence without reordering the reader', () => {
  const rows = [{ id: 8, mediaId: 1 }, { id: 9, mediaId: 2 }, { id: 10, mediaId: 1 }];
  const moved = moveOccurrence(rows, 2, 0);
  assert.deepEqual(moved.map(row => row.id), [10, 8, 9]);
  assert.equal(moved[0], rows[2]);
  assert.deepEqual(rows.map(row => row.id), [8, 9, 10]);
  assert.deepEqual(moveOccurrence(moved, 0, 2), rows);
  for (const [from, to] of [[0, -1], [2, 3], [3, 0], [1, 1]]) {
    assert.equal(moveOccurrence(rows, from, to), rows);
  }
});
