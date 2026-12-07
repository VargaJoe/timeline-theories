import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import https from 'node:https';
import forge from '../client/node_modules/node-forge/lib/index.js';
import { StockRepository } from '../client/api/stock-repository.mjs';
import { MutationJournal } from '../client/api/journal.mjs';
import { preview, apply } from '../client/api/plans.mjs';
import { currentMutationScope, scopesConflict } from '../client/api/mutation-scopes.mjs';
import { pendingMutationScope } from '../client/api/store.mjs';
import { DomainError, FIELDS, safeName, validateFields } from '../client/domain/content.mjs';

// Controlled native responses exercise the actual planner, stock adapter,
// descriptor authorization and journal. This is not a real SenseNet proof.
function fixture() {
  const root = '/Root/Content/Rename', paths = { root, media: root + '/MediaLibrary', timelines: root + '/Timelines' };
  const row = (Id, ParentId, Type, Path) => ({ Id, NodeGuidText: randomUUID(), ParentId, Type, Path, Name: Path.split('/').at(-1), DisplayName: 'Preserved title', Description: 'Preserved description', IsSystemContent: false, AllowedChildTypes: [], CreationDate: '2026-01-01T00:00:00Z', CreatedById: 7, ModificationDate: '2026-01-01T00:00:00Z', ModifiedById: 7, Version: 'V1.0', VersionId: 1, Actions: [{ Name: 'Edit', Forbidden: false }] });
  const rows = new Map([
    row(1, 9, 'Workspace', root), row(2, 1, 'Folder', paths.media), row(3, 1, 'Folder', paths.timelines),
    row(10, 2, 'Folder', paths.media + '/old folder'), row(11, 10, 'Folder', paths.media + '/old folder/deep'),
    row(12, 11, 'MediaItem', paths.media + '/old folder/deep/old media'), row(13, 12, 'SystemFolder', paths.media + '/old folder/deep/old media/(images)'),
    row(14, 2, 'MediaItem', paths.media + '/sibling'), row(20, 3, 'Timeline', paths.timelines + '/old timeline'),
    row(21, 20, 'TimelineEntry', paths.timelines + '/old timeline/old entry'),
  ].map(item => [item.Id, item]));
  const state = { writes: [], reads: [], binaryReads: [], binaries: new Map(), inventoryQueries: [], denied: new Set(), save: true, transport: false, afterAck: null, inventoryUnavailable: false };
  const repo = new StockRepository({ repositoryUrl: 'https://fixture.invalid', projectRoot: root }, { mode: 'Bearer', value: 'fixture-only' });
  repo.images.selection = async () => ({ root: null, stamp: 'unchanged' });
  repo.images.presentation = async () => ({ state: 'legacy' });
  repo.request = async (target, options = {}) => {
    const url = new URL(target), id = Number(url.searchParams.get('nodeid'));
    assert.equal(url.pathname, '/binaryhandler.ashx'); assert.equal(url.searchParams.get('propertyname'), 'CoverImageBin');
    assert.equal(url.origin, 'https://fixture.invalid'); state.binaryReads.push({ id, options });
    if (state.denied.has(id)) throw new DomainError('backend_denied', 'Binary Open denied.', 403);
    const binary = state.binaries.get(id);
    if (!binary) throw new DomainError('target_unavailable', 'No binary.', 404);
    const bytes = Buffer.from(binary.bytes);
    return { bytes: options.method === 'HEAD' ? Buffer.alloc(0) : bytes, contentType: binary.contentType, headers: { 'content-length': String(bytes.length) } };
  };
  repo.api = async (target, operation, options = {}) => {
    state.reads.push({ target, operation, options });
    assert.notEqual(operation, 'HasPermission');
    if (operation === 'GetSchema') {
      const type = options.query.contentTypeName;
      return [{ ContentTypeName: type, ParentTypeName: null, FieldSettings: [...new Set(['Id', 'ParentId', 'Name', 'Path', 'Type', 'CreationDate', 'CreatedById', 'ModificationDate', 'ModifiedById', 'Version', 'VersionId', ...(FIELDS[type] ?? []), 'CoverImageBin'])].map(Name => ({ Name, ReadOnly: false })) }];
    }
    const current = rows.get(target) ?? [...rows.values()].find(item => item.Path === target);
    if (!current || state.denied.has(current.Id)) throw new DomainError('target_unavailable', 'Unavailable.', state.denied.has(current?.Id) ? 403 : 404);
    if (options.method === 'PATCH') {
      state.writes.push({ target, body: structuredClone(options.body) });
      if (state.transport) throw new DomainError('backend_failure', 'Uncertain native failure.', 502);
      const oldPath = current.Path, nextPath = oldPath.slice(0, oldPath.lastIndexOf('/')) + '/' + options.body.Name;
      for (const item of rows.values()) if (item.Path === oldPath || item.Path.startsWith(oldPath + '/')) item.Path = nextPath + item.Path.slice(oldPath.length);
      Object.assign(current, options.body, { Version: 'V2.0', VersionId: 2, ModificationDate: '2026-02-01T00:00:00Z' });
      state.afterAck?.(current);
    }
    return structuredClone({ ...current, Actions: [{ Name: 'Edit', Forbidden: !state.save }] });
  };
  repo.permissionDescriptors = async targets => Promise.all(targets.map(target => repo.api(target, null, { query: { '$expand': 'Actions' } })));
  repo.verifyInventory = async () => { if (state.inventoryUnavailable) throw new DomainError('inventory_unavailable', 'Incomplete.', 503); };
  repo.inventory = () => ({ collection: async (_path, query) => {
    state.inventoryQueries.push(query);
    const path = JSON.parse(query.query.match(/\+InTree:("(?:[^"\\]|\\.)*") -Id:/)[1]);
    const results = [...rows.values()].filter(item => item.Path.startsWith(path + '/')).map(({ Id, ParentId, Type }) => ({ Id, ParentId, Type })).sort((a, b) => a.Id - b.Id);
    return { results: results.slice(query.$skip, query.$skip + query.$top) };
  } });
  repo.assertNameAvailable = async (path, exclude) => { if ([...rows.values()].some(item => item.Path.toLowerCase() === path.toLowerCase() && item.Id !== exclude)) throw new DomainError('duplicate_name', 'Occupied.', 409); };
  const plans = new Map(), pending = new Map(), finished = new Map();
  const store = {
    savePlan: async value => plans.set(value.id, value), plan: async id => plans.get(id), reserve: async (_principal, key) => finished.get(key),
    finish: async (_principal, key, result) => finished.set(key, result), audit: async () => {},
    mutationRow: async (_principal, operationId) => pending.get(operationId), pendingMutations: async () => [...pending.values()].filter(item => !item.result),
    prepareMutation: async (principal, payload, before) => {
      if (pending.has(payload.operationId)) return { created: false, row: pending.get(payload.operationId) };
      const saved = { principal, operation_id: payload.operationId, request_hash: payload.requestHash, payload: JSON.stringify(payload), before_state: JSON.stringify(before), scope: currentMutationScope(payload, before), state: 'pending', result: null };
      pending.set(payload.operationId, saved); return { created: true, row: saved };
    },
    completeMutation: async (_principal, payload, result) => Object.assign(pending.get(payload.operationId), { result: JSON.stringify(result), state: 'completed' }),
    partialMutation: async (_principal, payload, result) => Object.assign(pending.get(payload.operationId), { result: JSON.stringify(result), state: 'partial' }),
  };
  const context = { repo, principal: 'session:7:fixture', scopes: ['content:read', 'media:write', 'timelines:write', 'entries:write'], check: async () => {} };
  context.journal = new MutationJournal(store, context.principal, repo);
  const command = async (id = 10, name = 'new-folder') => ({ action: 'rename', targetId: id, expectedRevision: (await repo.readRenameTarget(id)).revision, name });
  return { root, paths, rows, repo, state, store, context, plans, pending, command };
}
function originalCover(f, id = 14) {
  const bytes = Buffer.from('original-bytes'), contentType = 'image/png';
  f.state.binaries.set(id, { bytes, contentType });
  f.rows.get(id).CoverImageBin = { __mediaresource: { content_type: contentType, media_src: 'old-path-sensitive-url' } };
  return { bytes, contentType };
}

test('new Name writes reject Unicode whitespace while existing legacy names stay readable', () => {
  for (const space of [' ', '\t', '\r', '\n', '\v', '\u0085', '\u00a0', '\u2007', '\u2028', '\u202f', '\u3000', '\ufeff']) {
    assert.throws(() => validateFields('MediaItem', { Name: 'a' + space + 'b' }), error => error.code === 'invalid_name');
    assert.throws(() => validateFields('MediaItem', { Name: 'a' + space + 'b', DisplayName: 'Allowed title' }, { create: true }), error => error.code === 'invalid_name');
  }
  assert.equal(safeName('old name'), 'old name');
  assert.equal(validateFields('MediaItem', { Name: 'new-name' }).Name, 'new-name');
  assert.equal(validateFields('MediaItem', { Title: 'Title keeps spaces' }).Title, 'Title keeps spaces');
});

test('only exact domain types or non-system nested media Folders enter rename reads; Folder CRUD stays closed', async () => {
  const f = fixture();
  assert.equal((await f.repo.readRenameTarget(10)).Type, 'Folder');
  assert.equal((await f.repo.readRenameTarget(12)).Type, 'MediaItem');
  await assert.rejects(f.repo.read(10), error => ['invalid_type', 'project_boundary'].includes(error.code));
  await assert.rejects(f.repo.schemaFor('Folder'), error => error.code === 'invalid_type');
  for (const id of [1, 2, 3, 13]) await assert.rejects(f.repo.readRenameTarget(id), error => ['project_boundary', 'invalid_type'].includes(error.code));
  f.rows.get(10).IsSystemContent = true;
  await assert.rejects(f.repo.readRenameTarget(10), error => error.code === 'project_boundary');
  f.rows.get(10).IsSystemContent = false; f.rows.get(10).Path = f.paths.media + '/(structure)/nested';
  await assert.rejects(f.repo.readRenameTarget(10), error => error.code === 'project_boundary');
});

test('preview exposes only Name/Path/revision and keeps complete descendant IDs private', async () => {
  const f = fixture(), cmd = await f.command();
  const plan = await preview(f.context, { commands: [cmd] }, f.store), saved = f.plans.get(plan.id).steps[0];
  assert.equal(plan.repositoryWrites, 0); assert.deepEqual(plan.targets, [10]);
  assert.deepEqual(plan.diff, [{ command: 0, action: 'rename', targetId: 10, revision: cmd.expectedRevision, fields: [
    { field: 'Name', before: 'old folder', after: 'new-folder' }, { field: 'Path', before: f.paths.media + '/old folder', after: f.paths.media + '/new-folder' },
  ] }]);
  assert.deepEqual(saved.payload.descendants.map(item => item.Id), [11, 12, 13]);
  assert.equal(JSON.stringify(plan).includes('descendants'), false); assert.deepEqual(f.state.writes, []);
  assert.equal(f.state.inventoryQueries[0].$orderby, 'Id'); assert.equal(f.state.inventoryQueries[0].$top, 100);
});

test('rename requires exact scope, current Open/Save, strict input and collision preflight', async () => {
  for (const kind of ['scope', 'open', 'save', 'collision', 'inventory', 'fields', 'space']) {
    const f = fixture(), cmd = await f.command();
    if (kind === 'scope') f.context.scopes = ['content:read'];
    if (kind === 'open') f.state.denied.add(10);
    if (kind === 'save') f.state.save = false;
    if (kind === 'collision') cmd.name = 'sibling';
    if (kind === 'inventory') f.state.inventoryUnavailable = true;
    if (kind === 'fields') cmd.fields = { Description: 'Forbidden' };
    if (kind === 'space') cmd.name = 'new name';
    await assert.rejects(preview(f.context, { commands: [cmd] }, f.store));
    assert.equal(f.plans.size, 0, kind); assert.equal(f.state.writes.length, 0, kind);
  }
});

test('nested rename plans are rejected in either order; sibling plans remain independent', async () => {
  for (const reverse of [false, true]) {
    const f = fixture(), commands = [await f.command(10), await f.command(12, 'media')];
    if (reverse) commands.reverse();
    await assert.rejects(preview(f.context, { commands }, f.store), error => error.code === 'intra_plan_conflict');
  }
  const f = fixture(), result = await preview(f.context, { commands: [await f.command(10), await f.command(14, 'other')] }, f.store);
  assert.equal(result.counts.commands, 2);
});

test('rename footprints fence every deep descendant and creation parent, while unrelated trees coexist', async () => {
  const f = fixture(), plan = await preview(f.context, { commands: [await f.command()] }, f.store), payload = f.plans.get(plan.id).steps[0].payload;
  const before = await f.context.journal.before(payload), scope = currentMutationScope(payload, before);
  assert.equal(scope.resources.some(item => item.key === 'project'), false);
  for (const id of [10, 11, 12, 13]) {
    assert.equal(scopesConflict(scope, { version: 2, resources: [{ key: 'node:' + id, mode: 'write' }] }), true);
    assert.equal(scopesConflict(scope, { version: 2, resources: [{ key: 'subtree:' + id, mode: 'read' }] }), true);
  }
  const sibling = currentMutationScope({ action: 'update', targetId: 14, type: 'MediaItem', fields: { Title: 'Independent' } }, { snapshot: await f.repo.read(14) });
  assert.equal(scopesConflict(scope, sibling), false);
  const record = { operation_id: payload.operationId, request_hash: payload.requestHash, payload: JSON.stringify(payload), before_state: JSON.stringify(before), scope };
  assert.deepEqual(pendingMutationScope(record), scope);
  record.scope.resources = record.scope.resources.filter(item => item.key !== 'node:12');
  assert.deepEqual(pendingMutationScope(record).resources, [{ key: 'project', mode: 'write' }]);
});

test('full rename apply sends only Name under Save and returns actual location with a durable receipt', async () => {
  const f = fixture(), plan = await preview(f.context, { commands: [await f.command()] }, f.store);
  const result = await apply(f.context, plan.id, 'rename-original-key', f.store);
  assert.equal(result.ok, true); assert.deepEqual(f.state.writes, [{ target: 10, body: { Name: 'new-folder' } }]);
  assert.deepEqual(Object.keys(result.completed[0].result).sort(), ['id', 'name', 'path', 'renamed', 'revision']);
  assert.equal(result.completed[0].result.path, f.paths.media + '/new-folder');
  assert.equal(f.rows.get(10).Description, 'Preserved description');
  assert.equal(f.rows.get(12).Path, f.paths.media + '/new-folder/deep/old media');
  const again = await apply(f.context, plan.id, 'rename-original-key', f.store);
  assert.deepEqual(again, result); assert.equal(f.state.writes.length, 1);
  const row = [...f.pending.values()][0]; assert.equal(JSON.parse(row.before_state).snapshot.Name, 'old folder');
});

test('changed type, parent/path, revision, subtree or Save fails before dispatch', async () => {
  for (const change of ['type', 'parent', 'path', 'revision', 'membership', 'save']) {
    const f = fixture(), plan = await preview(f.context, { commands: [await f.command()] }, f.store);
    if (change === 'type') f.rows.get(10).Type = 'SystemFolder';
    if (change === 'parent') f.rows.get(10).ParentId = 3;
    if (change === 'path') f.rows.get(10).Path = f.paths.media + '/other';
    if (change === 'revision') f.rows.get(10).Version = 'V3.0';
    if (change === 'membership') f.rows.get(13).Path = f.paths.media + '/elsewhere';
    if (change === 'save') f.state.save = false;
    await assert.rejects(apply(f.context, plan.id, 'stale-rename-key', f.store)); assert.equal(f.state.writes.length, 0, change);
  }
});

test('unreadable or broken inventory never authorizes or understates a rename footprint', async () => {
  for (const rows of [[{ Id: 31, ParentId: 99, Type: 'Folder' }], [{ Id: 31, ParentId: 32, Type: 'Folder' }, { Id: 32, ParentId: 31, Type: 'Folder' }]]) {
    const f = fixture(); f.repo.inventoryRows = async () => rows;
    await assert.rejects(preview(f.context, { commands: [await f.command()] }, f.store), error => error.code === 'inventory_unavailable');
    assert.equal(f.state.writes.length, 0);
  }
});

test('complete rename inventory drains every page, including deep folders and native managed types', async () => {
  const f = fixture();
  for (let id = 100; id < 300; id++) f.rows.set(id, { Id: id, ParentId: 11, Type: id % 2 ? 'Folder' : 'File', Path: f.paths.media + '/old folder/deep/child-' + id });
  const plan = await preview(f.context, { commands: [await f.command()] }, f.store), payload = f.plans.get(plan.id).steps[0].payload;
  assert.equal(payload.descendants.length, 203); assert.deepEqual(f.state.inventoryQueries.map(query => query.$skip), [0, 100, 200]);
  const scope = currentMutationScope(payload, await f.context.journal.before(payload));
  assert.equal(scope.resources.some(resource => resource.key === 'node:299' && resource.mode === 'write'), true);
});

test('ordinary domain renames retain the same bounded subtree and caller Save checks', async () => {
  for (const id of [12, 14, 20, 21]) {
    const f = fixture(), plan = await preview(f.context, { commands: [await f.command(id, 'normalized-' + id)] }, f.store);
    const result = await apply(f.context, plan.id, 'domain-rename-key', f.store);
    assert.equal(result.ok, true, String(id)); assert.deepEqual(f.state.writes, [{ target: id, body: { Name: 'normalized-' + id } }]);
  }
});

test('uncertain Folder rename remains fenced and never redispatches; exact postcondition recovers separately', async () => {
  const f = fixture(), plan = await preview(f.context, { commands: [await f.command()] }, f.store);
  f.state.transport = true;
  const first = await apply(f.context, plan.id, 'saved-uncertain-key', f.store);
  assert.equal(first.retrySamePlan, true); assert.equal(f.state.writes.length, 1);
  const payload = f.plans.get(plan.id).steps[0].payload, row = f.pending.get(payload.operationId);
  assert.equal(row.state, 'pending'); assert.equal(pendingMutationScope(row).resources.some(item => item.key === 'node:13'), true);
  const resumed = new MutationJournal(f.store, f.context.principal, f.repo);
  await assert.rejects(resumed.mutation(payload), error => error.code === 'uncertain_rename');
  assert.equal(f.state.writes.length, 1);
  // Model an acknowledgement lost after the native save; no second API call.
  const target = f.rows.get(10), oldPath = target.Path, nextPath = f.paths.media + '/new-folder';
  for (const item of f.rows.values()) if (item.Path === oldPath || item.Path.startsWith(oldPath + '/')) item.Path = nextPath + item.Path.slice(oldPath.length);
  Object.assign(target, { Name: 'new-folder', Version: 'V2.0' });
  target.Description = 'Concurrent foreign edit';
  await assert.rejects(resumed.mutation(payload), error => error.code === 'uncertain_rename');
  target.Description = 'Preserved description';
  const receipt = await resumed.mutation(payload);
  assert.equal(receipt.result.reconciled, true); assert.equal(receipt.result.name, 'new-folder');
  assert.equal(f.state.writes.length, 1); assert.equal(JSON.stringify(receipt).includes('descendants'), false);
});

test('acknowledged rename with conflicting readback remains uncertain and cannot erase other content changes', async () => {
  const f = fixture(), plan = await preview(f.context, { commands: [await f.command()] }, f.store);
  f.state.afterAck = current => { current.Description = 'Unexpected change'; };
  const result = await apply(f.context, plan.id, 'readback-conflict-key', f.store);
  assert.equal(result.retrySamePlan, true); assert.equal(result.error.code, 'rename_conflict');
  assert.equal([...f.pending.values()][0].state, 'pending'); assert.equal(f.state.writes.length, 1);
});

test('rename snapshots require native GUID and hash actual bounded cover bytes without affecting ordinary reads', async () => {
  const f = fixture(), binary = originalCover(f);
  const ordinary = await f.repo.read(14);
  assert.equal(ordinary.renameCoverImage, undefined); assert.equal(ordinary.NodeGuidText, undefined);
  assert.equal(f.state.binaryReads.filter(read => read.options.method !== 'HEAD').length, 0);
  const snapshot = await f.repo.readRenameTarget(14);
  assert.equal(snapshot.NodeGuidText, f.rows.get(14).NodeGuidText);
  assert.deepEqual(snapshot.renameCoverImage, { state: 'present', sha256: createHash('sha256').update(binary.bytes).digest('hex'), byteLength: binary.bytes.length, contentType: binary.contentType });
  assert.deepEqual(f.state.binaryReads.filter(read => read.options.method !== 'HEAD').map(read => read.options.maxBytes), [10 * 1024 * 1024]);
  assert.equal(JSON.stringify(snapshot).includes(binary.bytes.toString('base64')), false);
  assert.deepEqual((await f.repo.readRenameTarget(12)).renameCoverImage, { state: 'absent' });
  assert.deepEqual((await f.repo.readRenameTarget(10)).renameCoverImage, { state: 'not-applicable' });
  for (const guid of [undefined, '00000000-0000-0000-0000-000000000000', 'not-a-guid']) {
    f.rows.get(14).NodeGuidText = guid;
    await assert.rejects(f.repo.readRenameTarget(14), error => error.code === 'backend_revision_unavailable');
  }
});

test('hidden native GUID is selected explicitly only for rename and bound to the exact original node/version', async () => {
  for (const mismatch of [null, 'Id', 'Path', 'Version']) {
    const f = fixture(), api = f.repo.api, guid = f.rows.get(14).NodeGuidText;
    f.repo.api = async (target, operation, options = {}) => {
      const result = await api(target, operation, options);
      if (target === 14 && !operation && !options.method) {
        if (!options.query?.$select?.split(',').includes('NodeGuidText')) delete result.NodeGuidText;
        else if (mismatch) result[mismatch] = mismatch === 'Id' ? 99 : 'changed';
      }
      return result;
    };
    if (mismatch) await assert.rejects(f.repo.readRenameTarget(14), error => error.code === 'revision_conflict');
    else {
      assert.equal((await f.repo.readRenameTarget(14)).NodeGuidText, guid);
      const selected = f.state.reads.find(read => read.options.query?.$select?.includes('NodeGuidText'));
      assert.equal(selected.target, 14); assert.equal(selected.options.query.$select.includes('Year'), false);
    }
    assert.equal(f.state.writes.length, 0);
  }
});

test('native 200 empty body without Content-Type proves absence only with an untyped descriptor', async () => {
  for (const descriptor of [undefined, null, { __mediaresource: { content_type: null } }, { __mediaresource: { content_type: '' } }]) {
    const f = fixture(); f.rows.get(14).CoverImageBin = descriptor;
    f.repo.request = async () => ({ status: 200, bytes: Buffer.alloc(0), headers: {} });
    assert.deepEqual((await f.repo.readRenameTarget(14)).renameCoverImage, { state: 'absent' });
  }
  for (const typed of [false, true]) {
    const f = fixture(); if (typed) originalCover(f);
    f.repo.request = async () => ({ status: 200, bytes: Buffer.from(typed ? '' : 'unexpected bytes'), headers: {} });
    await assert.rejects(f.repo.readRenameTarget(14), error => error.code === 'backend_contract');
    assert.equal(f.state.writes.length, 0);
  }
  const f = fixture(); originalCover(f);
  f.repo.request = async () => ({ status: 200, bytes: Buffer.alloc(0), contentType: 'image/png', headers: {} });
  assert.deepEqual((await f.repo.readRenameTarget(14)).renameCoverImage, { state: 'present', sha256: createHash('sha256').update(Buffer.alloc(0)).digest('hex'), byteLength: 0, contentType: 'image/png' });
});

test('real HTTPS transport preserves native 200 empty/no-MIME and refuses the other missing-MIME cases', async t => {
  const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60000); cert.validity.notAfter = new Date(Date.now() + 60000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]); cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true }, { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const certificate = forge.pki.certificateToPem(cert), received = [], native = { bytes: Buffer.alloc(0), contentType: undefined };
  const server = https.createServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert: certificate }, (req, res) => {
    received.push({ url: new URL(req.url, 'https://localhost'), method: req.method });
    res.writeHead(200, native.contentType === undefined ? {} : { 'Content-Type': native.contentType }); res.end(native.bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const repo = new StockRepository({ repositoryUrl: 'https://127.0.0.1:' + server.address().port, projectRoot: '/Root/Content/Rename', ca: certificate }, { mode: 'Bearer', value: 'fixture-only' });
  const target = { Id: 14, Type: 'Timeline', CoverImageBin: null };
  assert.deepEqual(await repo.renameCoverIdentity(target), { state: 'absent' });
  native.bytes = Buffer.from('unexpected nonempty body');
  await assert.rejects(repo.renameCoverIdentity(target), error => error.code === 'backend_contract');
  native.bytes = Buffer.alloc(0); target.CoverImageBin = { __mediaresource: { content_type: 'image/png' } };
  await assert.rejects(repo.renameCoverIdentity(target), error => error.code === 'backend_contract');
  native.contentType = 'image/png';
  assert.equal((await repo.renameCoverIdentity(target)).state, 'present');
  assert.equal(received.length, 4);
  assert(received.every(request => request.method === 'GET' && request.url.pathname === '/binaryhandler.ashx' && request.url.searchParams.get('nodeid') === '14' && request.url.searchParams.get('propertyname') === 'CoverImageBin'));
});

