/** Pure, identity-independent footprints for application mutations. These guard
 * application writers, not native repository writers or repository ACLs. */
import { MAX_POSTER_SOURCES } from '../utils/posterStripLayout.mjs';

const MAX_RESOURCES = 60000;
const MAX_KEY_LENGTH = 2048;
const MODES = new Set(['read', 'write', 'change']);
const TYPES = new Set(['Timeline', 'TimelineEntry', 'MediaItem', 'BookMediaItem']);
const IMAGES = new Set(['image-draft', 'image-variant', 'image-seal', 'image-delete']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => Number.isSafeInteger(value) && value > 0;
const idText = value => /^[1-9][0-9]*$/.test(value) && id(Number(value));
const own = (value, key) => Object.hasOwn(value, key);
const failClosed = (version = 1) => ({ version, resources: [{ key: 'project', mode: 'write' }] });
const invalid = () => { throw new TypeError('Invalid mutation scope.'); };
const requireId = value => { if (!id(value)) invalid(); return value; };
const nameKey = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\\/<>:"|?*\x00-\x1f]/.test(value) || value === '.' || value === '..' || /[. ]$/.test(value)) invalid();
  return value.normalize('NFC').toLowerCase();
};
// read+change needs both guarantees: their union has write's conflict behavior.
const combinedMode = (a, b) => a === b ? a : 'write';

function validKey(key, version) {
  if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH) return false;
  if (key === 'project') return true;
  // Only historical name-changing operations without a captured parent take
  // this namespace-wide write; ordinary named operations share its read.
  if (key === 'namespace:project') return true;
  const [kind, identifier, ...rest] = key.split(':');
  if (!idText(identifier)) return false;
  if (['node', 'subtree', 'namespace', 'children', 'references', 'image-root'].includes(kind)) return rest.length === 0;
  if (version === 2 && kind === 'image-selection') return rest.length === 0;
  if (kind === 'image-generation') return rest.length === 1 && (idText(rest[0]) || UUID.test(rest[0]) && rest[0] === rest[0].toLowerCase());
  if (kind !== 'name' || rest.length !== 1) return false;
  try { return nameKey(rest[0]) === rest[0]; } catch { return false; }
}

/** Validate untrusted persisted scopes; return a sorted, deduplicated copy.
 * Invalid data throws instead of quietly becoming an empty/no-conflict scope. */
export function validateScope(scope) {
  if (!object(scope) || Object.keys(scope).some(key => !['version', 'resources'].includes(key)) || ![1, 2].includes(scope.version) || !Array.isArray(scope.resources) || scope.resources.length > MAX_RESOURCES) invalid();
  const resources = new Map();
  for (const resource of scope.resources) {
    if (!object(resource) || Object.keys(resource).some(key => !['key', 'mode'].includes(key)) || !validKey(resource.key, scope.version) || !MODES.has(resource.mode) || resource.key === 'project' && resource.mode !== 'write') invalid();
    resources.set(resource.key, resources.has(resource.key) ? combinedMode(resources.get(resource.key), resource.mode) : resource.mode);
  }
  if (resources.has('project')) return failClosed(scope.version);
  return { version: scope.version, resources: [...resources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, mode]) => ({ key, mode })) };
}

/** Merge a request/plan's footprints. Any malformed member stays fail closed. */
export function mergeScopes(scopes) {
  const version = Array.isArray(scopes) && scopes.some(scope => scope?.version === 2) ? 2 : 1;
  try {
    if (!Array.isArray(scopes) || scopes.length > MAX_RESOURCES) invalid();
    const resources = [];
    for (const scope of scopes) {
      const current = validateScope(scope);
      if (current.resources[0]?.key === 'project') return failClosed(version);
      resources.push(...current.resources);
      if (resources.length > MAX_RESOURCES) invalid();
    }
    return validateScope({ version, resources });
  } catch { return failClosed(version); }
}

