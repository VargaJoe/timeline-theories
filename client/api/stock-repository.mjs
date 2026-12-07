import https from 'node:https';
import { createHash, randomBytes } from 'node:crypto';
import { Repository } from './repository.mjs';
import { DomainError, TYPES, FIELDS, assertId, assertMembership, safeName, writeName, validateFields } from '../domain/content.mjs';
import { ImageAssets, isImageMutation } from './image-assets.mjs';
import { storedCoverMime } from './covers.mjs';
import { repositoryRejection } from './repository-diagnostics.mjs';

const HEADERS = ['Id', 'ParentId', 'Name', 'Path', 'Type'];
const STAMPS = ['CreationDate', 'CreatedById', 'ModificationDate', 'ModifiedById', 'Version', 'VersionId'];
const COVER_TYPES = new Set(['Timeline', 'MediaItem', 'BookMediaItem']);
const RENAME_COVER_LIMIT = 10 * 1024 * 1024;
const nodeGuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) && value !== '00000000-0000-0000-0000-000000000000';
const binaryMime = value => typeof value === 'string' && /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/.test(value);
function renameCoverProof(value, type) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (['absent', 'not-applicable'].includes(value.state)) return Object.keys(value).length === 1 && (value.state !== 'not-applicable' || !COVER_TYPES.has(type));
  return value.state === 'present' && Object.keys(value).length === 4 && /^[a-f0-9]{64}$/.test(value.sha256)
    && Number.isSafeInteger(value.byteLength) && value.byteLength >= 0 && value.byteLength <= RENAME_COVER_LIMIT && binaryMime(value.contentType);
}
// The live cloud schema predates these optional local M0 additions. Reads
// remain useful; writing an unsupported optional field still fails preflight.
const OPTIONAL_FIELDS = new Set(['Year','SeriesName']);
const TRANSPORT_ERRORS = new Set(['repository_transport', 'repository_timeout', 'repository_limit', 'backend_failure', 'backend_contract']);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const snapshotRevision = value => 'sha256:' + createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
const sameIds = (left, right) => left.length === right.length && new Set(right).size === right.length && left.every(id => right.includes(id));
const SNAPSHOT_READ_CONCURRENCY = 8;
const UPSTREAM_REQUEST_LIMIT = 16;
function upstreamLimiter() {
  let active = 0;
  const waiting = [];
  return async task => {
    if (active < UPSTREAM_REQUEST_LIMIT) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try { return await task(); }
    finally {
      // Hand the occupied slot directly to the next reader, preventing a new
      // request from jumping ahead of an already admitted waiter.
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}

/** Stock HTTP transport. Concurrency and durable receipts belong to the application's coordinator. */
export class StockRepository extends Repository {
  constructor(config, credential, { inventoryCredential, limitRequest } = {}) {
    super(config, credential);
    this.inventoryCredential = inventoryCredential ?? config.inventoryCredential;
    this.schemas = new Map();
    this.inventoryVerification = null;
    this.images = new ImageAssets(this);
    // Each authenticated invocation owns its repository. Related anonymous or
    // inventory reads share the bound, never another invocation's caller data.
    this.limitRequest = limitRequest ?? upstreamLimiter();
  }

  async request(url, { method = 'GET', body, headers: extraHeaders = {}, maxBytes = 20 * 1024 * 1024, onDispatch } = {}) {
    if (this.config.signal?.aborted) fail('function_deadline', 'The app invocation deadline expired before dispatch.', 409);
    const target = new URL(url);
    if (target.origin !== this.config.repositoryUrl || target.username || target.password) fail('repository_mismatch', 'Repository origin mismatch.', 403);
    if (Object.keys(extraHeaders).some(key => ['authorization', 'apikey', 'host'].includes(key.toLowerCase()))) fail('invalid_headers', 'Repository credentials cannot be overridden.');
    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase()) && this.beforeWrite) await this.beforeWrite();
    if (this.config.signal?.aborted) fail('function_deadline', 'The app invocation deadline expired before dispatch.', 409);
    const headers = { Accept: 'application/json', ...extraHeaders, ...(this.credential ? { [this.credential.mode === 'ApiKey' ? 'ApiKey' : 'Authorization']: this.credential.mode === 'ApiKey' ? this.credential.value : 'Bearer ' + this.credential.value } : {}) };
    if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') { body = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    if (body !== undefined) headers['Content-Length'] = Buffer.byteLength(body);
    const dispatch = () => {
      if (this.config.signal?.aborted) fail('function_deadline', 'The app invocation deadline expired before dispatch.', 409);
      return new Promise((resolve, reject) => {
        const req = https.request(target, { method, headers, signal: this.config.signal, ...(this.config.ca ? { ca: this.config.ca } : {}) }, res => {
          const parts = []; let length = 0;
          res.on('data', part => { length += part.length; if (length > maxBytes) req.destroy(new DomainError('repository_limit', 'Repository response exceeds the byte limit.', 502)); else parts.push(part); });
          res.on('error', () => reject(new DomainError('repository_transport', 'Repository response was interrupted.', 502)));
          res.on('end', () => {
            const bytes = Buffer.concat(parts); let json; try { json = JSON.parse(bytes.toString('utf8')); } catch { json = null; }
            if (res.statusCode < 200 || res.statusCode >= 300) {
              const exceptionType = String(json?.error?.exceptiontype ?? json?.error?.exceptionType ?? '');
              const backendMessage = String(json?.error?.message?.value ?? json?.error?.message ?? '');
              const backend = String(json?.error?.code ?? '') + ' ' + exceptionType + ' ' + backendMessage;
              let status = res.statusCode === 412 ? 409 : [401, 403, 404, 409].includes(res.statusCode) ? res.statusCode : 502;
              // Request parsing can wrap an M0 Open denial as RequestError400
              // with an explicit SenseNetSecurityException exceptiontype.
              if ([400, 500].includes(res.statusCode) && (/^(?:SenseNetSecurityException|AccessDeniedException)$/.test(exceptionType) || /AccessDenied|PermissionDenied|permission.*denied/i.test(backend))) status = 403;
              if (res.statusCode === 400 && /NodeIsOutOfDate|ContentNameAlreadyExists|NodeAlreadyExists|NameAlreadyExists|already exists/i.test(backend)) status = 409;
              const code = status === 401 ? 'backend_credential_rejected' : status === 403 ? 'backend_denied' : status === 404 ? 'target_unavailable' : status === 409 ? 'revision_conflict' : 'backend_failure';
              reject(new DomainError(code, 'The repository rejected the request.', status,
                repositoryRejection(res.statusCode, method.toUpperCase(), exceptionType))); return;
            }
            resolve({ value: json?.d ?? json, bytes, contentType: res.headers['content-type'], headers: res.headers, status: res.statusCode });
          });
        });
        req.setTimeout(30000, () => req.destroy(new DomainError('repository_timeout', 'Repository request timed out.', 502)));
        req.on('error', error => reject(error instanceof DomainError ? error : new DomainError('repository_transport', 'Repository transport failed.', 502)));
        if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase())) { this.mutationDispatched = true; onDispatch?.(); }
        req.end(body);
      });
    };
    // Mutations retain their existing immediate beforeWrite/dispatch boundary.
    // Queuing a write after its guard could make that authorization stale, and
    // reserving its slot before the guard could deadlock the guard's identity GET.
    return ['GET', 'HEAD'].includes(method.toUpperCase()) ? this.limitRequest(dispatch) : dispatch();
  }

  async schemaFor(type) {
    if (!TYPES.includes(type)) fail('invalid_type', 'Unsupported application content type.', 400);
    if (!this.schemas.has(type)) this.schemas.set(type, this.loadSchema(type).catch(error => { this.schemas.delete(type); throw error; }));
    return this.schemas.get(type);
  }
  async schema(type) { return this.schemaFor(type); }
  async loadSchema(type) {
    const fields = new Map(); let current = type, root; const seen = new Set();
    while (current) {
      if (seen.has(current) || seen.size > 20) fail('backend_schema_contract', 'Repository schema inheritance is invalid.', 503);
      seen.add(current);
      const result = await this.api('/Root', 'GetSchema', { query: { contentTypeName: current } });
      const rows = Array.isArray(result) ? result : result?.results;
      const schema = rows?.find(row => row.ContentTypeName === current);
      if (!schema || !Array.isArray(schema.FieldSettings)) fail('backend_schema_unavailable', 'The required repository schema is unavailable.', 503);
      root ??= schema;
      for (const setting of schema.FieldSettings) if (typeof setting.Name === 'string' && !fields.has(setting.Name)) fields.set(setting.Name, setting);
      current = schema.ParentTypeName;
    }
    const required = [...HEADERS, ...STAMPS, ...(FIELDS[type] ?? []).filter(name=>!OPTIONAL_FIELDS.has(name)), ...(COVER_TYPES.has(type) ? ['CoverImageBin'] : [])];
    if (required.some(name => !fields.has(name))) fail('backend_schema_mismatch', 'The repository schema does not support the complete application contract.', 503);
    return { ...root, FieldSettings: [...fields.values()] };
  }

  scope(content, { parent = false, expectedType } = {}) {
    if (parent && content?.Path === this.paths.root && ['Workspace', 'Folder'].includes(content.Type)) return content;
    assertMembership(content, this.paths, { parent, type: expectedType });
    if (parent && !['Workspace', 'Folder', 'Timeline'].includes(content.Type)) fail('invalid_parent', 'The parent is not an application container.', 403);
    if (!parent && !TYPES.includes(content.Type)) fail('invalid_type', 'The target is not an application content type.', 403);
    if (expectedType && content.Type !== expectedType && !(expectedType === 'MediaItem' && content.Type === 'BookMediaItem')) fail('invalid_type', 'Target has a different content type.');
    return content;
  }
  async read(target, options = {}) {
    // GetSchema is separately permission-filtered: a caller may Open a public
    // item while receiving an empty schema list. Read the exact authorized item
    // without selecting optional fields older schemas may not contain. Stock
    // expansion ignores references absent from a type, allowing one exact GET
    // instead of a separate type/header round trip. Project only our allowlist;
    // writes still require the real schema with the same caller credential.
    const data = await this.api(target, null, { query: { '$expand': 'AllowedChildTypes,MediaItem', metadata: 'no' } });
    return this.snapshot(target, data, options);
  }
  async readRenameTarget(id) {
    assertId(id);
    const data = await this.api(id, null, { query: { '$expand': 'AllowedChildTypes,MediaItem', metadata: 'no' } });
    if (!TYPES.includes(data?.Type) && data?.Type !== 'Folder') fail('invalid_type', 'This content type cannot be renamed.', 403);
    if (data.IsSystemContent === true || typeof data.Path !== 'string' || /\/(?:\(structure\)|\(images\)|_images|ApiKeyStore)(?:\/|$)/i.test(data.Path)) fail('project_boundary', 'System storage cannot be renamed.', 403);
    if (data.Type === 'Folder' && !data.Path.startsWith(this.paths.media + '/')) fail('project_boundary', 'Only nested media library folders can be renamed.', 403);
    this.scope(data, data.Type === 'Folder' ? { parent: true, expectedType: 'Folder' } : {});
    if (data.Id !== id) fail('revision_conflict', 'Rename snapshot returned a different node.');
    if (!nodeGuid(data.NodeGuidText)) {
      // Some schemas hide the GUID from default serialization. Select only
      // universal fields, avoiding unsupported optional domain fields, and
      // require the same exact node/version as the original caller snapshot.
      const fields = [...HEADERS, ...STAMPS];
      const identity = await this.api(id, null, { query: { '$select': [...fields, 'NodeGuidText'].join(','), metadata: 'no' } });
      if (fields.some(field => snapshotRevision(identity?.[field] ?? null) !== snapshotRevision(data[field] ?? null))) fail('revision_conflict', 'Rename identity changed during the GUID read.');
      data.NodeGuidText = identity.NodeGuidText;
    }
    if (!nodeGuid(data.NodeGuidText)) fail('backend_revision_unavailable', 'Rename requires the native non-zero node GUID.', 503);
    return this.snapshot(id, data, { rename: true, ...(data.Type === 'Folder' ? { parent: true, expectedType: 'Folder' } : {}) });
  }
  async renameCoverIdentity(data) {
    if (!COVER_TYPES.has(data.Type) && !Object.hasOwn(data, 'CoverImageBin')) return { state: 'not-applicable' };
    // Native descriptors may represent an empty field as an untyped media
    // resource. Bind the read to the exact node/property, never media_src.
    let response;
    try { response = await this.request(this.binaryUrl(data.Id), { maxBytes: RENAME_COVER_LIMIT }); }
    catch (error) {
      if (error.status === 404 && !data.CoverImageBin?.__mediaresource?.content_type) return { state: 'absent' };
      throw error;
    }
    // Stock BinaryHandler can acknowledge an empty, untyped field with 200,
    // zero bytes and no Content-Type. Only that exact contract proves absence.
    const declaredType = data.CoverImageBin?.__mediaresource?.content_type;
    if (Buffer.isBuffer(response.bytes) && response.bytes.length === 0 && response.contentType === undefined && (declaredType === undefined || declaredType === null || declaredType === '')) return { state: 'absent' };
    const contentType = response.contentType?.split(';', 1)[0].trim().toLowerCase();
    if (!Buffer.isBuffer(response.bytes) || response.bytes.length > RENAME_COVER_LIMIT || !binaryMime(contentType)) fail('backend_contract', 'Native cover identity is unavailable.', 502);
    return { state: 'present', sha256: createHash('sha256').update(response.bytes).digest('hex'), byteLength: response.bytes.length, contentType };
  }
  async renameParent(target) {
    await this.assertWritableTarget(target);
    const parent = await this.read(assertId(target.ParentId), { parent: true });
    const valid = target.Type === 'Timeline' ? parent.Path === this.paths.timelines
      : target.Type === 'TimelineEntry' ? parent.Type === 'Timeline' && parent.Path.startsWith(this.paths.timelines + '/')
      : parent.Type === 'Folder' && (parent.Path === this.paths.media || parent.Path.startsWith(this.paths.media + '/'));
    if (!valid || target.Path !== parent.Path + '/' + target.Name) fail('invalid_parent', 'Rename requires the current application parent and path.', 403);
    return parent;
  }
  async writableName(type, name) {
    writeName(name);
    if (type !== 'Folder') return this.writableFields(type, { Name: name });
    // Folder is deliberately not added to schemaFor/validateFields or generic
    // CRUD. Resolve its inherited Name setting for this one bounded command.
    const key = 'rename:Folder';
    if (!this.schemas.has(key)) this.schemas.set(key, this.loadSchema('Folder').catch(error => { this.schemas.delete(key); throw error; }));
    const schema = await this.schemas.get(key);
    if (schema.FieldSettings.find(field => field.Name === 'Name')?.ReadOnly !== false) fail('backend_schema_mismatch', 'Repository Name is not writable.', 503);
    return { Name: name };
  }
  async renameDescendants(target) {
    // The configured read-only inventory plans locks, never caller authority.
    // Only IDs, parent links and types enter private intents, not public diffs.
    const rows = await this.inventoryRows('+InTree:' + JSON.stringify(target.Path) + ' -Id:' + target.Id);
    const byId = new Map(rows.map(row => [row.Id, row]));
    if (byId.has(target.Id)) fail('inventory_unavailable', 'Rename inventory includes its root.', 503);
    const connected = new Set([target.Id]);
    for (const row of rows) {
      const chain = new Set(); let current = row;
      while (!connected.has(current.Id)) {
        if (chain.has(current.Id)) fail('inventory_unavailable', 'Rename inventory has a parent cycle.', 503);
        chain.add(current.Id);
        if (connected.has(current.ParentId)) break;
        current = byId.get(current.ParentId);
        if (!current) fail('inventory_unavailable', 'Rename inventory is not a complete rooted subtree.', 503);
      }
      for (const id of chain) connected.add(id);
    }
    return rows.sort((a, b) => a.Id - b.Id);
  }
  async preflightRename(payload) {
    const target = await this.readRenameTarget(assertId(payload.targetId));
    if (target.Type !== payload.type) fail('invalid_type', 'Rename target has a different exact content type.');
    this.revisionMatches(target, payload.expectedRevision);
    const parent = await this.renameParent(target);
    if (target.ParentId !== payload.parentId || target.Path !== payload.path) fail('revision_conflict', 'Rename parent or path changed since preview.');
    this.revisionMatches(parent, payload.parentRevision);
    await this.writableName(target.Type, payload.name);
    await this.assertNameAvailable(parent.Path + '/' + payload.name, target.Id);
    const descendants = await this.renameDescendants(target);
    if (snapshotRevision(descendants) !== snapshotRevision(payload.descendants)) fail('membership_conflict', 'Rename subtree membership changed since preview.');
    return { target, parent, descendants };
  }
  renamePostcondition(payload, before, current, parent) {
    const snapshot = before.snapshot, originalParent = before.parent;
    const fields = [...(FIELDS[snapshot.Type] ?? ['DisplayName', 'Description', 'AllowedChildTypes']), 'Id', 'Type', 'ParentId', 'CreationDate', 'CreatedById', 'ImageStorageEnabled', 'image', 'renameCoverImage'].filter(name => name !== 'Name');
    return nodeGuid(snapshot.NodeGuidText) && nodeGuid(current.NodeGuidText) && current.NodeGuidText.toLowerCase() === snapshot.NodeGuidText.toLowerCase()
      && renameCoverProof(snapshot.renameCoverImage, snapshot.Type) && renameCoverProof(current.renameCoverImage, current.Type)
      && current.revision !== snapshot.revision && current.Name === payload.name
      && current.Type === payload.type && current.ParentId === payload.parentId
      && current.Path === originalParent.Path + '/' + payload.name
      && parent.Id === originalParent.Id && parent.Type === originalParent.Type && parent.Path === originalParent.Path
      && fields.every(name => snapshotRevision(current[name] ?? null) === snapshotRevision(snapshot[name] ?? null));
  }
  async readMany(ids, options = {}) {
    if (!Array.isArray(ids) || ids.length > 100) fail('invalid_input', 'Snapshot batch accepts at most 100 content IDs.', 400);
    ids = ids.map(assertId);
    const unique = [...new Set(ids)], loaded = new Map();
    if (unique.length > 1) {
      const query = { query: '+InTree:' + JSON.stringify(this.paths.root) + ' +(' + unique.map(id => 'Id:' + id).join(' ') + ') .AUTOFILTERS:OFF .LIFESPAN:OFF', '$expand': 'AllowedChildTypes,MediaItem', metadata: 'no', '$top': unique.length };
      // Stock OData loads each query hit using Content.Load(id), with the same
      // caller and accessible version as an exact GET. The index only finds
      // candidates: omissions, denied parent queries and unsupported/bounded
      // query responses fall back to exact reads, never to an absence claim.
      const urlLength = this.config.repositoryUrl.length + '/OData.svc'.length + this.paths.root.split('/').map(encodeURIComponent).join('/').length + 1 + new URLSearchParams(query).toString().length;
      if (urlLength <= 16000) {
        try {
          const page = await this.collection(this.paths.root, query);
          if (!Array.isArray(page?.results) || page.results.some(row => !Number.isSafeInteger(row?.Id) || !unique.includes(row.Id)) || new Set(page.results.map(row => row.Id)).size !== page.results.length) fail('backend_contract', 'Invalid repository snapshot collection.', 502);
          for (const row of page.results) loaded.set(row.Id, row);
        } catch (error) {
          if (this.config.signal?.aborted || error?.code === 'function_deadline') throw error;
          loaded.clear();
        }
      }
    }
    const values = new Array(ids.length); let next = 0, failed;
    const worker = async () => {
      while (!failed && next < ids.length) {
        const index = next++, id = ids[index];
        try {
          values[index] = loaded.has(id) ? await this.snapshot(id, structuredClone(loaded.get(id)), options) : await this.read(id, options);
        } catch (error) { if (!failed || index < failed.index) failed = { index, error }; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SNAPSHOT_READ_CONCURRENCY, ids.length) }, worker));
    if (failed) throw failed.error;
    return values;
  }
  async snapshot(target, data, options = {}) {
    if (!Number.isSafeInteger(data?.Id) || data.Id < 1) fail('invalid_target', 'The repository did not return a readable target.', 403);
    this.scope(data, options);
    if (typeof target === 'number' && data.Id !== target) fail('revision_conflict', 'The repository returned a different target during the snapshot.');
    const domain = TYPES.includes(data.Type);
    const select = [...HEADERS, ...STAMPS, ...(domain ? FIELDS[data.Type].filter(name => !OPTIONAL_FIELDS.has(name) || Object.hasOwn(data, name)) : options.rename ? ['DisplayName', 'Description'] : []), ...(COVER_TYPES.has(data.Type) ? ['CoverImageBin'] : []), ...(options.rename ? ['NodeGuidText'] : [])];
    const snapshot = Object.fromEntries([...new Set(select)].map(field => [field, data[field] ?? null]));
    if (options.rename && data.Type === 'Folder') snapshot.AllowedChildTypes = (Array.isArray(data.AllowedChildTypes) ? data.AllowedChildTypes : data.AllowedChildTypes?.results || []).map(type => typeof type === 'string' ? type : type.Name).sort();
    if (data.Type === 'TimelineEntry') snapshot.MediaItem = referenceId(data.MediaItem);
    if (!data.ModificationDate || typeof data.Version !== 'string') fail('backend_revision_unavailable', 'Repository snapshot version metadata is unavailable.', 503);
    // Stock media_src is a download address, not a reliable image-change stamp.
    const binaryToken = data.CoverImageBin?.__mediaresource ?? null;
    if (COVER_TYPES.has(data.Type)) snapshot.CoverImageBin = binaryToken ? { __mediaresource: { ...binaryToken }, ContentType: binaryToken.content_type ?? null, ETag: binaryToken.media_etag ?? null, SnapshotToken: binaryToken.media_src ?? null } : null;
    if (COVER_TYPES.has(data.Type)) {
      const names = (Array.isArray(data.AllowedChildTypes) ? data.AllowedChildTypes : data.AllowedChildTypes?.results || []).map(type => typeof type === 'string' ? type : type.Name);
      // Retain the old positive marker in existing owner revision snapshots,
      // but never use ordinary allowed types as evidence that storage is absent:
      // stock SystemFolder may exist under any owner, including restricted ones.
      snapshot.ImageStorageEnabled = names.includes('Folder') && names.includes('File');
    }
    const revisionBase = structuredClone(snapshot);
    const enrichments = [];
    if (binaryToken?.content_type) {
      enrichments.push((async () => {
        const response = await this.request(this.binaryUrl(snapshot.Id), { method: 'HEAD', maxBytes: 0 });
        const size = response.headers['content-length'] === undefined ? null : Number(response.headers['content-length']);
        // This stock BinaryHandler omits Content-Length on HEAD. Unknown size is
        // not an empty binary; the caller can use ContentType and a bounded GET.
        snapshot.CoverImageBin.Size = Number.isSafeInteger(size) && size >= 0 ? size : null;
      })());
    } else if (snapshot.CoverImageBin) snapshot.CoverImageBin.Size = 0;
    if (COVER_TYPES.has(data.Type)) {
      enrichments.push((async () => {
        const selection = await this.images.selection(snapshot);
        snapshot.ImageStorageEnabled ||= !!selection.root || selection.blocked === true;
        revisionBase.ImageStorageEnabled = snapshot.ImageStorageEnabled;
        revisionBase.ImageSelectionStamp = selection.stamp;
        if (options.image !== false) snapshot.image = selection.blocked ? { state: 'blocked' } : await this.images.presentation(snapshot);
      })());
    }
    // Both branches retain the caller's ACL. Drain every dispatched read before
    // reporting a failure, preserving the original HEAD-first error precedence.
    for (const result of await Promise.allSettled(enrichments)) if (result.status === 'rejected') throw result.reason;
    if (options.rename) {
      snapshot.renameCoverImage = await this.renameCoverIdentity(data);
      revisionBase.renameCoverImage = snapshot.renameCoverImage;
    }
    snapshot.revision = snapshotRevision(revisionBase);
    return snapshot;
  }
  binaryUrl(id) { return this.config.repositoryUrl + '/binaryhandler.ashx?' + new URLSearchParams({ nodeid: assertId(id), propertyname: 'CoverImageBin' }); }
  async imageSourceSnapshot(id) {
    const data = await this.api(assertId(id), null, { query: { '$select': 'Id,Type,Path,ModificationDate,Version,CoverImageUrl,CoverImageBin', metadata: 'no' } });
    this.scope(data);
    if (!COVER_TYPES.has(data.Type)) fail('invalid_cover_target', 'This content does not support covers.', 400);
    if (data.Id !== id || typeof data.ModificationDate !== 'string' || !data.ModificationDate || typeof data.Version !== 'string' || !data.Version) fail('backend_revision_unavailable', 'Source image version metadata is unavailable.', 503);
    const binary = data.CoverImageBin?.__mediaresource;
    return { Id: data.Id, Type: data.Type, Path: data.Path, ModificationDate: data.ModificationDate, Version: data.Version, CoverImageUrl: data.CoverImageUrl ?? null, CoverImageBin: binary ? { ContentType: binary.content_type ?? null, ETag: binary.media_etag ?? null, SnapshotToken: binary.media_src ?? null } : null };
  }
  async anonymousRead(id, { binary = false } = {}) {
    const visitor = new StockRepository(this.config, null, { limitRequest: this.limitRequest });
    const row = await visitor.api(assertId(id), null, { query: { '$select': 'Id,Description', metadata: 'no' } });
    if (row?.Id !== id) fail('permission_denied', 'Anonymous native Open is unavailable.', 403);
    if (binary) await visitor.request(visitor.binaryUrl(id), { method: 'HEAD', maxBytes: 0 });
    return row;
  }
  async coverBytes(id, options = {}) {
    const target = await this.imageSourceSnapshot(assertId(id));
    this.scope(target, options);
    const response = await this.request(this.binaryUrl(target.Id), { maxBytes: 10 * 1024 * 1024 });
    const mimeType = storedCoverMime(response.bytes, response.contentType);
    return coverBytes({ bytesBase64: response.bytes.toString('base64'), mimeType });
  }

  async list(type, { parentId, skip = 0, top = 50, search = '', includeHidden = false } = {}) {
    if (!TYPES.includes(type) || !Number.isInteger(skip) || skip < 0 || !Number.isInteger(top) || top < 1 || top > 100 || typeof search !== 'string' || search.length > 200) fail('invalid_query', 'Invalid list/search/page parameters.', 400);
    let parent = type === 'Timeline' ? this.paths.timelines : ['MediaItem', 'BookMediaItem'].includes(type) ? this.paths.media : this.paths.root;
    if (parentId) {
      const content = await this.read(assertId(parentId));
      if (type !== 'TimelineEntry' || content.Type !== 'Timeline') fail('invalid_target', 'Occurrences require a timeline parent.', 400);
      parent = content.Path;
    }
    let query = '+TypeIs:' + type + (includeHidden ? '' : ' +Hidden:0');
    if (search) query += ' +DisplayName:' + JSON.stringify('*' + search.replace(/[\\*?]/g, '') + '*');
    const page = await this.collection(parent, { query: query + (includeHidden ? ' .AUTOFILTERS:OFF .LIFESPAN:OFF' : ''), '$select': 'Id', '$orderby': 'Id', '$skip': skip, '$top': top, metadata: 'no' });
    const ids = page.results.map(row => assertId(row.Id)), items = new Array(ids.length);
    let next = 0, failed;
    const worker = async () => {
      while (!failed && next < ids.length) {
        const index = next++;
        try { items[index] = await this.read(ids[index]); }
        catch (error) { if (![403, 404].includes(error.status) && (!failed || index < failed.index)) failed = { index, error }; }
      }
    };
    // Collection membership is not Open proof. Bound complete exact caller reads,
    // retain list order, skip newly unreadable rows, and drain genuine failures.
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    if (failed) throw failed.error;
    return { items: items.filter(item => item !== undefined), page: { skip, top, nextSkip: page.results.length === top ? skip + top : null } };
  }
  async collection(path, query) {
    const url = this.config.repositoryUrl + '/OData.svc' + path.split('/').map(encodeURIComponent).join('/') + '?' + new URLSearchParams(query);
    const page = (await this.request(url)).value;
    if (!Array.isArray(page?.results)) fail('backend_contract', 'Invalid repository collection response.', 502);
    return page;
  }

  inventory() {
    if (!this.inventoryCredential) fail('inventory_unavailable', 'Complete project inventory is not configured.', 503);
    return new StockRepository(this.config, this.inventoryCredential, { limitRequest: this.limitRequest });
  }
  async verifyInventory() {
    if (!this.inventoryVerification) this.inventoryVerification = this.checkInventory().catch(error => { this.inventoryVerification = null; throw error; });
    return this.inventoryVerification;
  }
  async checkInventory() {
    const inventory = this.inventory(), identity = await inventory.identity();
    if (identity.visitor || identity.Id === 6 || typeof identity.Path !== 'string' || !identity.Path.startsWith('/Root/IMS/')) fail('inventory_unavailable', 'Project inventory requires its configured read-only service identity.', 503);
    if (this.config.inventoryIdentity !== undefined && this.config.inventoryIdentity !== identity.Id) fail('inventory_unavailable', 'The inventory identity does not match its configured binding.', 503);
    const roots = await Promise.all([this.paths.root, this.paths.timelines, this.paths.media].map(async target => {
      // GetPermissions(identity) returns this identity's inherited ACE, not an
      // aggregation of its groups. Requiring its own propagating deny proves
      // no group allow can enable writes. Missing actions/entries prove nothing.
      const readQuery = new URLSearchParams([['permissions', 'See'], ['permissions', 'Open'], ['permissions', 'OpenMinor'], ['$select', 'Id'], ['$filter', 'Id eq ' + identity.Id], ['$top', '1'], ['metadata', 'no']]);
      const [readable, result, readGrants] = await Promise.all([
        inventory.api(target, null, { query: { '$select': 'Id,Path', version: 'lastminor', metadata: 'no' } }),
        inventory.api(target, 'GetPermissions', { query: { identity: identity.Path } }),
        // GetAllowedUsers calls the effective evaluator for all requested bits.
        // A summarized own ACE or lastminor GET alone cannot prove See+Open.
        inventory.api(target, 'GetAllowedUsers', { query: readQuery }),
      ]);
      if (readable?.Path !== target || !Number.isSafeInteger(readable.Id) || readable.Id < 1) fail('inventory_unavailable', 'The inventory project binding is unavailable.', 503);
      const allowedUsers = Array.isArray(readGrants) ? readGrants : readGrants?.results;
      if (!Array.isArray(allowedUsers) || !allowedUsers.some(user => user?.Id === identity.Id)) fail('inventory_unavailable', 'The inventory identity lacks effective project read coverage.', 503);
      const entries = Array.isArray(result) ? result : result?.results;
      if (!Array.isArray(entries) || entries.length !== 1 || entries[0]?.identity?.id !== identity.Id || entries[0]?.identity?.path !== identity.Path || entries[0]?.propagates !== true) fail('inventory_unavailable', 'The inventory identity has no verifiable inherited permission entry.', 503);
      const permissions = entries[0].permissions;
      for (const permission of ['Save', 'AddNew', 'Delete', 'SetPermissions']) if (permissions?.[permission]?.value !== 'deny') fail('inventory_overprivileged', 'The inventory identity requires explicit inherited application write denials.', 503);
      return readable;
    }));
    const root = roots[0];
    return { identityId: identity.Id, projectId: root.Id, projectRoot: this.paths.root, repositoryUrl: this.config.repositoryUrl, completeness: 'configured-read-all-project' };
  }
  async inventoryRows(expression) {
    await this.verifyInventory();
    const inventory = this.inventory(), rows = [], ids = new Set();
    for (let skip = 0; ; skip += 100) {
      const page = await inventory.collection(this.paths.root, { query: '+InTree:' + JSON.stringify(this.paths.root) + ' ' + expression + ' .AUTOFILTERS:OFF .LIFESPAN:OFF', '$select': 'Id,ParentId,Type', '$orderby': 'Id', '$skip': skip, '$top': 100, metadata: 'no' });
      for (const row of page.results) {
        if (!Number.isSafeInteger(row.Id) || !Number.isSafeInteger(row.ParentId) || typeof row.Type !== 'string' || ids.has(row.Id)) fail('inventory_unavailable', 'Complete project inventory is unavailable.', 503);
        ids.add(row.Id); rows.push({ Id: row.Id, ParentId: row.ParentId, Type: row.Type });
      }
      if (rows.length > 10000) fail('target_limit', 'Operation exceeds the project inventory limit.', 413);
      if (page.results.length < 100) return rows;
    }
  }
  async children(id, purpose = 'order') {
    const timeline = await this.read(assertId(id), { expectedType: 'Timeline' });
    if (!['order', 'delete'].includes(purpose)) fail('invalid_operation', 'Invalid complete child purpose.', 400);
    const rows = await this.inventoryRows('+InTree:' + JSON.stringify(timeline.Path) + ' -Id:' + timeline.Id);
    try {
      await this.images.managedTree(timeline, rows.filter(row => row.Type !== 'TimelineEntry' || row.ParentId !== timeline.Id), { deleting: purpose === 'delete' });
      const entries = rows.filter(row => row.Type === 'TimelineEntry' && row.ParentId === timeline.Id);
      await this.assert(entries.map(row => ({ target: row.Id, action: purpose === 'order' ? 'update' : 'delete' })));
      const children = [];
      for (const row of entries) {
        const child = await this.read(row.Id, { expectedType: 'TimelineEntry' });
        if (child.ParentId !== timeline.Id) fail('permission_denied', 'Complete child access is denied.', 403);
        children.push(child);
      }
      return children;
    } catch (error) {
      if ([403, 404].includes(error.status)) fail('permission_denied', 'Complete child access is denied or unavailable.', 403);
      throw error;
    }
  }
  async references(id) {
    const media = await this.read(assertId(id), { expectedType: 'MediaItem' });
    const rows = await this.inventoryRows('+TypeIs:TimelineEntry +MediaItem:' + media.Id), readableReferences = [];
    for (const row of rows) {
      try {
        const entry = await this.read(row.Id, { expectedType: 'TimelineEntry' });
        if (entry.MediaItem !== media.Id) fail('inventory_unavailable', 'Reference inventory changed during the snapshot.', 503);
        readableReferences.push({ id: row.Id, parentId: row.ParentId });
      } catch (error) { if (![403, 404].includes(error.status)) throw error; }
    }
    return { hasReferences: rows.length > 0, readableReferences, completeness: 'configured-read-all-project' };
  }
  async managedChildren(owner) {
    const rows = await this.inventoryRows('+InTree:' + JSON.stringify(owner.Path) + ' -Id:' + owner.Id);
    const extra = rows.filter(row => !(owner.Type === 'Timeline' && row.Type === 'TimelineEntry' && row.ParentId === owner.Id));
    return this.images.managedTree(owner, extra, { deleting: true });
  }
  async assertLeaf(id) {
    const target = await this.read(assertId(id));
    if (!['TimelineEntry', 'MediaItem', 'BookMediaItem'].includes(target.Type)) fail('invalid_type', 'Leaf deletion applies only to media and occurrences.', 400);
    const rows = await this.inventoryRows('+InTree:' + JSON.stringify(target.Path) + ' -Id:' + target.Id);
    if (target.Type === 'TimelineEntry' && rows.length) fail('unexpected_children', 'The occurrence has unsupported children; deletion is unavailable.');
    if (target.Type !== 'TimelineEntry') await this.images.managedTree(target, rows, { deleting: true });
  }
  async assertWritableTarget(target) {
    if(target.Type==='TimelineEntry') {
      const parent=await this.read(target.ParentId,{parent:true,expectedType:'Timeline'});
      if(parent.Type!=='Timeline'||!parent.Path.startsWith(this.paths.timelines+'/'))fail('invalid_parent','Occurrence writes require a current timeline parent.',403);
    }
  }

  async writableFields(type, fields, create = false) {
    const data = validateFields(type, fields, { create }), schema = await this.schemaFor(type);
    for (const name of Object.keys(data)) {
      const field=schema.FieldSettings.find(field=>field.Name===name);
      if(field?.ReadOnly!==false)fail('backend_schema_mismatch','A requested field is not supported or writable in the repository schema.',503);
      if(field.Type==='ChoiceFieldSetting') {
        const values=Array.isArray(data[name])?data[name]:[data[name]];
        if(field.AllowMultiple===false&&values.length>1||field.AllowExtraValue===false&&values.some(value=>value!==''&&!field.Options?.some(option=>option.Value===value&&option.Enabled!==false)))fail('backend_choice_mismatch','A requested choice is not supported by this repository schema.',400);
      }
    }
    if (data.MediaItem) await this.read(assertId(data.MediaItem), { expectedType: 'MediaItem' });
    return data;
  }
  revisionMatches(content, expected) { if (content.revision !== expected) fail('revision_conflict', 'The target changed since preview.'); }
  async mutation(payload) { return this.write(payload); }
  async write(payload, transient) {
    this.mutationDispatched = false;
    if (isImageMutation(payload)) return this.images.write(payload, transient);
    if (payload?.action === 'rename') return this.writeRename(payload);
    if (!payload || !['create', 'update', 'delete', 'cover', 'order', 'cover-presentation'].includes(payload.action) || !TYPES.includes(payload.type)) fail('invalid_operation', 'Invalid application mutation.', 400);
    if (payload.action === 'order') return this.writeOrder(payload);
    if (payload.action === 'create') return this.writeCreate(payload);
    const target = await this.read(assertId(payload.targetId), { expectedType: payload.type });
    await this.assertWritableTarget(target);
    if (target.Type !== payload.type) fail('invalid_type', 'Target has a different exact content type.');
    this.revisionMatches(target, payload.expectedRevision);
    await this.assert([{ target: target.Id, action: payload.action === 'cover-presentation' ? 'cover' : payload.action }]);
    if (payload.action === 'cover-presentation') {
      const guard = await this.images.preflight(target, payload.setId);
      if (snapshotRevision(guard) !== snapshotRevision(payload.presentation)) fail('image_draft_changed', 'The approved image set changed since preview.');
      return this.executeSingle(async () => {
        await this.images.activate(target, payload.setId);
        const after = await this.read(target.Id), current = after.image;
        if ((current?.setId ?? null) !== payload.setId || payload.setId !== null && current?.state !== 'active') fail('image_activation_conflict', 'The image presentation did not match its approved activation.');
        return { id: after.Id, revision: after.revision, setId: payload.setId, image: current };
      }, target.Id);
    }
    if (payload.action === 'delete') {
      const managed = await this.managedChildren(target);
      if (snapshotRevision(managed) !== snapshotRevision(payload.managed || [])) fail('membership_conflict', 'Managed image descendants changed since deletion preview.');
      if (target.Type === 'Timeline') {
        const children = await this.children(target.Id, 'delete'), entries = payload.entries ?? [];
        if (!sameIds(children.map(row => row.Id), entries.map(row => row.id))) fail('membership_conflict', 'Timeline membership changed since preview.');
        for (const child of children) this.revisionMatches(child, entries.find(row => row.id === child.Id)?.expectedRevision);
      } else {
        await this.assertLeaf(target.Id);
        if (['MediaItem', 'BookMediaItem'].includes(target.Type) && (await this.references(target.Id)).hasReferences) fail('shared_reference_conflict', 'Media is still referenced.');
      }
      return this.executeSingle(async () => {
        await this.api(target.Id, null, { method: 'DELETE', query: { permanent: 'true' } });
        return { id: target.Id, revision: target.revision, deleted: true };
      }, target.Id);
    }
    const hasFields = payload.fields && Object.keys(payload.fields).length > 0;
    const fields = hasFields ? await this.writableFields(target.Type, payload.fields) : null;
    if (fields?.Name && fields.Name !== target.Name) await this.assertNameAvailable(target.Path.slice(0, target.Path.lastIndexOf('/')) + '/' + fields.Name, target.Id);
    if (payload.action === 'update' && !fields && !payload.bytesBase64) fail('empty_change', 'At least one change is required.', 400);
    const cover = payload.bytesBase64 !== undefined ? coverBytes(payload) : null;
    if (payload.action === 'cover' && !cover) fail('invalid_cover', 'A binary cover is required.', 400);
    if (cover && !COVER_TYPES.has(target.Type)) fail('invalid_cover_target', 'This content does not support covers.', 400);
    const completed = []; let awaitingReadback = false;
    try {
      if (fields) {
        await this.api(target.Id, null, { method: 'PATCH', body: fields }); awaitingReadback = true;
        const after = await this.read(target.Id);
        completed.push({ id: after.Id, revision: after.revision, fieldsApplied: true, coverApplied: false }); awaitingReadback = false;
        if (fields.Name && after.Name !== fields.Name) return { ok: false, code: 'name_conflict', message: 'Repository update did not preserve the requested Name.', completed: [{ ...completed[0], fieldsApplied: false }], failedId: target.Id, atomic: false };
      }
      if (cover) {
        await this.assert([{ target: target.Id, action: 'cover' }]);
        await this.uploadCover(target, payload, cover); awaitingReadback = true;
      }
      const after = await this.read(target.Id), result = { id: after.Id, revision: after.revision, fieldsApplied: Boolean(fields), coverApplied: Boolean(cover) };
      return { ok: true, result, completed: [result], atomic: !(fields && cover) };
    } catch (error) { return this.partial(error, completed, target.Id, awaitingReadback); }
  }
  async writeRename(payload) {
    const { target, parent } = await this.preflightRename(payload);
    await this.assert([{ target: target.Id, action: 'update' }]);
    let acknowledged = false;
    try {
      await this.api(target.Id, null, { method: 'PATCH', body: { Name: payload.name } }); acknowledged = true;
      const after = await this.readRenameTarget(target.Id);
      const currentParent = await this.read(parent.Id, { parent: true });
      if (!this.renamePostcondition(payload, { snapshot: target, parent }, after, currentParent)) fail('rename_conflict', 'Repository rename did not preserve the approved name, location and content.');
      if (snapshotRevision(await this.renameDescendants(after)) !== snapshotRevision(payload.descendants)) fail('rename_conflict', 'Repository rename did not preserve the approved subtree membership.');
      const result = { id: after.Id, revision: after.revision, name: after.Name, path: after.Path, renamed: true };
      return { ok: true, result, completed: [result], atomic: true };
    } catch (error) { return this.partial(error, [], target.Id, acknowledged); }
  }
  async writeCreate(payload) {
    const parent = await this.read(assertId(payload.parentId), { parent: true });
    this.revisionMatches(parent, payload.expectedRevision);
    const valid = payload.type === 'Timeline' ? parent.Path === this.paths.timelines : payload.type === 'TimelineEntry' ? parent.Type === 'Timeline' && parent.Path.startsWith(this.paths.timelines + '/') : ['MediaItem', 'BookMediaItem'].includes(payload.type) && (parent.Path === this.paths.media || parent.Type === 'Folder' && parent.Path.startsWith(this.paths.media + '/'));
    if (!valid) fail('invalid_parent', 'Parent does not match the application content type.', 403);
    const fields = await this.writableFields(payload.type, payload.fields, true);
    await this.assert([{ target: parent.Id, action: 'create', type: payload.type }]);
    const path = parent.Path + '/' + safeName(fields.Name);
    // Read-only inventory detects an unreadable colliding Name as well. No adoption or suffix retry.
    await this.assertNameAvailable(path);
    let created;
    try {
      created = await this.api(parent.Id, null, { method: 'POST', body: { __ContentType: payload.type, ...fields } });
      if (!Number.isSafeInteger(created?.Id)) fail('backend_contract', 'Create response did not include a content identifier.', 502);
      const after = await this.read(created.Id);
      const result = { id: after.Id, revision: after.revision, created: true, replayed: false };
      if (after.Name !== fields.Name || after.ParentId !== parent.Id || after.Type !== payload.type) return { ok: false, code: 'create_name_conflict', message: 'Repository create did not preserve the reserved Name/type/parent.', completed: [result], failedId: created.Id, atomic: false };
      return { ok: true, result, completed: [result] };
    } catch (error) { return this.partial(error, created?.Id ? [{ id: created.Id, created: true }] : [], parent.Id, Boolean(created?.Id)); }
  }
  async writeOrder(payload) {
    const timeline = await this.read(assertId(payload.targetId), { expectedType: 'Timeline' });
    this.revisionMatches(timeline, payload.expectedRevision);
    const children = await this.children(timeline.Id, 'order'), entries = payload.entries;
    if (!Array.isArray(entries) || !entries.length || entries.length > 5000 || !sameIds(children.map(row => row.Id), entries.map(row => row.id))) fail('membership_conflict', 'Order requires every current occurrence exactly once.');
    if (!sameIds(entries.map(row => row.position), entries.map((_, index) => index + 1))) fail('invalid_order', 'Order positions must be exactly 1..count.', 400);
    for (const child of children) this.revisionMatches(child, entries.find(row => row.id === child.Id).expectedRevision);
    const completed = [];
    for (const entry of entries) {
      let awaitingReadback = false;
      try {
        await this.assert([{ target: entry.id, action: 'update' }]);
        await this.api(entry.id, null, { method: 'PATCH', body: { Position: entry.position } }); awaitingReadback = true;
        const after = await this.read(entry.id); completed.push({ id: after.Id, revision: after.revision, position: entry.position });
      } catch (error) { return this.partial(error, completed, entry.id, awaitingReadback); }
    }
    return { ok: true, completed, atomic: false };
  }
  async assertNameAvailable(path, existingId) {
    await this.verifyInventory();
    const inventory = this.inventory();
    try {
      const existing = await inventory.api(path, null, { query: { '$select': 'Id', metadata: 'no' } });
      if (!Number.isSafeInteger(existing?.Id)) fail('inventory_unavailable', 'Name reservation could not be checked.', 503);
      if (existing.Id !== existingId) fail('name_conflict', 'The reserved repository Name already exists.');
    } catch (error) { if (error.status !== 404) throw error; }
  }
  async executeSingle(fn, id) {
    try { const result = await fn(); return { ok: true, result, completed: [result] }; }
    catch (error) { return this.partial(error, [], id, false); }
  }
  partial(error, completed, failedId, acknowledgedWrite) {
    const uncertain = TRANSPORT_ERRORS.has(error.code) || acknowledgedWrite;
    return { ok: false, code: error.code || 'backend_failure', status: error.status || 502, message: error.message || 'Repository mutation failed.', completed, failedId, atomic: false, ...(uncertain ? { uncertain: true } : {}) };
  }
  async uploadCover(target, payload, bytes) {
    const boundary = 'timeline-' + randomBytes(16).toString('hex'), chunks = [], name = payload.fileName || 'cover';
    for (const [key, value] of Object.entries({ ChunkToken: '0*0*False*False', FileName: name, Overwrite: 'true', PropertyName: 'CoverImageBin', FileLength: bytes.length, ContentType: target.Type, ContentId: target.Id })) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`));
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}"\r\nContent-Type: ${payload.mimeType}\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`));
    await this.request(this.endpoint(target.ParentId) + '/Upload', { method: 'POST', body: Buffer.concat(chunks), headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary } });
  }
  async receipt() { fail('application_journal_required', 'Durable receipts belong to the application mutation journal.', 503); }
}

