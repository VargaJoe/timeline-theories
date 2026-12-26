'use strict';
// Optional, synthetic data for an empty stock repository. Never adopt an existing project.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const local = require('./m0-local-api.cjs');
const { permissions, secureTimelineContainer, READ_PERMISSIONS, WRITE_PERMISSIONS } = require('./m0-acl.cjs');
const root = '/Root/Content/timelines';
const file = path.join(local.ROOT, 'sample.json');

async function seed() {
  const { admin, reader, editor } = local.readAccounts();
  const readers = ['/Root/IMS/BuiltIn/Portal/Visitor', reader.path];
  const journal = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { idMap: {}, completed: false };
  const save = () => fs.writeFileSync(file, JSON.stringify(journal, null, 2));
  async function ensure(target, type, fields = {}) {
    const slash = target.lastIndexOf('/');
    let node;
    try { node = await local.api(target, { account: admin, query: { $select:'Id,Path,Type', metadata:'no' } }); }
    catch (error) { if (error.status !== 404) throw error; }
    if (node) {
      assert.equal(journal.idMap[target], node.Id, 'Refusing to overwrite an existing project or sample.');
      assert.equal(node.Type, type);
    } else {
      assert.equal(journal.idMap[target], undefined, 'Sample item disappeared.');
      node = await local.api(target.slice(0, slash), { account: admin, method: 'POST',
        body: { __ContentType: type, Name: target.slice(slash + 1), ...fields } });
      assert.equal(node.Path, target);
      journal.idMap[target] = node.Id;
      save();
    }
    return node.Id;
  }
  const types = ['Folder', 'Timeline', 'TimelineEntry', 'MediaItem', 'BookMediaItem', 'ApiKeyStore'];
  await ensure(root, 'Workspace', { AllowedChildTypes: types });
  if (journal.completed) return;
  await permissions(root, [{ identity: editor.path, ...WRITE_PERMISSIONS }]);
  await ensure(root + '/Timelines', 'Folder', { AllowedChildTypes: ['Timeline'] });
  await ensure(root + '/MediaLibrary', 'Folder', { AllowedChildTypes: ['Folder', 'MediaItem', 'BookMediaItem'] });
  const media = await ensure(root + '/MediaLibrary/sample', 'MediaItem', { DisplayName:'Sample movie', MediaType:['movie'] });
  // Only the movie has an image. The list must assemble the timeline cover from the entry.
  await local.upload(root + '/MediaLibrary', {
    name:'sample', contentId:media, contentType:'MediaItem', field:'CoverImageBin', mime:'image/png',
    bytes:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ6kAAAAASUVORK5CYII=', 'base64')
  });
  const timeline = root + '/Timelines/western-brothers';
  const id = await ensure(timeline, 'Timeline', { DisplayName:'Western Brothers', IsVisible:true });
  await ensure(timeline + '/entry', 'TimelineEntry', { Position:1, MediaItem:[media] });
  await secureTimelineContainer(root + '/Timelines', { publicTimelineIds:[id] });
  await permissions(root, readers.map(identity => ({ identity, ...READ_PERMISSIONS })));
  await permissions('/Root/System/Schema/ContentTypes', [...readers, editor.path].map(identity =>
    ({ identity, See:'allow', Open:'allow', SeePermissions:'allow', AddNew:'deny', Save:'deny' })));
  assert.equal((await local.api(timeline, { query:{ $select:'Id', metadata:'no' } })).Id, id);
  journal.completed = true;
  save();
}
seed().catch(error => { console.error(error.message); process.exitCode = 1; });
