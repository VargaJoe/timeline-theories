import assert from 'node:assert/strict';
import test from 'node:test';
import { combineTimelines, combinedLink, combinedSettings, combinedSource } from '../client/domain/combined-timelines.mjs';

function snapshots() {
  const mediaById = new Map([
    [5, { Id: 5, Type: 'BookMediaItem', PublicationYear: 2000, DisplayName: 'First book' }],
    [6, { Id: 6, Type: 'MediaItem', ReleaseDate: '2000-12-30', DisplayName: 'Film' }],
    [7, { Id: 7, Type: 'MediaItem', Year: 2001, DisplayName: 'Series' }],
  ]);
  return [
    { timeline: { Id: 1, Name: 'books' }, mediaById, entries: [
      { Id: 22, Position: 2, MediaItem: 5, Notes: 'Reread', ChronologicalDate: '1997-03-04', ArcGroup: 'Return', IsOptional: true },
      { Id: 11, Position: 1, MediaItem: 5, Notes: 'First reading', ChronologicalDate: '1990-01-01', ArcGroup: 'Opening' },
    ] },
    { timeline: { Id: 2, Name: 'screen' }, mediaById, entries: [
      { Id: 12, Position: 1, MediaItem: 6, ChronologicalDate: '1995-03-04', ArcGroup: 'Opening' },
      { Id: 13, Position: 2, MediaItem: 7, ChronologicalDate: '1997-03-04', ArcGroup: ' Return ' },
      { Id: 14, Position: 3, MediaItem: 5, Notes: 'Compare adaptation', ChronologicalDate: '2000-03-04', ArcGroup: 'Return' },
      { Id: 15, Position: 4, MediaItem: 999, ChronologicalDate: '0001-01-01T00:00:00Z' },
    ] },
  ];
}

function browserRows(sources) {
  return sources.map(({ timeline, entries, mediaById }) => ({
    timeline: { id: String(timeline.Id), name: timeline.Name },
    entries: entries.map(row => ({
      id: String(row.Id), position: row.Position, notes: row.Notes, chronologicalDate: row.ChronologicalDate,
      arcGroup: row.ArcGroup, isOptional: row.IsOptional, releaseOrderPosition: row.ReleaseOrderPosition,
      mediaItem: mediaById.get(row.MediaItem) ?? null,
    })),
  }));
}

const ids = result => result.items.map(({ entry }) => Number(entry.id ?? entry.Id));

test('book, film and series entries retain their own source, repeated references and notes', () => {
  const sources = snapshots();
  const initial = structuredClone(sources);
  const view = combineTimelines(sources);
  assert.deepEqual(ids(view), [11, 12, 13, 22, 14, 15]);
  assert.deepEqual(view.items.filter(row => row.media?.Id === 5).map(({ source, entry }) => [source.Name, entry.Notes]), [
    ['books', 'First reading'], ['books', 'Reread'], ['screen', 'Compare adaptation'],
  ]);
  assert.equal(view.items.at(-1).media, null);
  assert.deepEqual(view.arcs, ['Opening', 'Return']);
  const filtered = combineTimelines(sources, { arc: 'Return', hideOptional: true });
  assert.deepEqual(ids(filtered), [13, 14]);
  assert.equal(filtered.total, 6);
  assert.deepEqual(filtered.arcs, view.arcs);
  assert.deepEqual(ids(combineTimelines(sources, { arc: 'Missing arc' })), []);
  assert.deepEqual(sources, initial);
});

test('reader and assistant have the same ordering and filters, including manual source order and year precision', () => {
  const sources = snapshots();
  const browser = browserRows(sources);
  assert.deepEqual(ids(combineTimelines(browser, { order: 'manual' })), [11, 22, 12, 13, 14, 15]);
  assert.deepEqual(ids(combineTimelines(browser, { order: 'release' })), [12, 11, 22, 14, 13, 15]);
  for (const order of ['manual', 'story', 'release']) {
    for (const hideOptional of [false, true]) {
      for (const arc of ['', 'Opening', 'Return']) {
        const options = { order, hideOptional, arc };
        assert.deepEqual(ids(combineTimelines(browser, options)), ids(combineTimelines(sources, options)));
      }
    }
  }
});

test('release positions are evaluated globally before any filters, across all pages', () => {
  const sources = snapshots();
  const rows = sources.flatMap(source => source.entries);
  rows.forEach((row, i) => { row.ReleaseOrderPosition = 1000 - i; });
  assert.deepEqual(ids(combineTimelines(sources, { order: 'release' })), [15, 14, 13, 12, 11, 22]);
  const late = Array.from({ length: 205 }, (_, i) => ({
    Id: i + 30, Position: i + 5, MediaItem: 5, IsOptional: true, ReleaseOrderPosition: i,
  }));
  late.at(-1).ReleaseOrderPosition = rows[1].ReleaseOrderPosition;
  sources[1].entries.push(...late);
  const view = combineTimelines(sources, { order: 'release', hideOptional: true });
  assert.equal(view.total, 211);
  assert.deepEqual(ids(view), [12, 11, 14, 13, 15]);
  assert.deepEqual(ids(combineTimelines(browserRows(sources), { order: 'release', arc: 'Return' })), [22, 14, 13]);
});

test('a clean link round-trips both sources and literal arc filters, even with punctuation and a private initial query', () => {
  const options = { order: 'release', arc: 'Első & második = A+B', hideOptional: true };
  const second = 'Képek+hang & film';
  const url = new URL(combinedLink('https://site.invalid/timelines/Book%20club?q=private&order=manual#test', second, options));
  assert.equal(url.pathname, '/timelines/Book%20club');
  assert.equal(url.hash, '');
  assert.deepEqual([...url.searchParams.keys()], ['with', 'order', 'arc', 'optional']);
  assert.equal(combinedSource('Book club', url.searchParams), second);
  assert.deepEqual(combinedSettings(url.searchParams), options);
  assert.deepEqual(combinedSettings(new URLSearchParams('order=publisher')), { order: 'story', arc: '', hideOptional: false });
  assert.equal(combinedLink('https://site.invalid/timelines/first', 'second'), 'https://site.invalid/timelines/first?with=second&order=story');
});

test('duplicate, ambiguous and non-segment sources fail closed', () => {
  for (const value of ['', 'first', 'FIRST', '../second', 'a/b', 'a\\b', '#test', '?more', '..']) {
    assert.throws(() => combinedSource('first', new URLSearchParams({ with: value })));
    assert.throws(() => combinedLink('https://site.invalid/timelines/first', value));
  }
  assert.throws(() => combinedSource('first', new URLSearchParams('with=one&with=two')));
  const [a] = snapshots();
  assert.throws(() => combineTimelines([a, a]));
  assert.throws(() => combineTimelines([a]));
});
