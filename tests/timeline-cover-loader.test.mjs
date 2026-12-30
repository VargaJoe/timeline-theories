import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from '../client/node_modules/typescript/lib/typescript.js';

const projectRoot = '/Root/Content/timelines';
const timelinesPath = projectRoot + '/Timelines';
const repositoryUrl = 'https://repository.fixture.invalid';
const source = fs.readFileSync(new URL('../client/services/cardReader.ts', import.meta.url), 'utf8')
  .replace(/^import .* from .*;\r?$/gm, '');
const detail = fs.readFileSync(new URL('../client/services/timelineDetailReader.ts', import.meta.url), 'utf8')
  .replace(/^import .* from .*;\r?$/gm, '');
const compiled = ts.transpileModule(source + '\n' + detail, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const moduleSource = `const reader = { loadCollection: options => globalThis.__cardRead(options) },
  captureOperationContext = () => () => {}, timelinesPath = '${timelinesPath}',
  mediaLibraryPath = '${projectRoot}/MediaLibrary', safeName = name => name, TIMELINE_ENTRY_CONTENT_TYPE = 'TimelineEntry', TIMELINE_CONTENT_TYPE = 'Timeline',
  MEDIA_ITEM_CONTENT_TYPE = 'MediaItem', BOOK_CONTENT_TYPE = 'BookMediaItem',
  projectRoot = '${projectRoot}', repositoryUrl = '${repositoryUrl}';\n` + compiled;
const { readCardPage, readTimelineEntryPages } = await import('data:text/javascript;base64,' + Buffer.from(moduleSource).toString('base64'));
const owner = { Id: 41, Path: timelinesPath + '/west', Type: 'Timeline', Name: 'west' };
const generationId = 'c997f882-2f4d-482b-9baa-93cffedbeab2';
const root = { Id: 50, ParentId: owner.Id, Path: owner.Path + '/(images)', Type: 'SystemFolder', Name: '(images)',
  Description: JSON.stringify({ protocol: 'timeline-image-assets-v1', projectPath: projectRoot, ownerId: owner.Id, activeSetId: 60, generationId }) };
const file = { Id: 61, ParentId: 60, Type: 'File', Name: 'w800.webp', Path: root.Path + '/' + generationId + '/w800.webp',
  Binary: { __mediaresource: { media_src: '/binaryhandler.ashx?nodeid=61&propertyname=Binary&checksum=123' } } };
const options = { path: timelinesPath, kind: 'timeline', query: '+TypeIs:Timeline +IsVisible:true', select: ['DisplayName'],
  orderby: ['DisplayName', 'Id'], top: 6, filtered: true };
const response = (results, count = results.length) => ({ d: { results, __count: count } });

test('one filtered SDK query obtains the active file without selecting editor folders or reading other variants', async () => {
  const calls = [];
  globalThis.__cardRead = request => {
    calls.push(request);
    return response([owner, root, file, { ...file, ParentId: 99, ModificationDate: '2099-01-01' }]);
  };
  const rows = await readCardPage(options);
  assert.equal(calls.length, 1);
  const { query, enableautofilters, select } = calls[0].oDataOptions;
  assert.equal(enableautofilters, 'false');
  assert.match(query, /InFolder:/);
  assert.match(query, /\+TypeIs:File \+ParentId:\{\{/);
  assert.ok(!select.includes('Actions') && !select.includes('VersionId'));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].image.variants.length, 1);
  assert.equal(rows[0].image.variants[0].url, repositoryUrl + file.Binary.__mediaresource.media_src);
  assert.equal(rows[0].image.variants[0].width, 800);
  assert.equal(JSON.stringify(rows).includes('activeSetId'), false);
});

test('missing files, invalid pointers and foreign binaries never reveal another generation', async () => {
  for (const rows of [[owner, root], [owner, { ...root, Description: 'invalid' }, file],
    [owner, root, { ...file, ParentId: 999 }], [owner, root, { ...file, Path: '/Root/Other/w800.webp' }],
    [owner, root, { ...file, Binary: { __mediaresource: { media_src: 'https://other.invalid/image' } } }]]) {
    globalThis.__cardRead = () => response(rows);
    const [row] = await readCardPage(options);
    assert.ok(['missing', 'blocked'].includes(row.image.state));
  }
});

test('truncated mixed pages recover via a bounded owner page and complete file pages', async () => {
  const pages = [response([owner], 4), response([owner]), response([root], 2), response([file], 2)];
  const calls = [];
  globalThis.__cardRead = ({ oDataOptions }) => { calls.push(oDataOptions); return pages.shift(); };
  const [row] = await readCardPage(options);
  assert.equal(row.image.state, 'active');
  assert.equal(calls.length, 4);
  assert.equal(calls[1].top, 6);
  assert.equal(calls[3].skip, 1);
});

test('changing the view aborts the card load and prevents follow-up queries', async () => {
  const controller = new AbortController();
  let calls = 0;
  globalThis.__cardRead = () => { calls++; controller.abort(); return response([owner], 25); };
  await assert.rejects(readCardPage({ ...options, signal: controller.signal }), e => e.name === 'AbortError');
  assert.equal(calls, 1);
  await assert.rejects(readCardPage({ ...options, path: '/Root/Other' }), /Invalid card/);
  assert.equal(calls, 1);
});

test('a reserved name of the wrong type takes precedence over a legacy folder', async () => {
  globalThis.__cardRead = ({ oDataOptions }) => {
    assert.match(oDataOptions.query, /OR \(\+Name:/);
    return response([owner, { ...root, Type: 'File' },
      { ...root, Name: '_images', Path: owner.Path + '/_images', Type: 'Folder' }]);
  };
  assert.equal((await readCardPage(options))[0].image.state, 'blocked');
});

test('entry pages share image reads across duplicate references and retain active, missing and legacy states', async () => {
  const media = { ...owner, Path: projectRoot + '/MediaLibrary/west', Type: 'MediaItem' };
  const entry = { Name: 'one', Type: 'TimelineEntry', Path: owner.Path + '/one', Id: 70, MediaItem: media };
  const pointer = { ...root, Path: media.Path + '/(images)' };
  const variant = { ...file, Path: pointer.Path + '/' + generationId + '/' + file.Name };
  for (const [images, expected] of [[[pointer, variant], 'active'], [[pointer], 'missing'], [[], undefined], [null, 'blocked']]) {
    const calls = [];
    globalThis.__cardRead = ({ path, oDataOptions }) => {
      calls.push({ path, oDataOptions });
      if (path === owner.Path) return response([entry, { ...entry, Id: 71, MediaItem: [media] }, { ...entry, Id: 72, MediaItem: null }]);
      if (!images) throw new Error('Image request failed');
      return response(images);
    };
    const pages = readTimelineEntryPages({ name: 'west', id: '41' }, new AbortController().signal);
    const { value: entries } = await pages.next();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, projectRoot + '/MediaLibrary');
    assert.match(calls[1].oDataOptions.query, /ParentId:\(41\)/);
    assert.deepEqual(entries.map(row => row.mediaItem?.image?.state), [expected, expected, undefined]);
    assert.equal(entries[2].mediaItem, null);
    if (expected === 'active') assert.equal(entries[0].mediaItem.image.variants[0].width, 800);
  }
});

test('the first entry batch includes the timeline artwork without a separate lookup', async () => {
  const media = { Id: 42, Path: projectRoot + '/MediaLibrary/movie', Type: 'MediaItem', Name: 'movie' };
  const entry = { Name: 'one', Type: 'TimelineEntry', Path: owner.Path + '/one', Id: 70, MediaItem: media };
  for (const rows of [[entry, { ...entry, Id: 71 }], []]) {
    const calls = [];
    globalThis.__cardRead = options => {
      calls.push(options);
      return response(options.path === owner.Path ? rows : [root, file]);
    };
    let cover;
    const pages = readTimelineEntryPages({ name: 'west', id: '41' }, new AbortController().signal, image => { cover = image; });
    const result = await pages.next();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].path, projectRoot);
    assert.match(calls[1].oDataOptions.query, rows.length ? /ParentId:\(42 41\)/ : /ParentId:\(41\)/);
    assert.equal(cover.state, 'active');
    assert.equal(result.done, !rows.length);
    if (rows.length) assert.equal(result.value[0].mediaItem.image, undefined);
  }
});
