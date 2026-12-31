import { snClient, sdkPath, target, projection, filters } from './sn-client.mjs';
import { recycle } from './sn-delete.mjs';
import { randomUUID } from 'node:crypto';
import { DomainError, TYPES, assertId, assertObject, validateFields, metadataDiff, METADATA_FILL_FIELDS, REVIEWED_ENTRY_FIELDS } from '../domain/content.mjs';
import { decodeCover, requireScope, scopes } from './plans.mjs';
import { assertUuid, hash } from './store.mjs';

async function cover(repo, owner, command, bytes) {
  const client = snClient(repo);
  // client-core 4.2 ignores UploadOptions.body. Pin the owner as in snCover.ts.
  const send = client.fetch.bind(client);
  client.fetch = (input, init) => {
    init.body.set('ContentId', String(owner.Id));
    return send(input, init);
  };
  const file = new File([bytes], owner.Name, { type: command.mimeType });
  const result = await client.upload.uploadNonChunked({
    parentPath: String(assertId(owner.ParentId)), file, fileName: owner.Name,
    contentTypeName: owner.Type, binaryPropertyName: 'CoverImageBin', overwrite: true,
  });
  if (result.Id !== owner.Id || result.Type !== owner.Type || result.Url !== owner.Path || result.Length !== bytes.length)
    throw new DomainError('unconfirmed_cover', 'Check the uploaded cover.', 409);
  return owner.Id;
}

function checkKeys(object, allowed) {
  assertObject(object);
  if (Object.keys(object).some(key => !allowed.includes(key))) throw new DomainError('invalid_input', 'Unexpected edit property.');
}