function referenceId(value) {
  if (value == null) return null;
  if (Number.isSafeInteger(value) && value > 0) return value;
  const rows = Array.isArray(value) ? value : Array.isArray(value.results) ? value.results : [value];
  if (!rows.length) return null;
  if (rows.length !== 1 || !Number.isSafeInteger(rows[0]?.Id) || rows[0].Id < 1) fail('backend_reference_contract', 'Invalid occurrence media reference.', 502);
  return rows[0].Id;
}
function coverBytes(payload) {
  if (typeof payload.bytesBase64 !== 'string' || payload.bytesBase64.length > 14 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload.bytesBase64) || !['image/png', 'image/jpeg', 'image/webp'].includes(payload.mimeType)) fail('invalid_cover', 'Expected a bounded PNG, JPEG or WebP cover.', 400);
  const bytes = Buffer.from(payload.bytesBase64, 'base64');
  const matches = storedCoverMime(bytes, payload.mimeType) === payload.mimeType;
  if (!bytes.length || bytes.length > 10 * 1024 * 1024 || !matches || payload.fileName !== undefined && (typeof payload.fileName !== 'string' || !payload.fileName.trim() || payload.fileName.length > 100 || /[\\/"\r\n\x00]/.test(payload.fileName))) fail('invalid_cover', 'Cover signature or file name is invalid.', 400);
  return bytes;
}
