import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderService } from '../client/api/providers.mjs';
import { configuredKeyPaths, resolveProviderKeys } from '../client/api/provider-secrets.mjs';

const movie = { Title: 'Example', MediaType: 'movie', Year: 2000 };
const series = { Title: 'Example', MediaType: ['tvseries'], ReleaseDate: '2000-09-20T00:00:00Z' };
const show = { id: 8, name: 'Example', premiered: '2000-09-20', summary: '<p>A <b>series</b>.</p>',
  image: { original: 'https://static.tvmaze.com/uploads/images/original/1/2.jpg' } };
const claim = value => ({ mainsnak: { datavalue: { value } } });
const film = (id, year) => ({
  id, labels: { mul: { value: 'Example' } }, descriptions: { en: { value: year + ' film' } },
  claims: {
    P31: [claim({ id: 'Q11424' })],
    P577: [claim({ time: '+2019-02-01T00:00:00Z', precision: 11 }), claim({ time: '+' + year + '-01-01T00:00:00Z', precision: 11 })],
    P18: [claim('Still.jpg')], P3383: [claim('Poster.jpg')],
  },
});
const image = {
  thumburl: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/Poster.jpg',
  descriptionurl: 'https://commons.wikimedia.org/wiki/File:Poster.jpg',
  extmetadata: { LicenseShortName: { value: 'Public domain' }, Copyrighted: { value: 'False' }, AttributionRequired: { value: 'false' } },
};
function fixture({ shows = [show], films = [film('Q1', 2000)], poster = image, seasons, episode, query = 'Example' } = {}) {
  const calls = [], checks = [];
  const service = createProviderService({ keys: { trakt: 'fixture' }, maxAttempts: 1, fetchImpl: async (url, options) => {
    const { host, pathname, searchParams } = new URL(url);
    calls.push(host);
    assert.equal(checks.length, calls.length);
    assert.equal(options.redirect, 'error');
    assert.ok(!JSON.stringify([url, options.headers]).includes('fixture'));
    if (host === 'api.tvmaze.com') {
      if (pathname === '/shows/8/seasons') return Response.json(seasons);
      if (pathname === '/shows/8/episodebynumber') {
        assert.equal(searchParams.get('season'), '2');
        assert.equal(searchParams.get('number'), '3');
        return Response.json(episode);
      }
      assert.equal(pathname, '/search/shows');
      assert.equal(searchParams.get('q'), query);
      return Response.json(shows.map(show => ({ show })));
    }
    if (host === 'commons.wikimedia.org') {
      assert.equal(searchParams.get('titles'), 'File:Poster.jpg');
      return Response.json({ query: { pages: [{ imageinfo: [poster] }] } });
    }
    assert.equal(host, 'www.wikidata.org');
    if (searchParams.get('action') === 'wbsearchentities') {
      assert.equal(searchParams.get('search'), 'Example');
      return Response.json({ search: films.map(({ id }) => ({ id, label: 'Example', description: 'film' })) });
    }
    assert.equal(searchParams.get('ids'), films.map(f => f.id).join('|'));
    return Response.json({ entities: Object.fromEntries(films.map(f => [f.id, f])) });
  } });
  const lookup = (mediaItem, preferredSources) => service.execute('media.lookup', { mediaItem, preferredSources },
    { beforeFetch: ({ source }) => checks.push(source) });
  return { lookup, service, calls, checks };
}

test('default keyless film lookup verifies the remake, release and Commons poster on separate authorized requests', async () => {
  const { lookup, checks, service } = fixture({ films: [film('Q1', 1980), film('Q2', 2000)] });
  const data = await lookup({ ...movie, ExternalLinks: '{"trakt":1}' });
  assert.equal(service.status().wikidata.configured, true);
  assert.equal(data.releaseDate, '2000-01-01');
  assert.equal(data.coverImageUrl, image.thumburl);
  assert.deepEqual(data.sources.map(s => s.url), ['https://www.wikidata.org/wiki/Q2', image.descriptionurl]);
  assert.deepEqual(checks, ['wikidata', 'wikidata', 'commons']);
});

test('ambiguous films, reissues, non-film entities, inconsistent dates and mismatched IDs never supply posters', async () => {
  const { lookup, calls } = fixture({ films: [film('Q1', 1980), film('Q2', 2000)] });
  assert.equal(await lookup({ ...movie, Title: 'Example (1990)' }), null);
  assert.equal(calls.length, 0);
  assert.equal(await lookup({ ...movie, Year: 0 }), null);
  assert.equal(await lookup({ ...movie, Year: 2019 }), null);
  assert.equal(await lookup({ ...movie, ExternalLinks: '{"imdb":"tt123"}' }), null);
  assert.ok(!calls.includes('commons.wikimedia.org'));
  const other = film('Q1', 2000);
  other.claims.P31 = [claim({ id: 'Q482994' })];
  assert.equal(await fixture({ films: [other] }).lookup(movie), null);
});

test('film metadata remains usable without an eligible poster', async () => {
  for (const poster of [{ ...image, extmetadata: {} }, { ...image, thumburl: 'https://example.com/image.jpg' }]) {
    const data = await fixture({ poster }).lookup(movie);
    assert.equal(data.coverImageUrl, undefined);
    assert.equal(data.year, 2000);
    assert.equal(data.sources.length, 1);
  }
  const still = film('Q1', 2000);
  delete still.claims.P3383;
  const { lookup, checks } = fixture({ films: [still] });
  assert.equal((await lookup(movie)).coverImageUrl, undefined);
  assert.deepEqual(checks, ['wikidata', 'wikidata']);
});

