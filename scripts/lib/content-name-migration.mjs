import { createHash } from 'node:crypto';
import { normalizeStrictContentName, isStrictContentName, STRICT_CONTENT_NAME_POLICY } from './strict-content-names.mjs';
import { FIELDS } from '../../client/domain/content.mjs';

const types = new Set(['Timeline', 'TimelineEntry', 'MediaItem', 'BookMediaItem', 'Folder']);
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (condition, message) => { if (!condition) throw new Error(message); };
const below = (path, root) => path.startsWith(root + '/');
const depth = path => path.split('/').length;
export const NAME_INVENTORY_FIELDS=[...new Set(Object.values(FIELDS).flat())].filter(field=>field!=='Name');
export function referenceId(value){if(value===null||value===undefined)return null;if(Array.isArray(value)){check(value.length<=1,'Ambiguous expanded content reference.');return value.length?referenceId(value[0]):null;}if(typeof value==='object'&&Object.hasOwn(value,'results'))return referenceId(value.results);const id=typeof value==='number'?value:value?.Id;check(Number.isSafeInteger(id)&&id>0,'Invalid expanded content reference.');return id;}
const guardFields=row=>Object.fromEntries(NAME_INVENTORY_FIELDS.filter(field=>Object.hasOwn(row,field)).map(field=>[field,field==='MediaItem'?referenceId(row[field]):row[field]]));

/** Offline, private metadata only. An inventory is evidence, never authority to write. */
export function migrationManifest(inventory, binding, { targetIds } = {}) {
  check(binding?.project?.startsWith('/Root/Content/') && !binding.project.endsWith('/'), 'Invalid project binding.');
  for (const key of ['repository', ...['baseUrl','authority'].filter(key=>binding[key]!==undefined)]) {
    const url = new URL(binding[key]);
    check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'Invalid HTTPS binding.');
  }
  check(inventory.scope === binding.project && Array.isArray(inventory.rows) && inventory.rows.length === inventory.total, 'Incomplete or differently scoped inventory.');
  check(inventory.rows.length>0&&inventory.rows.length<=10000,'Inventory exceeds the bounded migration limit.');
  const rows = inventory.rows, ids = new Map(), paths = new Set();
  if(targetIds!==undefined)check(Array.isArray(targetIds)&&targetIds.length>0&&targetIds.every(id=>Number.isSafeInteger(id)&&id>0)&&new Set(targetIds).size===targetIds.length,'Invalid explicit target selection.');
  for (const row of rows) {
    check(Number.isSafeInteger(row.Id) && row.Id > 0 && !ids.has(row.Id), 'Duplicate or invalid inventory ID.');
    check(typeof row.Name === 'string' && typeof row.Path === 'string' && (row.Path === binding.project || below(row.Path, binding.project)) && !paths.has(row.Path.toLowerCase()), 'Invalid or duplicate inventory path.');
    check(row.Path.endsWith('/' + row.Name) && !/[\\/]/.test(row.Name), 'Name/path mismatch.');
    ids.set(row.Id, row); paths.add(row.Path.toLowerCase());
  }
  check(rows.filter(row => row.Path === binding.project).length === 1, 'Project root is missing.');
  for (const row of rows.filter(row => row.Path !== binding.project)) {
    const parent = ids.get(row.ParentId);
    check(parent && row.Path === parent.Path + '/' + row.Name, 'Incomplete parent tree.');
  }
  const changes = [], finalNames = new Map();
  if(targetIds)for(const id of targetIds)check(ids.has(id)&&!isStrictContentName(ids.get(id).Name),'Selected ID is absent or already valid: '+id);
  for (const row of rows) {
    if(targetIds&&!targetIds.includes(row.Id))continue;
    if (isStrictContentName(row.Name)) continue;
    const supported = types.has(row.Type) && (row.Type === 'Timeline' ? row.Path.startsWith(binding.project + '/Timelines/') : row.Type === 'TimelineEntry' ? row.Path.startsWith(binding.project + '/Timelines/') : row.Path.startsWith(binding.project + '/MediaLibrary/'));
    check(supported && !/\/(?:\(images\)|_images|\(structure\)|ApiKeyStore)(?:\/|$)/i.test(row.Path), 'Invalid name on an unsupported/system target: ' + row.Id);
    const name = normalizeStrictContentName(row.Name);
    check(isStrictContentName(name) && name.length <= 100 && !/[\x00-\x1f\x7f]/.test(name), 'Normalization produced an invalid name: ' + row.Id);
    finalNames.set(row.Id, name);
    changes.push({ id: row.Id, parentId: row.ParentId, type: row.Type, oldName: row.Name, newName: name, oldPath: row.Path, modificationDate: row.ModificationDate, nodeGuid: row.NodeGuidText ?? null });
  }
  const siblings = new Set();
  for (const row of rows) {
    const key = row.ParentId + '\0' + (finalNames.get(row.Id) ?? row.Name).toLowerCase();
    check(!siblings.has(key), 'Normalized sibling collision: ' + row.Id); siblings.add(key);
  }
  const finalPaths = new Map();
  for (const row of [...rows].sort((a, b) => depth(a.Path) - depth(b.Path))) {
    finalPaths.set(row.Id, row.Path === binding.project ? row.Path : finalPaths.get(row.ParentId) + '/' + (finalNames.get(row.Id) ?? row.Name));
    check(finalPaths.get(row.Id).length <= 450, 'Projected native path exceeds 450 characters: ' + row.Id);
  }
  changes.sort((a, b) => depth(b.oldPath) - depth(a.oldPath) || a.id - b.id);
  for (const row of changes) row.finalPath = finalPaths.get(row.id);
  const pathMap = rows.filter(row => row.Path !== finalPaths.get(row.Id)).map(row => ({ id: row.Id, type: row.Type, oldName: row.Name, newName: finalNames.get(row.Id) ?? row.Name, oldPath: row.Path, newPath: finalPaths.get(row.Id), directRename: finalNames.has(row.Id) }));
  const baseline = rows.map(row => ({ id: row.Id, parentId: row.ParentId, type: row.Type, name: row.Name, path: row.Path, nodeGuid: row.NodeGuidText ?? null,contentGuard:guardFields(row) }));
  const manifest = { version: 2, kind: 'native-cms-name-migration', policy: STRICT_CONTENT_NAME_POLICY.version, selectedIds: targetIds ? [...targetIds].sort((a,b)=>a-b) : null, binding: Object.fromEntries(['repository','project',...['authority','baseUrl'].filter(key=>binding[key]!==undefined)].map(key => [key, binding[key]])), inventorySha256: digest(rows), inventoryCount: rows.length, baseline, changes, pathMap };
  return { ...manifest, sha256: digest(manifest) };
}