export function scopesConflict(a, b) {
  try {
    const left = validateScope(a), right = validateScope(b);
    if (!left.resources.length || !right.resources.length) return false;
    if (left.resources[0]?.key === 'project' || right.resources[0]?.key === 'project') return true;
    const modes = new Map(left.resources.map(resource => [resource.key, resource.mode]));
    return right.resources.some(({ key, mode }) => modes.has(key) && !(mode === modes.get(key) && mode !== 'write'));
  } catch { return true; }
}

/** Whether a predeclared footprint covers a later, more precise footprint. */
export function scopeContains(outer, inner) {
  try {
    outer = validateScope(outer); inner = validateScope(inner);
    if (outer.resources[0]?.key === 'project') return true;
    const modes = new Map(outer.resources.map(resource => [resource.key, resource.mode]));
    return inner.resources.every(({ key, mode }) => modes.get(key) === 'write' || modes.get(key) === mode);
  } catch { return false; }
}

/** Derive only from the approved payload and captured before-state. There are
 * deliberately no backend calls, user/principal keys, or clock-based guesses.
 * Optional before.ancestors contains captured ancestor snapshots/IDs. */
export function mutationScope(payload, before = {}, { legacy = false } = {}) {
  try {
    if (!object(payload) || !object(before)) invalid();
    const resources = [];
    const add = (kind, identifier, mode) => {
      resources.push({ key: `${kind}:${requireId(identifier)}`, mode });
      if (resources.length > MAX_RESOURCES) invalid();
    };
    const guard = snapshot => {
      if (snapshot === undefined || snapshot === null) return;
      if (!object(snapshot)) invalid();
      if (snapshot.ParentId !== undefined && snapshot.ParentId !== null && snapshot.ParentId !== 0) add('subtree', snapshot.ParentId, 'read');
    };
    const ancestors = before.ancestors ?? [];
    if (!Array.isArray(ancestors) || ancestors.length > MAX_RESOURCES) invalid();
    for (const ancestor of ancestors) add('subtree', object(ancestor) ? ancestor.Id : ancestor, 'read');
    const sourceReads = manifest => {
      if (!manifest) return;
      if (!object(manifest)) invalid();
      if (manifest.sourceIds !== undefined) {
        if (!Array.isArray(manifest.sourceIds) || manifest.sourceIds.length > MAX_RESOURCES) invalid();
        for (const sourceId of manifest.sourceIds) add('node', sourceId, 'read');
      }
      if (manifest.sourceStamps !== undefined) {
        if (!Array.isArray(manifest.sourceStamps) || manifest.sourceStamps.length > MAX_RESOURCES) invalid();
        for (const source of manifest.sourceStamps) { if (!object(source)) invalid(); add('node', source.id, 'read'); }
      }
    };
    const generation = (ownerId, generationId, mode) => {
      if (typeof generationId !== 'string' || !UUID.test(generationId)) invalid();
      resources.push({ key: `image-generation:${ownerId}:${generationId.toLowerCase()}`, mode });
    };
    const named = (parentId, name) => {
      resources.push({ key: 'namespace:project', mode: id(parentId) ? 'read' : 'write' });
      if (!id(parentId)) return;
      add('namespace', parentId, 'read');
      if (name === undefined) add('namespace', parentId, 'write');
      else resources.push({ key: `name:${parentId}:${nameKey(name)}`, mode: 'write' });
    };
    const reference = mediaId => { if (mediaId !== undefined && mediaId !== null) add('references', mediaId, 'change'); };
    const removed = snapshot => {
      const targetId = requireId(snapshot.Id ?? snapshot.id);
      add('node', targetId, 'write'); add('subtree', targetId, 'write'); guard(snapshot);
      if (id(snapshot.ParentId)) { named(snapshot.ParentId, snapshot.Name); add('children', snapshot.ParentId, 'change'); }
      if (snapshot.Type === 'TimelineEntry') reference(snapshot.MediaItem);
    };

    if (IMAGES.has(payload.action)) {
      const ownerId = requireId(payload.targetId), owner = before.owner;
      if (owner?.Id !== undefined && owner.Id !== ownerId) invalid();
      guard(owner); add('subtree', ownerId, 'read');
      // Old drafts could PATCH the owner AllowedChildTypes before creating the
      // root. A historical snapshot lacking root metadata must retain that lock.
      const knownRoot = own(before, 'root') && object(before.root) && id(before.root.Id);
      const historicalRoot = !own(before, 'root');
      add('node', ownerId, legacy && historicalRoot ? 'write' : 'read');
      add('image-root', ownerId, knownRoot ? 'read' : 'write');
      if (before.root !== undefined && before.root !== null && !knownRoot) invalid();
      const manifest = before.manifest ?? payload.manifest;
      const generationId = manifest?.generationId ?? payload.generationId;
      if (generationId !== undefined) generation(ownerId, generationId, 'write');
      else add('image-root', ownerId, 'write'); // set IDs alone cannot match an old UUID-only draft.
      if (payload.setId !== undefined) {
        add('node', payload.setId, payload.action === 'image-delete' ? 'write' : 'read');
        resources.push({ key: `image-generation:${ownerId}:${requireId(payload.setId)}`, mode: 'write' });
        if (payload.action === 'image-delete') add('subtree', payload.setId, 'write');
      } else if (payload.action !== 'image-draft' && !legacy) invalid();
      // Historical pre-journal job mappings contain action/owner only. They
      // conservatively reserve this owner's images, never the entire project.
      if (payload.action !== 'image-delete') sourceReads(manifest);
      return validateScope({ version: 1, resources });
    }

    if (payload.action === 'create') {
      if (!TYPES.has(payload.type)) invalid();
      const parentId = requireId(payload.parentId);
      if (before.parent?.Id !== undefined && before.parent.Id !== parentId) invalid();
      guard(before.parent); add('node', parentId, 'read'); add('subtree', parentId, 'read');
      named(parentId, payload.fields?.Name); add('children', parentId, 'change');
      if (payload.type === 'TimelineEntry') { reference(payload.fields?.MediaItem); add('node', payload.fields.MediaItem, 'read'); }
      return validateScope({ version: 1, resources });
    }

    const targetId = requireId(payload.targetId), snapshot = before.snapshot;
    if (!['update', 'cover', 'delete', 'order', 'cover-presentation'].includes(payload.action)) invalid();
    if (snapshot?.Id !== undefined && snapshot.Id !== targetId) invalid();
    if (snapshot?.Type !== undefined && payload.type !== undefined && snapshot.Type !== payload.type) invalid();
    const type = snapshot?.Type ?? payload.type;
    if (!TYPES.has(type)) invalid();
    guard(snapshot);

    if (payload.action === 'order') {
      guard(before.timeline); add('node', targetId, 'read'); add('subtree', targetId, 'read'); add('children', targetId, 'read');
      if (!Array.isArray(payload.entries) || !payload.entries.length) invalid();
      for (const entry of payload.entries) { if (!object(entry)) invalid(); add('node', entry.id, 'write'); }
      if (before.members !== undefined) {
        if (!Array.isArray(before.members)) invalid();
        for (const member of before.members) { if (!object(member)) invalid(); add('node', member.Id, 'write'); guard(member); }
      }
    } else {
      add('node', targetId, 'write');
      const rename = payload.action === 'update' && own(payload.fields ?? {}, 'Name');
      if (payload.action === 'delete' || rename) {
        add('subtree', targetId, 'write');
        const parentId = snapshot?.ParentId ?? before.parent?.Id;
        if (id(parentId)) {
          named(parentId, snapshot?.Name); add('children', parentId, 'change');
          if (rename) named(parentId, payload.fields.Name);
        } else named(undefined);
      } else add('subtree', targetId, 'read');

      if (payload.action === 'delete') {
        if (['MediaItem', 'BookMediaItem'].includes(type)) add('references', targetId, 'read');
        if (type === 'TimelineEntry') reference(snapshot?.MediaItem);
        for (const list of [payload.entries ?? [], payload.managed ?? []]) {
          if (!Array.isArray(list)) invalid();
          for (const member of list) { if (!object(member)) invalid(); removed(member); }
        }
        if (before.members !== undefined) {
          if (!Array.isArray(before.members)) invalid();
          for (const member of before.members) { if (!object(member)) invalid(); removed(member); }
        }
        if (type === 'Timeline') add('children', targetId, 'read');
        add('image-root', targetId, 'write');
      }
      if (type === 'TimelineEntry' && payload.action === 'update' && own(payload.fields ?? {}, 'MediaItem')) {
        reference(snapshot?.MediaItem); reference(payload.fields.MediaItem); add('node', payload.fields.MediaItem, 'read');
      }
      if (payload.action === 'cover-presentation') {
        // Activation changes owner selection; generation payloads only read it.
        add('image-root', targetId, 'read'); sourceReads(payload.presentation);
        if (payload.setId !== null) {
          add('node', payload.setId, 'read');
          resources.push({ key: `image-generation:${targetId}:${requireId(payload.setId)}`, mode: 'read' });
          if (payload.presentation?.generationId !== undefined) generation(targetId, payload.presentation.generationId, 'read');
        }
      }
    }
    return validateScope({ version: 1, resources });
  } catch { return failClosed(); }
}

