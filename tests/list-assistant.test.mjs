import { execute } from '../scripts/assistant.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFilm, timelineName, order } from '../scripts/list-assistant.mjs';

test('a continuation link stays on the configured timeline route', () => {
  const base = 'https://example.test/api/v1';
  assert.equal(timelineName('https://example.test/timelines/my-list?order=story', base), 'my-list');
  for (const url of ['https://example.test/timelines/x?with=y', 'https://other.test/timelines/x', 'https://example.test/timelines/a%2Fb',
    'https://example.test/media-library/film', 'https://example.test/timelines/x%5Cy']) {
    assert.throws(() => timelineName(url, base));
  }
});
test('film matching distinguishes release dates and stops on uncertain identity', () => {
  const movie = { Id: 12, Type: 'MediaItem', DisplayName: 'Echo', MediaType: ['movie'], ReleaseDate: '2002-10-10' };
  const brief = { title: 'echo', year: 2002 };
  assert.equal(matchFilm([movie, { ...movie, Id: 15, ReleaseDate: '1971-02-02' }], brief), 12);
  assert.throws(() => matchFilm([movie, { ...movie, Id: 14 }], brief), /Ambiguous/);
  assert.throws(() => matchFilm([{ ...movie, ReleaseDate: null }], brief), /Ambiguous/);
  assert.equal(matchFilm([{ ...movie, MediaType: 'book' }], brief), undefined);
  assert.equal(matchFilm([movie], { title: 'Echo', releaseDate: '2001-01-01' }), undefined);
  assert.throws(() => matchFilm([movie], { ...brief, releaseDate: '2001-01-01' }), /conflicting/);
  assert.throws(() => matchFilm([{ ...movie, ReleaseDate: '0001-01-01' }], brief), /Ambiguous/);
});
test('stale notes after reorder require a fresh read before another edit', async () => {
  const calls = [];
  const first = { Id: 2, Notes: 'Intro' }, last = { Id: 3, Notes: 'Finale' };
  const site = {
    lookup: async () => ({ Id: 10 }),
    entries: async () => calls.length ? [last, { ...first, Notes: 'Revised' }] : [first, last],
    commit: async commands => calls.push(...commands),
  };
  await assert.rejects(execute(site, { action: 'edit', order: [3,2], notes: { 2: 'Afterword' } }), /changed note/);
  assert.deepEqual(calls.map(item => item.action), ['order']);
});
test('a reorder targets distinct occurrences of one film', () => {
  const rows = [6, 5].map(Id => ({ Id, MediaItem: 4, revision: 'v' + Id }));
  assert.deepEqual(order(3, rows).entries, [{ id: 6, revision: 'v6' }, { id: 5, revision: 'v5' }]);
});

test('catalog maintenance leaves unknown binary lengths untouched', async () => {
  const commands = [];
  const site = {
    lookup: async () => ({ Id: 2, CoverImageBin: { Size: null }, image: { state: 'legacy' } }),
    commit: async batch => commands.push(...batch),
  };
  await execute(site, { action: 'fill-covers', lists: [{ link: 'existing' }] });
  assert.equal(commands.length, 0);
});