test('Name-only rename preserves exact binary identity despite a changed native media_src path', async () => {
  const f = fixture(), binary = originalCover(f), guid = f.rows.get(14).NodeGuidText;
  const plan = await preview(f.context, { commands: [await f.command(14, 'normalized-media')] }, f.store);
  f.state.afterAck = current => { current.CoverImageBin.__mediaresource.media_src = 'different-path-after-rename'; };
  const result = await apply(f.context, plan.id, 'preserve-original-key', f.store);
  assert.equal(result.ok, true); assert.deepEqual(f.state.writes, [{ target: 14, body: { Name: 'normalized-media' } }]);
  assert.equal(f.rows.get(14).NodeGuidText, guid); assert.deepEqual(f.state.binaries.get(14), binary);
});

test('ACK readback cannot confirm a replaced or deleted cover, changed MIME or changed node GUID', async () => {
  for (const change of ['replace', 'delete', 'mime', 'guid']) {
    const f = fixture(); originalCover(f);
    const plan = await preview(f.context, { commands: [await f.command(14, 'normalized-media')] }, f.store);
    f.state.afterAck = current => {
      if (change === 'replace') f.state.binaries.get(14).bytes = Buffer.from('replaced-bytes'); // Same length, different SHA256.
      if (change === 'delete') { f.state.binaries.delete(14); current.CoverImageBin = null; }
      if (change === 'mime') f.state.binaries.get(14).contentType = 'image/jpeg';
      if (change === 'guid') current.NodeGuidText = randomUUID();
    };
    const result = await apply(f.context, plan.id, 'binary-conflict-key', f.store);
    assert.equal(result.ok, false, change); assert.equal(result.retrySamePlan, true, change);
    assert.equal(result.error.code, 'rename_conflict', change);
    assert.equal([...f.pending.values()][0].state, 'pending'); assert.equal(f.state.writes.length, 1);
  }
});