const imageOwners = new Set(['Timeline', 'MediaItem', 'BookMediaItem']);
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const revision = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const canonicalImageRoot = (root, owner) => object(root) && id(root.Id)
  && typeof owner?.Path === 'string' && root.Path === owner.Path + '/(images)';
const onlyKeys = (value, keys) => {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) invalid();
};
function renameScope(payload, before) {
  const root = before.snapshot, parent = before.parent, descendants = before.descendants;
  const targetId = requireId(payload.targetId), parentId = requireId(payload.parentId);
  if (!object(root) || root.Id !== targetId || root.Type !== payload.type || !TYPES.has(root.Type) && root.Type !== 'Folder'
    || root.ParentId !== parentId || root.Path !== payload.path || root.revision !== payload.expectedRevision || !revision(payload.expectedRevision)
    || !object(parent) || parent.Id !== parentId || parent.revision !== payload.parentRevision || !revision(payload.parentRevision)
    || typeof parent.Path !== 'string' || root.Path !== parent.Path + '/' + root.Name
    || typeof payload.name !== 'string' || /[\s\u0085]/u.test(payload.name)
    || !Array.isArray(descendants) || !Array.isArray(payload.descendants) || descendants.length > 10000
    || JSON.stringify(descendants) !== JSON.stringify(payload.descendants)) invalid();
  const resources = [
    { key: `node:${targetId}`, mode: 'write' }, { key: `subtree:${targetId}`, mode: 'write' },
    { key: `subtree:${parentId}`, mode: 'read' }, { key: 'namespace:project', mode: 'read' },
    { key: `namespace:${parentId}`, mode: 'read' }, { key: `children:${parentId}`, mode: 'change' },
    { key: `name:${parentId}:${nameKey(root.Name)}`, mode: 'write' },
    { key: `name:${parentId}:${nameKey(payload.name)}`, mode: 'write' },
  ];
  const rows = new Map(); let previous = 0;
  for (const row of descendants) {
    onlyKeys(row, ['Id', 'ParentId', 'Type']); requireId(row.Id); requireId(row.ParentId);
    if (row.Id <= previous || row.Id === targetId || typeof row.Type !== 'string' || !row.Type) invalid();
    previous = row.Id; rows.set(row.Id, row);
    resources.push({ key: `node:${row.Id}`, mode: 'write' }, { key: `subtree:${row.Id}`, mode: 'write' });
  }
  // Every existing descendant, including leaves, holds its own node/subtree.
  // This fences deep updates and creates without serializing unrelated trees.
  const connected = new Set([targetId]);
  for (const row of descendants) {
    const chain = new Set(); let current = row;
    while (!connected.has(current.Id)) {
      if (chain.has(current.Id)) invalid(); chain.add(current.Id);
      if (connected.has(current.ParentId)) break;
      current = rows.get(current.ParentId); if (!current) invalid();
    }
    for (const id of chain) connected.add(id);
  }
  return validateScope({ version: 2, resources });
}
function checkedVariant(variant, { withId = true } = {}) {
  onlyKeys(variant, ['id', 'name', 'width', 'height', 'mimeType', 'byteLength', 'sha256']);
  if (withId) requireId(variant.id); else if (own(variant, 'id')) invalid();
  if (!Number.isInteger(variant.width) || variant.width < 1 || variant.width > 4096
    || !Number.isInteger(variant.height) || variant.height < 1 || variant.height > 4096
    || variant.width * variant.height > 4 * 1024 * 1024 || variant.name !== `w${variant.width}`
    || !['image/png', 'image/jpeg', 'image/webp'].includes(variant.mimeType)
    || !Number.isSafeInteger(variant.byteLength) || variant.byteLength < 1 || variant.byteLength > 1024 * 1024
    || !sha256(variant.sha256)) invalid();
}
function checkedVariants(variants, { empty = false } = {}) {
  if (!Array.isArray(variants) || variants.length > 3 || !empty && !variants.length) invalid();
  variants.forEach(variant => checkedVariant(variant));
  if (new Set(variants.map(variant => variant.id)).size !== variants.length
    || new Set(variants.map(variant => variant.name)).size !== variants.length
    || variants.reduce((sum, variant) => sum + variant.byteLength, 0) > 3 * 1024 * 1024) invalid();
}
function checkedManifest(manifest, ownerId) {
  onlyKeys(manifest, ['schemaVersion', 'kind', 'projectPath', 'ownerId', 'generationId', 'sourceIds', 'sourceStamps', 'recipe', 'variants']);
  if (manifest.schemaVersion !== 1 || manifest.ownerId !== ownerId || typeof manifest.generationId !== 'string' || !UUID.test(manifest.generationId)
    || !['timeline-composite', 'media-sizes'].includes(manifest.kind) || typeof manifest.projectPath !== 'string' || !manifest.projectPath.startsWith('/')
    || manifest.projectPath.length > MAX_KEY_LENGTH || !Array.isArray(manifest.sourceIds) || !manifest.sourceIds.length
    || manifest.sourceIds.length > MAX_POSTER_SOURCES || new Set(manifest.sourceIds).size !== manifest.sourceIds.length) invalid();
  manifest.sourceIds.forEach(requireId);
  if (manifest.kind === 'media-sizes' && (manifest.sourceIds.length !== 1 || manifest.sourceIds[0] !== ownerId)) invalid();
  onlyKeys(manifest.recipe, ['template', 'sourceIds', 'seed']);
  if (manifest.recipe.template !== (manifest.kind === 'timeline-composite' ? 'poster-strip-v1' : 'media-sizes-v1')
    || !Array.isArray(manifest.recipe.sourceIds) || manifest.recipe.sourceIds.length !== manifest.sourceIds.length
    || manifest.recipe.sourceIds.some((sourceId, index) => sourceId !== manifest.sourceIds[index])
    || manifest.recipe.seed !== undefined && (!Number.isInteger(manifest.recipe.seed) || manifest.recipe.seed < 0 || manifest.recipe.seed > 2147483647)) invalid();
  if (!Array.isArray(manifest.sourceStamps) || manifest.sourceStamps.length !== manifest.sourceIds.length) invalid();
  manifest.sourceStamps.forEach((source, index) => {
    onlyKeys(source, ['id', 'stamp']);
    if (source.id !== manifest.sourceIds[index] || !sha256(source.stamp)) invalid();
  });
  checkedVariants(manifest.variants, { empty: true });
  return manifest;
}