async function prepare(context, commands, result) {
  const { repo } = context, client = snClient(repo);
  const timelines = new Map(), references = new Set(), writes = [];
  const destinations = new Set();
  function reserve(destination) {
    if (destinations.has(destination)) throw new DomainError('duplicate_edit', 'Supply each target once.', 409);
    destinations.add(destination);
  }
  async function timeline(id) {
    if (!timelines.has(id)) timelines.set(id, await target(client, repo, id, 'Timeline'));
    return timelines.get(id);
  }
  const patch = async (id, fields) => {
    const options = fields.Position === undefined ? projection : { ...projection, select: [...projection.select, 'Position'] };
    const { d } = await client.patch({ idOrPath: id, content: fields, oDataOptions: options });
    if (d?.Id !== id || (fields.Position !== undefined && d.Position !== fields.Position)) throw new DomainError('unconfirmed_edit', 'Check the saved content.', 409);
    return id;
  };
  // Validate reviewed entries together using the same projected collection as the preview.
  const reviewed = new Map();
  const ids = commands.filter(c => c?.action === 'update' && c.expectedRevision !== undefined)
    .map(c => assertId(c.targetId));
  if (ids.length) {
    requireScope(context, 'entries:write');
    const page = await repo.entryPage(client, repo.paths.timelines, { top: ids.length, ids });
    for (const row of page.items) reviewed.set(row.Id, row);
  }
  for (const command of commands) {
    assertObject(command);
    if (command.action === 'order') {
      checkKeys(command, ['action', 'timelineId', 'ids']);
      requireScope(context, 'entries:write');
      const { ids } = command;
      if (commands.length !== 1 || !Array.isArray(ids) || !ids.length || ids.length > 5000 || new Set(ids.map(assertId)).size !== ids.length)
        throw new DomainError('invalid_order', 'Supply one complete order of unique occurrence IDs.');
      const owner = await timeline(command.timelineId);
      const { d } = await client.loadCollection({ path: sdkPath(owner.Path), oDataOptions: {
        ...projection, select: [...projection.select, 'Position'], query: '+TypeIs:TimelineEntry' + filters, top: ids.length + 1,
      } });
      const positions = new Map(d.results.map(row => [row.Id, row.Position]));
      if (d.results.length !== ids.length || Number(d.__count ?? ids.length) !== ids.length ||
          d.results.some(row => row.ParentId !== owner.Id || row.Type !== 'TimelineEntry') || ids.some(id => !positions.has(id)))
        throw new DomainError('invalid_order', 'Reload the list and supply every occurrence exactly once.', 409);
      const changes = ids.map((id, i) => ({ id, Position: i + 1 })).filter(row => positions.get(row.id) !== row.Position);
      writes.push(async () => {
        // Keep each invocation bounded. A fresh request rechecks the full order
        // before continuing, so a sparse swap always takes one batch.
        const batch = changes.slice(0, 50);
        for (let i = 0; i < batch.length; i += 4) {
          const group = await Promise.allSettled(batch.slice(i, i + 4).map(({ id, Position }) => patch(id, { Position })));
          const failure = group.find(item => item.status === 'rejected');
          if (failure) throw failure.reason;
        }
        if (changes.length > batch.length) result.remaining = changes.length - batch.length;
        return owner.Id;
      });
    } else if (command.action === 'create') {
      const { type, parentId } = command;
      if (!TYPES.includes(type)) throw new DomainError('invalid_type', 'Invalid application type.');
      checkKeys(command, ['action', 'type', 'fields', ...(type === 'TimelineEntry' ? ['parentId'] : [])]);
      requireScope(context, scopes[type]);
      assertObject(command.fields);
      const fields = validateFields(type, { ...command.fields, Name: command.fields.Name || 'item-' + randomUUID() }, { create: true });
      const parentPath = type === 'TimelineEntry' ? (await timeline(parentId)).Path :
        type === 'Timeline' ? repo.paths.timelines : repo.paths.media;
      const destination = parentPath + '/' + fields.Name;
      reserve(destination.toLowerCase());
      if (fields.MediaItem) references.add(fields.MediaItem);
      writes.push(async () => {
        const { d } = await client.post({ parentPath: sdkPath(parentPath), contentType: type, content: fields, oDataOptions: projection });
        repo.scope(d, { expectedType: type });
        if (d.Type !== type || d.Path !== destination || d.Name !== fields.Name || (parentId && d.ParentId !== parentId))
          throw new DomainError('unconfirmed_edit', 'Check the created content.', 409);
        return assertId(d.Id);
      });
    } else if (command.action === 'fill-metadata') {
      reserve(assertId(command.targetId));
      requireScope(context, 'metadata:write');
      requireScope(context, 'media:write');
      checkKeys(command, ['action', 'targetId', 'proposal']);
      assertObject(command.proposal);
      assertObject(command.proposal.fields);
      checkKeys(command.proposal.fields, METADATA_FILL_FIELDS);
      const keys = Object.keys(command.proposal.fields);
      const cover = keys.includes('CoverImageUrl');
      writes.push(async () => {
        const owner = await target(client, repo, command.targetId, 'MediaItem', cover ? [...keys, 'CoverImageBin'] : keys);
        const result = metadataDiff(owner, command.proposal);
        if (result.protected.length || !result.diff.length || keys.some(key => !Object.hasOwn(owner, key))) {
          throw new DomainError('already_filled', 'Only missing metadata can be filled.', 409);
        }
        if (cover) {
          const binary = owner.CoverImageBin, resource = binary?.__mediaresource;
          if (binary !== null && !(resource?.content_type === '' && resource.media_etag === null))
            throw new DomainError('already_filled', 'Existing or unavailable artwork.', 409);
          const selection = await repo.images.selection(owner);
          if (selection.blocked || (selection.root && selection.root.value?.activeSetId !== null))
            throw new DomainError('already_filled', 'Existing or unavailable artwork.', 409);
        }
        return patch(owner.Id, result.fields);
      });
    } else if (command.action === 'fill-description' || command.action === 'fill-cover') {
      reserve(assertId(command.targetId));
      requireScope(context, 'timelines:write');
      if (command.action === 'fill-description') {
        checkKeys(command, ['action', 'targetId', 'description']);
        const fields = validateFields('Timeline', { Description: command.description });
        if (!fields.Description?.trim()) throw new DomainError('invalid_field', 'Supply a nonempty description.');
        writes.push(async () => {
          const owner = await target(client, repo, command.targetId, 'Timeline', ['Description']);
          if (!Object.hasOwn(owner, 'Description') || owner.Description?.trim())
            throw new DomainError('already_filled', 'Only missing descriptions can be filled.', 409);
          return patch(owner.Id, fields);
        });
      } else {
        requireScope(context, 'covers:write');
        checkKeys(command, ['action', 'targetId', 'mimeType', 'bytesBase64', 'fileName']);
        const bytes = decodeCover(command);
        writes.push(async () => {
          const owner = await target(client, repo, command.targetId, 'Timeline', ['CoverImageUrl', 'CoverImageBin']);
          const binary = owner.CoverImageBin, resource = binary?.__mediaresource;
          // Stock encodes an empty binary with an empty MIME type and no ETag.
          const empty = binary === null || (resource?.content_type === '' && resource.media_etag === null);
          if (!Object.hasOwn(owner, 'CoverImageUrl') || owner.CoverImageUrl || !empty)
            throw new DomainError('already_filled', 'Cover is present or unavailable.', 409);
          const selection = await repo.images.selection(owner);
          if (selection.blocked || (selection.root && selection.root.value?.activeSetId !== null))
            throw new DomainError('already_filled', 'Cover selection is active or unavailable.', 409);
          return cover(repo, owner, command, bytes);
        });
      }
    } else if (command.action === 'cover' || command.action === 'update') {
      reserve(assertId(command.targetId));
      const guarded = command.action === 'update' && command.expectedRevision !== undefined;
      const owner = guarded ? reviewed.get(command.targetId) : await target(client, repo, command.targetId);
      if (guarded && (!owner || owner.revision !== command.expectedRevision))
        throw new DomainError('revision_conflict', 'Review the current timeline entries before saving.', 409);
      requireScope(context, scopes[owner.Type]);
      if (command.action === 'cover') {
        checkKeys(command, ['action', 'targetId', 'mimeType', 'bytesBase64', 'fileName']);
        requireScope(context, 'covers:write');
        if (owner.Type === 'TimelineEntry') throw new DomainError('invalid_cover_target', 'Unsupported cover target.');
        const bytes = decodeCover(command);
        writes.push(() => cover(repo, owner, command, bytes));
      } else {
        checkKeys(command, ['action', 'targetId', 'fields', 'expectedRevision']);
        if (guarded) checkKeys(command.fields, REVIEWED_ENTRY_FIELDS);
        if (owner.Type === 'TimelineEntry') await timeline(owner.ParentId);
        const fields = validateFields(owner.Type, command.fields);
        if (fields.Name !== undefined) throw new DomainError('invalid_field', 'Use a saved plan to rename a path.');
        if (fields.MediaItem) references.add(fields.MediaItem);
        writes.push(() => patch(owner.Id, fields));
      }
    } else throw new DomainError('invalid_operation', 'Use a saved plan for this operation.');
  }
  if (references.size) {
    const query = '+TypeIs:MediaItem +(' + [...references].map(id => 'Id:' + id).join(' ') + ')' + filters;
    const { d } = await client.loadCollection({ path: sdkPath(repo.paths.media), oDataOptions: { ...projection, query, top: references.size } });
    for (const row of d.results) references.delete(repo.scope(row, { expectedType: 'MediaItem' }).Id);
    if (references.size) throw new DomainError('invalid_target', 'Referenced media unavailable.', 403);
  }
  return writes;
}

