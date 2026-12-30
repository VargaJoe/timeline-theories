import { DomainError, assertId, assertObject, TYPES } from '../domain/content.mjs';
import { requireScope, scopes } from './plans.mjs';
import { filters, projection, sdkPath, snClient, target } from './sn-client.mjs';

const anyOf = (field, ids) => '+(' + ids.map(id => field + ':' + assertId(id)).join(' ') + ')';

async function query(client, path, expression, top) {
  const { d } = await client.loadCollection({ path: sdkPath(path), oDataOptions: {
    ...projection, query: expression + filters, top,
  } });
  if (!Array.isArray(d?.results) || !Number.isSafeInteger(d.__count) || d.__count < 0 ||
      d.results.length !== Math.min(d.__count, top) || (top > 1 && d.__count > top) ||
      new Set(d.results.map(row => assertId(row.Id))).size !== d.results.length)
    throw new DomainError('incomplete_inventory', 'Reload the selection before deleting.', 409);
  return d.results;
}

// Only the caller's client resolves deletion targets and sends the recycle request.
// Use the configured read-only catalog when available to catch hidden references.
export async function recycle(context, commands, result) {
  const { repo } = context;
  const ids = commands.map(command => {
    assertObject(command);
    if (command.action !== 'delete' || !TYPES.includes(command.type) || typeof command.path !== 'string' ||
        Object.keys(command).some(key => !['action', 'targetId', 'type', 'path'].includes(key)))
      throw new DomainError('invalid_input', 'Supply IDs, types and paths in a separate delete batch.');
    requireScope(context, scopes[command.type]);
    if (command.type === 'Timeline') requireScope(context, 'entries:write');
    return assertId(command.targetId);
  });
  const selected = new Set(ids);
  if (selected.size !== ids.length) throw new DomainError('duplicate_edit', 'Supply each target once.', 409);
  const client = snClient(repo), root = repo.paths.root;
  const rows = await query(client, root, anyOf('Id', ids), ids.length);
  const byId = new Map(rows.map(row => [row.Id, repo.scope(row)]));
  for (const { targetId, type, path } of commands) {
    const row = byId.get(targetId);
    if (row?.Type !== type || row.Path !== path || selected.has(row.ParentId))
      throw new DomainError('invalid_target', 'Reload the selected items and avoid overlapping deletions.', 409);
  }
  const catalog = repo.inventoryCredential ? snClient(repo.inventory()) : client;
  const media = rows.filter(row => ['MediaItem', 'BookMediaItem'].includes(row.Type));
  // A media item can be shared with a private timeline outside the caller's view.
  if (media.length) {
    const references = '+TypeIs:TimelineEntry ' + anyOf('MediaItem', media.map(row => row.Id));
    if ((await query(catalog, root, references, 1)).length)
      throw new DomainError('shared_reference_conflict', 'Remove referenced media from its timelines first.', 409);
    // Only a negative result requires proof that this catalog covers private lists.
    await repo.verifyInventory();
  }
  const entries = rows.filter(row => row.Type === 'TimelineEntry');
  for (const parent of new Set(entries.map(row => row.ParentId))) await target(client, repo, parent, 'Timeline');
  if (entries.length && (await query(catalog, root, anyOf('ParentId', entries.map(row => row.Id)), 1)).length)
    throw new DomainError('unexpected_children', 'An occurrence has children.', 409);
  const mediaChildren = media.length && (await query(catalog, root, anyOf('ParentId', media.map(row => row.Id)), 1)).length;
  for (const owner of rows.filter(row => row.Type === 'Timeline' || (mediaChildren && row.Type !== 'TimelineEntry'))) {
    const subtree = await query(client, owner.Path, '+TypeIs:GenericContent', 10000);
    if (!subtree.some(row => row.Id === owner.Id)) throw new DomainError('invalid_target', 'Reload the selection.', 409);
    if (catalog !== client) {
      const inventory = await query(catalog, owner.Path, '+TypeIs:GenericContent', 10000);
      const visible = new Set(subtree.map(row => row.Id));
      if (inventory.length !== visible.size || inventory.some(row => !visible.has(row.Id)))
        throw new DomainError('incomplete_inventory', 'The selection contains unavailable items.', 403);
    }
    const children = subtree.filter(row => row.Id !== owner.Id);
    const extra = children.filter(row => !(owner.Type === 'Timeline' && row.Type === 'TimelineEntry' && row.ParentId === owner.Id));
    if (extra.length) {
      requireScope(context, 'covers:write');
      await repo.images.managedTree(owner, extra);
    }
  }

  const { d } = await client.delete({ idOrPath: ids, permanent: false });
  const failed = () => new DomainError('unconfirmed_delete', 'Inspect the recycle bin and reload the selection.', 409);
  if (!Array.isArray(d?.results) || !Array.isArray(d.errors) || d.__count !== d.results.length ||
      d.results.some(row => !selected.has(row?.Id))) throw failed();
  const confirmed = new Set(d.results.map(row => row.Id));
  if (confirmed.size !== d.results.length || d.errors.some(error => !selected.has(error?.content?.Id) ||
      confirmed.has(error.content.Id))) throw failed();
  for (const [index, id] of ids.entries()) {
    if (confirmed.has(id)) result.completed.push({ index, result: { id, deleted: true } });
  }
  if (d.errors.length || result.completed.length !== ids.length) throw failed();
}