test('TVmaze matches the series premiere year, retains credit and refuses ambiguous or unrelated candidates', async () => {
  const { lookup, checks } = fixture({ shows: [{ ...show, id: 7, premiered: '1980-01-01' }, show] });
  const data = await lookup(series);
  assert.equal(data.coverImageUrl, show.image.original);
  assert.equal(data.year, 2000);
  assert.equal(data.sources[0].url, 'https://www.tvmaze.com/shows/8');
  assert.equal(data.description, 'A series.');
  assert.deepEqual(checks, ['tvmaze']);
  assert.equal(await lookup({ ...series, ReleaseDate: undefined }), null);
  assert.equal(await fixture({ shows: [{ ...show, name: 'Ex' }] }).lookup(series), null);
  assert.equal(await fixture({ shows: [{ ...show, premiered: null }] }).lookup(series), null);
  assert.equal(await lookup({ ...series, MediaType: 'episode' }, ['tvmaze']), null);
  assert.equal(await lookup(movie, ['tvmaze']), null);
  assert.equal(await lookup(series, ['wikidata']), null);
});

test('TVmaze uses only the requested season, including its own artwork, date and source', async () => {
  const media = { Title: '', DisplayName: 'Example (2000) Season 1', MediaType: ['tvseason'] };
  const season = { number: 1, id: 21, premiereDate: '2000-09-21', url: 'https://www.tvmaze.com/seasons/21/example-season-1',
    image: { medium: 'https://static.tvmaze.com/uploads/images/medium_portrait/1/3.jpg' } };
  const { lookup, checks } = fixture({ seasons: [{ ...season, number: 2, id: 22 }, season] });
  const data = await lookup(media);
  assert.equal(data.title, media.DisplayName);
  assert.equal(data.releaseDate, season.premiereDate);
  assert.equal(data.coverImageUrl, season.image.medium);
  assert.equal(data.sources[0].url, season.url);
  assert.equal(data.description, undefined);
  assert.deepEqual(checks, ['tvmaze', 'tvmaze']);
  for (const seasons of [[], [season, season], [{ ...season, id: -1 }]]) {
    assert.equal(await fixture({ seasons }).lookup(media), null);
  }
});

test('TVmaze checks the episode coordinates and series premiere independently of the episode airdate', async () => {
  const media = { Title: '', DisplayName: '3-2-1: Example (2020) S02E03', MediaType: 'tvepisode', ReleaseDate: '2021-02-01' };
  const query = '3-2-1: Example';
  const shows = [{ ...show, name: query, premiered: '2020-01-19' }];
  const episode = { id: 23, season: 2, number: 3, airdate: '2021-02-01', summary: '<p>Episode.</p>', runtime: 60,
    image: { original: 'https://static.tvmaze.com/uploads/images/1/3.jpg' }, url: 'https://www.tvmaze.com/episodes/23/example' };
  const { lookup, checks } = fixture({ query, shows, episode });
  const data = await lookup(media);
  assert.equal(data.title, media.DisplayName);
  assert.equal(data.releaseDate, episode.airdate);
  assert.equal(data.year, 2021);
  assert.equal(data.description, 'Episode.');
  assert.equal(data.runtime, 60);
  assert.equal(data.coverImageUrl, episode.image.original);
  assert.equal(data.sources[0].url, episode.url);
  assert.deepEqual(checks, ['tvmaze', 'tvmaze']);
  for (const changes of [{ season: 3 }, { number: 4 }, { _links: { show: { href: 'https://api.tvmaze.com/shows/7' } } }]) {
    assert.equal(await fixture({ query, shows, episode: { ...episode, ...changes } }).lookup(media), null);
  }
  const missing = await fixture({ query, shows, episode: { ...episode, image: null, summary: null } }).lookup(media);
  assert.equal(missing.coverImageUrl, undefined);
  assert.equal(missing.description, undefined);
});

test('TVmaze rejects malformed labels before fetching and unresolved series before part lookup', async () => {
  const { lookup, calls } = fixture();
  for (const DisplayName of ['Example Season 1', 'Example (2000) S02E03', 'Example (2000) Season 0', 'Example (2000) Season 1 extra']) {
    assert.equal(await lookup({ DisplayName, MediaType: 'tvseason' }), null);
  }
  const media = { DisplayName: 'Example (2000) S02E03', MediaType: 'tvepisode' };
  assert.equal(await lookup({ ...media, Title: 'Other' }), null);
  assert.equal(await lookup({ ...media, DisplayName: 'Example (2000) S02E00' }), null);
  assert.equal(calls.length, 0);
  assert.equal(await lookup({ ...media, ExternalLinks: '{"imdb":"tt123"}' }), null);
  assert.equal(await lookup({ ...media, DisplayName: 'Example (1998) S02E03' }), null);
  assert.equal(calls.length, 2);
});

test('public selections never require private repository key nodes', async () => {
  const config = { projectRoot: '/Root', providerKeyPaths: configuredKeyPaths({}) };
  const input = { preferredSources: ['wikidata', 'tvmaze'] };
  const keys = await resolveProviderKeys({}, config, 'media.lookup', input, () => assert.fail('unexpected private key read'), {});
  assert.deepEqual(keys, {});
});

test('Open Library search remains available with no API keys', async () => {
  const service = createProviderService({ fetchImpl: async url => {
    assert.equal(new URL(url).host, 'openlibrary.org');
    return Response.json({ docs: [{ key: '/works/OL1W', title: 'Book', cover_i: 42 }] });
  } });
  const [book] = await service.execute('books.search', { sources: ['openlibrary'], query: 'Book' });
  assert.equal(book.coverUrl, 'https://covers.openlibrary.org/b/id/42-L.jpg');
  assert.equal(book.source, 'openlibrary');
});
