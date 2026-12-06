/** Pure, identity-independent footprints for application mutations. These guard
 * application writers, not native repository writers or repository ACLs. */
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
const failClosed = () => ({ version: 1, resources: [{ key: 'project', mode: 'write' }] });
const invalid = () => { throw new TypeError('Invalid mutation scope.'); };
const requireId = value => { if (!id(value)) invalid(); return value; };
const nameKey = value => {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\\/<>:"|?*\x00-\x1f]/.test(value) || value === '.' || value === '..' || /[. ]$/.test(value)) invalid();
  return value.normalize('NFC').toLowerCase();
};
// read+change needs both guarantees: their union has write's conflict behavior.
const combinedMode = (a, b) => a === b ? a : 'write';

function validKey(key) {
  if (typeof key !== 'string' || key.length > MAX_KEY_LENGTH) return false;
  if (key === 'project') return true;
  // Only historical name-changing operations without a captured parent take
  // this namespace-wide write; ordinary named operations share its read.
  if (key === 'namespace:project') return true;
  const [kind, identifier, ...rest] = key.split(':');
  if (!idText(identifier)) return false;
  if (['node', 'subtree', 'namespace', 'children', 'references', 'image-root'].includes(kind)) return rest.length === 0;
  if (kind === 'image-generation') return rest.length === 1 && (idText(rest[0]) || UUID.test(rest[0]) && rest[0] === rest[0].toLowerCase());
  if (kind !== 'name' || rest.length !== 1) return false;
  try { return nameKey(rest[0]) === rest[0]; } catch { return false; }
}

/** Validate untrusted persisted scopes; return a sorted, deduplicated copy.
 * Invalid data throws instead of quietly becoming an empty/no-conflict scope. */
export function validateScope(scope) {
  if (!object(scope) || Object.keys(scope).some(key => !['version', 'resources'].includes(key)) || scope.version !== 1 || !Array.isArray(scope.resources) || scope.resources.length > MAX_RESOURCES) invalid();
  const resources = new Map();
  for (const resource of scope.resources) {
    if (!object(resource) || Object.keys(resource).some(key => !['key', 'mode'].includes(key)) || !validKey(resource.key) || !MODES.has(resource.mode) || resource.key === 'project' && resource.mode !== 'write') invalid();
    resources.set(resource.key, resources.has(resource.key) ? combinedMode(resources.get(resource.key), resource.mode) : resource.mode);
  }
  if (resources.has('project')) return failClosed();
  return { version: 1, resources: [...resources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, mode]) => ({ key, mode })) };
}

/** Merge a request/plan's footprints. Any malformed member stays fail closed. */
export function mergeScopes(scopes) {
  try {
    if (!Array.isArray(scopes) || scopes.length > MAX_RESOURCES) invalid();
    const resources = [];
    for (const scope of scopes) {
      const current = validateScope(scope);
      if (current.resources[0]?.key === 'project') return failClosed();
      resources.push(...current.resources);
      if (resources.length > MAX_RESOURCES) invalid();
    }
    return validateScope({ version: 1, resources });
  } catch { return failClosed(); }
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