/** v1 above is the frozen derivation used to validate historical saved rows.
 * Callers validate those immutable records before asking for this effective v2
 * footprint; never replace the saved holder scope or use it as stop evidence.
 * Additive staging does not change owner fields, sources, or active selection.
 * Its retained subtree reads still fence owner/ancestor deletion and renaming;
 * source stamps and current permissions are checked again at seal/activation. */
export function currentMutationScope(payload, before = {}, options = {}) {
  try {
    if (!object(payload) || !object(before) || !object(options)) invalid();
    // New rename intents are v2 only; the historical v1 derivation stays frozen.
    if (payload.action === 'rename') return renameScope(payload, before);
    const historical = mutationScope(payload, before, options);
    if (historical.resources[0]?.key === 'project') return failClosed(2);
    const ownerId = payload.targetId;
    if (['image-draft', 'image-variant', 'image-seal'].includes(payload.action)) {
      requireId(ownerId);
      const owner = before.owner;
      if (owner !== undefined && (!object(owner) || owner.Id !== ownerId || !imageOwners.has(owner.Type))) invalid();
      const draft = payload.action === 'image-draft';
      if (draft && (!owner || !revision(payload.expectedRevision))) invalid();
      const manifest = checkedManifest(draft ? payload.manifest : before.manifest, ownerId);
      if (owner && manifest.kind !== (owner.Type === 'Timeline' ? 'timeline-composite' : 'media-sizes')) invalid();
      if (typeof owner?.Path === 'string' && !owner.Path.startsWith(manifest.projectPath + '/')) invalid();
      if (payload.generationId !== undefined && payload.generationId !== manifest.generationId) invalid();
      if (draft) {
        if (payload.generationId !== manifest.generationId || manifest.variants.length) invalid();
        if (before.manifest !== undefined && checkedManifest(before.manifest, ownerId).generationId !== manifest.generationId) invalid();
      } else {
        requireId(payload.setId);
        if (before.setId !== payload.setId || !sha256(payload.manifestHash) || before.sealed !== undefined && before.sealed !== false) invalid();
        if (payload.action === 'image-seal') checkedVariants(payload.variants);
        else checkedVariant(payload.variant, { withId: false });
      }
      const resources = historical.resources.filter(resource => resource.key.startsWith('subtree:'));
      // A late canonical create can shadow an existing legacy _images root.
      // Only a proven canonical root or a potential root creator may commute;
      // existing legacy/unproven storage retains its binding against creators.
      const rootMode = canonicalImageRoot(before.root, owner)
        || draft && (before.root === undefined || before.root === null) ? 'change' : 'read';
      resources.push({ key: `image-root:${ownerId}`, mode: rootMode },
        { key: `image-generation:${ownerId}:${manifest.generationId.toLowerCase()}`, mode: 'write' });
      if (!draft) resources.push({ key: `image-generation:${ownerId}:${payload.setId}`, mode: 'write' });
      return validateScope({ version: 2, resources });
    }
    if (payload.action === 'cover-presentation') {
      requireId(ownerId);
      if (!object(before.snapshot) || before.snapshot.Id !== ownerId || !imageOwners.has(before.snapshot.Type) || !revision(payload.expectedRevision)) invalid();
      const presentation = payload.presentation;
      onlyKeys(presentation, ['setId', 'generationId', 'manifestHash', 'sourceStamps']);
      if (presentation.setId !== payload.setId) invalid();
      if (payload.setId !== null) {
        requireId(payload.setId);
        if (typeof presentation.generationId !== 'string' || !UUID.test(presentation.generationId) || !sha256(presentation.manifestHash)
          || !Array.isArray(presentation.sourceStamps) || !presentation.sourceStamps.length || presentation.sourceStamps.length > MAX_POSTER_SOURCES) invalid();
        presentation.sourceStamps.forEach(source => { onlyKeys(source, ['id', 'stamp']); requireId(source.id); if (!sha256(source.stamp)) invalid(); });
        if (new Set(presentation.sourceStamps.map(source => source.id)).size !== presentation.sourceStamps.length) invalid();
      } else if (Object.keys(presentation).some(key => key !== 'setId')) invalid();
      const rootMode = canonicalImageRoot(before.root, before.snapshot) ? 'change' : 'read';
      const resources = historical.resources.map(resource => resource.key === `node:${ownerId}` ? { ...resource, mode: 'read' }
        : resource.key === `image-root:${ownerId}` ? { ...resource, mode: rootMode } : resource);
      resources.push({ key: `image-selection:${ownerId}`, mode: 'write' });
      return validateScope({ version: 2, resources });
    }
    return validateScope({ version: 2, resources: historical.resources });
  } catch { return failClosed(2); }
}
