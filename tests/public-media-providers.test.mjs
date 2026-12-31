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
function fixture({ shows = [show], films = [film('Q1', 2000)], poster = image } = {}) {
  const calls = [], checks = [];
  const service = createProviderService({ keys: { trakt: 'fixture' }, maxAttempts: 1, fetchImpl: async (url, options) => {
    const { host, pathname, searchParams } = new URL(url);
    calls.push(host);
    assert.equal(checks.length, calls.length);
    assert.equal(options.redirect, 'error');
    assert.ok(!JSON.stringify([url, options.headers]).includes('fixture'));
    if (host === 'api.tvmaze.com') {
      assert.equal(pathname, '/search/shows');
      assert.equal(searchParams.get('q'), 'Example');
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
