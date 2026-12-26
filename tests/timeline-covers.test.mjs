import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from '../client/node_modules/typescript/lib/typescript.js';

// Exercise the real cover consumer and URL resolver. Only repository I/O is
// replaced; both native arrays and the display projection's OData objects work.
const compile = (file, prefix) => {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')
    .replace(/^import .* from .*;\r?$/gm, '');
  return 'data:text/javascript;base64,' + Buffer.from(ts.transpileModule(prefix + '\n' + source,
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText).toString('base64');
};
const repositoryUrl = 'https://repo.test';
let rows;
const timelinesPath = '/Root/Content/timelines/Timelines';
const mediaLibraryPath = '/Root/Content/timelines/MediaLibrary';
globalThis.__timelineCoverRead = async ({ path, oDataOptions }) => {
  assert.equal(path, timelinesPath);
  assert.deepEqual(oDataOptions.expand, ['MediaItem']);
  if (typeof rows === 'function') return rows(oDataOptions);
  assert.match(oDataOptions.query, /ParentId:\(8\)/);
  return { d: { results: rows.map(row => ({ Name: 'entry', Type: 'TimelineEntry', ParentId: 8,
    Path: timelinesPath + '/example/entry', ...row })) } };
};
const mediaModule = compile('client/services/mediaReader.ts',
  `const repositoryUrl=${JSON.stringify(repositoryUrl)}; const MEDIA_ITEM_CONTENT_TYPE='MediaItem', BOOK_CONTENT_TYPE='BookMediaItem';`);
const timelineModule = compile('client/services/timelineReader.ts',
  `import {getMediaCoverUrl} from ${JSON.stringify(mediaModule)}; const reader={loadCollection:globalThis.__timelineCoverRead};
  const captureOperationContext=()=>()=>{}, timelinesPath='${timelinesPath}', mediaLibraryPath='${mediaLibraryPath}';`);
const { getTimelineMediaCovers } = await import(timelineModule);
const collect = async () => (await getTimelineMediaCovers([{ id:'8', name:'example' }], new AbortController().signal))[8];
const cover = { Id: 21, Path: mediaLibraryPath + '/covers/a', Type:'MediaItem', CoverImageBin: { __mediaresource: {
  media_src: '/binaryhandler.ashx?nodeid=21&propertyname=CoverImageBin&checksum=123', content_type: 'image/jpeg',
} } };
const fallback = { Id: 22, Path: mediaLibraryPath + '/b', Type:'BookMediaItem', CoverImageUrl: 'https://covers.test/poster.jpg' };
const expected = [repositoryUrl + cover.CoverImageBin.__mediaresource.media_src, fallback.CoverImageUrl];

test('a large first timeline cannot delay a short montage behind its remaining entries', async () => {
  for (const fail of [false, true]) {
    let calls = 0;
    rows = ({ query, skip }) => {
      assert.equal(skip, 0);
      if (++calls === 1) {
        assert.match(query, /ParentId:\(8 9\)/);
        const results = Array.from({ length: 100 }, (_, id) => ({
          Id: id + 1, Name: 'e' + id, Type: 'TimelineEntry', ParentId: 8, Path: timelinesPath + '/long/e' + id,
          MediaItem: { ...fallback, CoverImageUrl: fallback.CoverImageUrl + '?' + id },
        }));
        return { d: { results, __count: 10001 } };
      }
      assert.match(query, /ParentId:\(9\)/);
      if (fail) throw new Error('Second page unavailable');
      return { d: { results: [{ Id: 101, Type: 'TimelineEntry', ParentId: 9, Name: 'e',
        Path: timelinesPath + '/short/e', MediaItem: cover }], __count: 1 } };
    };
    const result = await getTimelineMediaCovers([{ id: '8', name: 'long' }, { id: '9', name: 'short' }], new AbortController().signal);
    assert.equal(calls, 2);
    assert.equal(result[8].length, 4);
    assert.deepEqual(result[9], fail ? [] : [expected[0]]);
  }
});

for (const [shape, reference] of [['native snapshot arrays', media => [media]], ['legacy OData objects', media => media]]) {
  test('timeline montage resolves binary and URL covers from ' + shape, async () => {
    rows = [cover, fallback].map((media, index) => ({ Id: index + 1, MediaItem: reference(media) }));
    assert.deepEqual(await collect(), expected);
  });
}

test('missing and empty media references do not hide the next readable cover', async () => {
  rows = [{ Id: 1 }, { Id: 2, MediaItem: null }, { Id: 3, MediaItem: [] }, { Id: 4, MediaItem: [cover] }];
  assert.deepEqual(await collect(), [expected[0]]);
});

test('a foreign timeline or non-media reference cannot supply a poster', async () => {
  rows = [{ ParentId: 9, MediaItem: cover }];
  await assert.rejects(collect(), /Invalid timeline entry/);
  rows = [{ Path: timelinesPath + '/other/entry', MediaItem: cover }];
  await assert.rejects(collect(), /Invalid timeline entry/);
  rows = [{ MediaItem: { ...cover, Path: '/Root/Other/private' } }, { MediaItem: { ...fallback, Type: 'Folder' } }];
  assert.deepEqual(await collect(), []);
});