export function validateManifest(manifest) {
  const { sha256, ...unsigned } = manifest;
  check(manifest.version === 2 && manifest.kind === 'native-cms-name-migration' && sha256 === digest(unsigned), 'Migration manifest hash mismatch or non-native migration format.');
  check(manifest.policy===STRICT_CONTENT_NAME_POLICY.version&&Array.isArray(manifest.changes)&&Array.isArray(manifest.pathMap)&&Array.isArray(manifest.baseline),'Invalid migration manifest.');
  const changes=new Map(manifest.changes.map(row=>[row.id,row]));
  check(changes.size===manifest.changes.length,'Duplicate migration target.');
  const rows=manifest.baseline.map(row=>({...row.contentGuard,Id:row.id,ParentId:row.parentId,Type:row.type,Name:row.name,Path:row.path,NodeGuidText:row.nodeGuid,ModificationDate:changes.get(row.id)?.modificationDate}));
  const expected=migrationManifest({scope:manifest.binding.project,total:manifest.inventoryCount,rows},manifest.binding,{targetIds:manifest.selectedIds??undefined});
  check(digest(expected.changes)===digest(manifest.changes)&&digest(expected.pathMap)===digest(manifest.pathMap)&&digest(expected.baseline)===digest(manifest.baseline),'Migration instructions differ from native normalization.');
  return manifest;
}

/** Candidates only; never deployed automatically, and may include private pages. */
export function seoCandidates(manifest) {
  const candidates = [];
  for (const row of manifest.changes.filter(row => row.type === 'Timeline')) candidates.push({ id: row.id, from: '/timelines/' + encodeURIComponent(row.oldName), to: '/timelines/' + encodeURIComponent(row.newName), status: 301, requiresVisibilityReview: true });
  return candidates;
}

export function verifyMigration(manifest, inventory) {
  validateManifest(manifest);
  check(inventory.scope === manifest.binding.project && Array.isArray(inventory.rows) && inventory.rows.length===inventory.total && inventory.total>0 && inventory.total<=10000, 'Post-migration inventory is incomplete or differently scoped.');
  const rows = new Map(inventory.rows.map(row => [row.Id, row]));
  check(rows.size === inventory.total, 'Post-migration inventory IDs are duplicated.');
  const paths = new Map(manifest.pathMap.map(row => [row.id, row]));
  const baselineIds=new Set(manifest.baseline.map(row=>row.id)),unrelatedDrift={createdIds:[],deletedIds:[],changedIds:[]};
  for (const before of manifest.baseline) {
    const row = rows.get(before.id), renamed = paths.get(before.id);
    if(!renamed&&before.path!==manifest.binding.project){if(!row)unrelatedDrift.deletedIds.push(before.id);else if(row.ParentId!==before.parentId||row.Type!==before.type||row.Name!==before.name||row.Path!==before.path||(row.NodeGuidText??null)!==before.nodeGuid||digest(guardFields(row))!==digest(before.contentGuard))unrelatedDrift.changedIds.push(before.id);continue;}
    check(row && row.ParentId === before.parentId && row.Type === before.type && row.Name === (renamed?.newName ?? before.name) && row.Path === (renamed?.newPath ?? before.path) && (row.NodeGuidText ?? null) === before.nodeGuid, 'Post-migration identity/tree mismatch: ' + before.id);
    check(digest(guardFields(row))===digest(before.contentGuard),'Post-migration human/reference fields changed: '+before.id);
  }
  for(const row of inventory.rows){if(!baselineIds.has(row.Id))unrelatedDrift.createdIds.push(row.Id);let ancestor=row;const seen=new Set();while(ancestor&&!seen.has(ancestor.Id)){seen.add(ancestor.Id);if(paths.has(ancestor.Id)){check(paths.has(row.Id),'New descendant is outside the approved CMS audit: '+row.Id);break;}ancestor=rows.get(ancestor.ParentId);}}
  for (const item of manifest.pathMap) {
    const row = rows.get(item.id);
    check(row && row.Name === item.newName && row.Path === item.newPath && row.Type === item.type, 'Post-migration path mismatch: ' + item.id);
  }
  return { verified: true, directRenames: manifest.changes.length, affectedPaths: manifest.pathMap.length, inventoryCount: inventory.total, unrelatedDrift };
}
