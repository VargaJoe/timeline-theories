import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupBook } from '../client/api/book-match.mjs';
import { suggestedMetadata, metadataDiff } from '../client/domain/content.mjs';
import { execute } from '../scripts/assistant.mjs';

const book = { title: 'Foundation', author: 'Isaac Asimov', publisher: 'Edition', externalId: '/works/OL1W',
  isbn: '9781234567890', source: 'openlibrary', publicationYear: 1951 };

test('book search does not conflate an edition with a work', async () => {
  const match = (fields, items = [book]) => lookupBook({ execute: async () => items }, { Title: book.title, ...fields }, ['openlibrary']);
  assert.equal((await match({})).publisher, undefined);
  assert.equal((await match({ ISBN: '978-1234567890' })).publisher, 'Edition');
  assert.equal(await match({ Author: 'Another author' }), null);
  assert.equal(await match({ ISBN: '9780000000000' }), null);
  assert.equal(await match({}, [book, { ...book, externalId: '/works/OL2W' }]), null);
  assert.equal((await match({})).sources[0].url, 'https://openlibrary.org/works/OL1W');
});

test('metadata mapping respects the stock date field, optional year and existing cover', () => {
  const data = { year: 1951, author: book.author, releaseDate: '1951-01-02', coverImageUrl: 'https://example.org/poster' };
  const existing = { Type: 'MediaItem', CoverImageBin: { Size: 140 } };
  assert.deepEqual(suggestedMetadata(existing, data), { ReleaseDate: '1951-01-02' });
  assert.equal(suggestedMetadata({ ...existing, Year: 0 }, data).Year, 1951);
  assert.deepEqual(suggestedMetadata({ ...existing, Type: 'BookMediaItem' }, data), { PublicationYear: 1951, Author: book.author });
});

test('agent reviews each work once and only applies missing metadata from the proposal', async () => {
  const row = { Id: 25, DisplayName: 'Metropolis', Type: 'MediaItem', Year: 1927, revision: 'r1' };
  const sources = [{ url: 'https://www.wikidata.org/wiki/Q151599', note: 'Film', confidence: 0.65 }];
  let reads = 0, writes = 0;
  const site = {
    readMany: async ids => { assert.deepEqual(ids, [25]); return [row]; },
    metadata: async () => { reads++; return { title: 'Metropolis', year: 1927, description: 'Film', sources }; },
    commit: async commands => {
      writes++;
      assert.deepEqual(commands, [{ action: 'metadata', targetId: 25, expectedRevision: 'r1',
        proposal: { fields: { Description: 'Film' }, sources }, overwrite: false }]);
      return [25];
    },
  };
  const preview = await execute(site, { action: 'preview-metadata', mediaIds: [25, 25] });
  assert.equal(writes, 0);
  assert.deepEqual(await execute(site, { action: 'apply-metadata', preview }), { updated: [25] });
  row.Description = 'Mine';
  await assert.rejects(execute(site, { action: 'apply-metadata', preview }), /missing metadata/);
  row.revision = 'r2';
  await assert.rejects(execute(site, { action: 'apply-metadata', preview }), /fresh metadata/);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
});

test('lightweight scans preserve selected artwork and recognize an unset stock release date', () => {
  const sources = [{ url: 'https://www.wikidata.org/wiki/Q151599', note: 'Film', confidence: 0.65 }];
  const fields = { ReleaseDate: '1927-01-10', CoverImageUrl: 'https://example.org/poster' };
  const proposal = { fields, sources };
  for (const marker of [{ CoverImageBin: { Size: 77 } }, { HasSelectedCover: true }, { image: { state: 'blocked' } }, { image: { state: 'active' } }]) {
    const row = { Type: 'MediaItem', ...marker };
    assert.deepEqual(suggestedMetadata(row, { coverImageUrl: fields.CoverImageUrl }), {});
    for (const ReleaseDate of ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000Z']) {
      const result = metadataDiff({ ...row, ReleaseDate }, proposal);
      assert.deepEqual(result.protected, ['CoverImageUrl']);
      assert.ok(result.fields.ReleaseDate.startsWith('1927-01-10'));
    }
    assert.deepEqual(metadataDiff({ ...row, ReleaseDate: '1927-04-04T00:00:00Z' }, proposal).fields, {});
  }
});