export async function edit(context, store, input, key) {
  const { repo, grant, principal } = context;
  if (!grant) throw new DomainError('scoped_credential_required', 'Use a scoped grant.', 403);
  requireScope(context, 'content:read');
  checkKeys(input, ['commands']);
  const path = 'edits/' + hash({ principal, key: assertUuid(key).toLowerCase() });
  const { commands } = input;
  if (commands !== undefined) {
    if (repo.config.readOnly) throw new DomainError('read_only', 'Writes are disabled.', 403);
    if (!Array.isArray(commands) || !commands.length || commands.length > 50) throw new DomainError('edit_limit', 'Supply 1 to 50 commands.');
    const digest = hash(commands);
    const claim = await store.blobs.setJSON(store.prefix + path + '/claim', { digest }, { onlyIfNew: true });
    if (claim.modified) {
      // Authentication already verified the bound identity. Check grant revocation
      // before each write and let SenseNet authorize the request itself.
      repo.beforeWrite = async () => {
        if (!await store.active(grant.id)) throw new DomainError('credential_revoked', 'Grant unavailable.', 401);
      };
      const result = { ok: true, planId: key, completed: [] };
      try {
        if (commands.some(command => command?.action === 'delete')) await recycle(context, commands, result);
        else {
          const writes = await prepare(context, commands, result);
          for (const [index, run] of writes.entries()) {
            const id = await run();
            if (!result.remaining) result.completed.push({ index, result: { id } });
          }
        }
      } catch (error) {
        result.ok = false;
        result.error = { code: error instanceof DomainError ? error.code : 'edit_failed', message: 'Inspect the list before continuing.' };
        result.status = repo.mutationDispatched ? 207 : error instanceof DomainError ? error.status : 502;
      }
      return store.immutable(path + '/result', result);
    }
    if ((await store.read(path + '/claim'))?.data.digest !== digest) throw new DomainError('idempotency_conflict', 'Key already used.', 409);
  }
  const prior = await store.read(path + '/result');
  if (!prior) throw new DomainError('edit_unconfirmed', 'No confirmed result. Inspect the list before continuing.', 409);
  return prior.data;
}