test('uncertain recovery never confirms binary replacement/deletion or GUID replacement and never redispatches', async () => {
  for (const change of ['replace', 'delete', 'guid']) {
    const f = fixture(), binary = originalCover(f), guid = f.rows.get(14).NodeGuidText;
    const plan = await preview(f.context, { commands: [await f.command(14, 'normalized-media')] }, f.store);
    f.state.transport = true;
    assert.equal((await apply(f.context, plan.id, 'original-uncertain-key', f.store)).retrySamePlan, true);
    const payload = f.plans.get(plan.id).steps[0].payload, current = f.rows.get(14);
    Object.assign(current, { Name: payload.name, Path: f.paths.media + '/' + payload.name, Version: 'V2.0' });
    if (change === 'replace') f.state.binaries.set(14, { ...binary, bytes: Buffer.from('replaced-bytes') });
    if (change === 'delete') { f.state.binaries.delete(14); current.CoverImageBin = null; }
    if (change === 'guid') current.NodeGuidText = randomUUID();
    const resumed = new MutationJournal(f.store, f.context.principal, f.repo);
    await assert.rejects(resumed.mutation(payload), error => error.code === 'uncertain_rename', change);
    assert.equal(f.state.writes.length, 1); assert.equal(f.pending.get(payload.operationId).state, 'pending');
    f.state.binaries.set(14, binary); current.CoverImageBin = { __mediaresource: { content_type: binary.contentType, media_src: 'new-path-sensitive-url' } }; current.NodeGuidText = guid;
    const recovered = await resumed.mutation(payload);
    assert.equal(recovered.result.reconciled, true); assert.equal(f.state.writes.length, 1);
  }
});

test('missing historical binary/GUID evidence and oversized or unreadable binary fail closed', async () => {
  const f = fixture(), binary = originalCover(f), command = await f.command(14, 'normalized-media');
  const plan = await preview(f.context, { commands: [command] }, f.store), payload = f.plans.get(plan.id).steps[0].payload;
  const before = await f.context.journal.before(payload), current = { ...before.snapshot, Name: payload.name, Path: f.paths.media + '/' + payload.name, revision: 'sha256:' + 'b'.repeat(64) };
  const missing = structuredClone(before); delete missing.snapshot.renameCoverImage;
  assert.equal(f.repo.renamePostcondition(payload, missing, current, before.parent), false);
  delete missing.snapshot.NodeGuidText;
  assert.equal(f.repo.renamePostcondition(payload, missing, current, before.parent), false);
  f.state.binaries.set(14, { ...binary, bytes: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await assert.rejects(f.repo.readRenameTarget(14), error => error.code === 'backend_contract');
  f.state.denied.add(14);
  await assert.rejects(f.repo.readRenameTarget(14), error => error.status === 403);
  assert.equal(f.state.writes.length, 0);
});
