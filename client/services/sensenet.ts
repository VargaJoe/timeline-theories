import { directEditor } from './snEditor';
import { Repository } from '@sensenet/client-core';
import { reader, sessionToken, subscribePermissions } from './displayRepository';
export { reader, loadBackgroundImage, setRepositoryAccessToken, invalidatePermissions, subscribePermissions } from './displayRepository';
import { repositoryUrl, environment } from '../configuration';
import { createOperationGuard, guardRepository, snapshotRequestInit } from './operationGuard.mjs';
import { createDisplayPermissions } from './displayPermissions.mjs';
import { fetchPermissionRows } from './permissionRequest.mjs';
import { TYPES, validateFields } from '../domain/content.mjs';
import { acknowledgeNativeCommands, applyNativeCommands, cachedNativeSnapshot, canUseLegacyRead, configureNativeAuth, invalidateNativeSnapshots, markNativeGatewayUnavailable, nativeCommandFailure, nativeCreationApplyStart, NativeApiError, nativeCoverPayload, nativeReadSidecarAvailable, nativeSnapshot, nativeSnapshots, requireNativeWriteReadiness } from './nativeApi';
import type { NativeCommand, NativeSnapshot } from './nativeApi';
export type { Operation } from './operationGuard.mjs';

const rawRepository = new Repository({ repositoryUrl });
// The editor loads lazily and always uses the same identity as the reader.
rawRepository.configuration.token = sessionToken();
const originalFetch = rawRepository.fetch.bind(rawRepository);
configureNativeAuth(() => rawRepository.configuration.token);
const isConfiguredWriteTarget = () => environment.writable &&
  rawRepository.configuration.repositoryUrl.replace(/\/$/, '') === repositoryUrl;
const jsonResponse = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
function oDataTarget(url: URL): string | number | undefined {
  const path = decodeURIComponent(url.pathname.replace(/^\/odata\.svc\/?/i, '/'));
  const numeric = path.match(/^\/content\((\d+)\)$/i);
  if (numeric) return Number(numeric[1]);
  if (!/^\/root\//i.test(path)) return undefined;
  return path.replace(/\/?\('((?:[^']|'')*)'\)$/, (_whole, name: string) => '/' + name.replace(/''/g, "'"));
}
function domainPath(target: string | number | undefined): boolean {
  const path = typeof target === 'string' ? target.toLowerCase() : '', root = environment.projectRoot.toLowerCase();
  return typeof target === 'number' || typeof target === 'string' && (
    path.startsWith(root + '/timelines/') || path.startsWith(root + '/medialibrary/') || path.startsWith(root + '/timelineentries/'));
}
function oDataSnapshot(snapshot: NativeSnapshot, previous: Record<string, unknown> = {}, expanded = new Map<number, NativeSnapshot>()): Record<string, unknown> {
  const result: Record<string, unknown> = { ...previous, ...snapshot };
  const binary = snapshot.CoverImageBin as { Url?: string; ContentType?: string } | undefined;
  if (binary?.Url) result.CoverImageBin = { __mediaresource: { media_src: binary.Url, content_type: binary.ContentType || '' } };
  if (snapshot.Type === 'TimelineEntry') {
    const ids = Array.isArray(snapshot.MediaItem) ? snapshot.MediaItem : [snapshot.MediaItem];
    const oldReferences = Array.isArray(previous.MediaItem) ? previous.MediaItem : [previous.MediaItem];
    const references = ids.filter(id => typeof id === 'number').map(id => {
      const old = oldReferences.find(value => value && typeof value === 'object' && (value as Record<string, unknown>).Id === id) as Record<string, unknown> | undefined;
      const current = expanded.get(id);
      return current ? oDataSnapshot(current, old) : old || id;
    });
    result.MediaItem = references;
  }
  return result;
}
const pinnedRevision = Symbol('pinnedRevision');
async function checkedRepositoryFetch(input: RequestInfo, init?: RequestInit, awaitReadyState?: boolean): Promise<Response> {
  const expectedRevision = (init as (RequestInit & { [pinnedRevision]?: string }) | undefined)?.[pinnedRevision];
  if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !expectedRevision)) throw new Error('A loaded content revision is required');
  if (typeof input !== 'string') throw new Error('Request objects are not supported by the checked repository');
  const url = new URL(input, repositoryUrl);
  if (url.origin !== repositoryUrl) throw new Error('Cross-repository requests are disabled');
  const requestInit = snapshotRequestInit(init);
  const body = requestInit.body;
  const method = requestInit.method;
  const permissionContext = permissionGuard.context();
  const checkContext = () => { permissionContext(); requestInit.signal?.throwIfAborted(); };
  const before = rawRepository.configuration.token;
  if (awaitReadyState !== false) await rawRepository.awaitReadyState();
  if (before !== rawRepository.configuration.token) throw new Error('Identity changed before dispatch');
  if (!['GET', 'HEAD'].includes(method)) {
    if (!isConfiguredWriteTarget()) throw new Error('Repository writes are disabled by configuration');
    const target = oDataTarget(url);
    const commands: NativeCommand[] = [];
    let readBackId: number | undefined;
    if (body instanceof FormData) throw new Error('Unchecked upload');
    const payload = typeof body === 'string' ? JSON.parse(body) as Record<string, unknown> : {};
    if (/\/DeleteBatch$/i.test(url.pathname) && method === 'POST') {
      if (!Array.isArray(payload.paths) || !payload.paths.length || payload.permanent === true || Object.keys(payload).some(key => !['paths','permanent'].includes(key))) throw new Error('Invalid domain deletion');
      const paths = payload.paths as (string | number)[];
      await assertOperations(paths.map(value => ({ target: value, action: 'delete' as const })));
      for (const path of paths) {
        const snapshot = await nativeSnapshot(path);
        commands.push({ action: 'delete', targetId: snapshot.Id, expectedRevision: snapshot.revision });
      }
    } else if (method === 'PATCH' && target !== undefined) {
      await assertOperations([{ target, action: 'update' }]);
      const snapshot = await nativeSnapshot(target);
      commands.push({ action: 'update', targetId: snapshot.Id, expectedRevision: expectedRevision ?? snapshot.revision, fields: validateFields(snapshot.Type, payload) });
      readBackId = snapshot.Id;
    } else if (method === 'POST' && target !== undefined && typeof payload.__ContentType === 'string' && TYPES.includes(payload.__ContentType)) {
      await assertOperations([{ target, action: 'create', contentType: payload.__ContentType }]);
      if (payload.__ContentTemplate !== undefined) throw new Error('Content templates are outside the application domain');
      const { __ContentType: type, __ContentTemplate: ignoredTemplate, ...fields } = payload;
      void ignoredTemplate;
      const parent = await nativeSnapshot(target, { parent: true });
      commands.push({ action: 'create', type, parentId: parent.Id, fields: validateFields(type as string, fields, { create: true }) });
    } else throw new Error('Unsupported mutation endpoint');
    if (before !== rawRepository.configuration.token || !isConfiguredWriteTarget()) throw new Error('Identity/repository changed before dispatch');
    checkContext();
    const result = await applyNativeCommands(commands, checkContext, nativeCreationApplyStart(init));
    if (commands[0]?.action === 'create') readBackId = result.completed[0]?.result.id;
    if (readBackId) {
      try {
        const snapshot = await nativeSnapshot(readBackId, { refresh: true });
        const select = url.searchParams.get('$select')?.split(',');
        const expand = url.searchParams.get('$expand')?.split(',');
        const value = await reader.load<{ Id: number; Name: string; Path: string; Type: string } & Record<string, unknown>>({
          idOrPath: readBackId, oDataOptions: { select, expand, metadata: 'no' },
        }).catch((failure: { statusCode?: number }) => {
          throw new NativeApiError('The created or updated content could not be read back. Retry the original attempt to recover its saved result.',
            failure.statusCode ?? 503, 'native_readback_unavailable');
        });
        checkContext();
        acknowledgeNativeCommands(commands);
        return jsonResponse({ ...value, d: oDataSnapshot(snapshot, value.d) });
      } catch (error) { throw nativeCommandFailure(commands, error); }
    }
    acknowledgeNativeCommands(commands);
    return jsonResponse({ d: { results: result.completed.map(item => ({ Id: item.result.id, Deleted: true })) } });
  }
  checkContext();
  const target = oDataTarget(url);
  // SenseNet's SDK includes its default $top even on exact load() requests.
  const exactContent = typeof target === 'number' || /\('(?:[^']|'')*'\)$/.test(decodeURIComponent(url.pathname));
  const collection = !exactContent && ['query', '$filter', '$top', '$skip'].some(key => url.searchParams.has(key));
  const action = /\/(?:HasPermission|AllowedChildTypes|EffectiveAllowedChildTypes|GetCurrentUser)$/i.test(url.pathname);
  const selectedFields = (url.searchParams.get('$select') || '').split(',');
  const editorRead = selectedFields.some(field => ['DisplayName', 'Title', 'Description', 'Position', 'Notes', 'SortOrder'].includes(field));
  const domainCollection = collection && (domainPath(target) || typeof target === 'string' && target.toLowerCase().startsWith(environment.projectRoot.toLowerCase() + '/'));
  const displayContent = method === 'GET' && !action && (domainPath(target) || domainCollection);
  let sidecar = displayContent ? await nativeReadSidecarAvailable() : false;
  let baseline: NativeSnapshot | undefined;
  let baselineMedia = new Map<number, NativeSnapshot>();
  if (sidecar && !collection && domainPath(target)) {
    try {
      baseline = await nativeSnapshot(target!, { refresh: editorRead || !cachedNativeSnapshot(target!) });
      const mediaIds = baseline.Type === 'TimelineEntry' ? (Array.isArray(baseline.MediaItem) ? baseline.MediaItem : [baseline.MediaItem]).filter(id => typeof id === 'number') as number[] : [];
      baselineMedia = new Map((await nativeSnapshots(mediaIds)).map(snapshot => [snapshot.Id, snapshot]));
    } catch (error) {
      if (!canUseLegacyRead(error)) throw error;
      markNativeGatewayUnavailable(error); sidecar = false; baseline = undefined;
    }
  }
  checkContext();
  const response = await originalFetch(input, requestInit, false);
  checkContext();
  let content: { d?: Record<string, unknown> & { results?: Record<string, unknown>[] } } | undefined;
  if (displayContent && response.ok && response.headers.get('content-type')?.includes('json')) {
    content = await response.clone().json(); checkContext();
    const rows = content?.d?.results || (content?.d ? [content.d] : []);
    for (const row of rows) {
      displayPermissions.remember(row);
      for (const media of Array.isArray(row.MediaItem) ? row.MediaItem : row.MediaItem ? [row.MediaItem] : []) displayPermissions.remember(media);
    }
  }
  if (!sidecar || method !== 'GET' || !response.ok || action || !response.headers.get('content-type')?.includes('json')) return response;
  const value = content || await response.clone().json() as { d?: Record<string, unknown> & { results?: Record<string, unknown>[] } };
  if (baseline && value.d && !Array.isArray(value.d.results)) return jsonResponse({ ...value, d: oDataSnapshot(baseline, value.d, baselineMedia) });
  if (domainCollection && value.d?.results) {
    const rows = value.d.results;
    const ids = rows.map(row => row.Id).filter(id => Number.isSafeInteger(id)) as number[];
    if (!ids.length) return response;
    try {
      const current = await nativeSnapshots(ids);
      const members = new Map(current.map(snapshot => [snapshot.Id, snapshot]));
      const mediaIds = current.filter(snapshot => snapshot.Type === 'TimelineEntry').flatMap(snapshot => Array.isArray(snapshot.MediaItem) ? snapshot.MediaItem : [snapshot.MediaItem]).filter(id => typeof id === 'number') as number[];
      const media = new Map((await nativeSnapshots(mediaIds)).map(snapshot => [snapshot.Id, snapshot]));
      checkContext();
      return jsonResponse({ ...value, d: { ...value.d, results: rows.map(row => {
        const snapshot = members.get(row.Id as number);
        if (!snapshot) throw new Error('A listed item no longer has a readable native revision; reload');
        return oDataSnapshot(snapshot, row, media);
      }) } });
    } catch (error) {
      if (!canUseLegacyRead(error)) throw error;
      markNativeGatewayUnavailable(error); checkContext(); return response;
    }
  }
  return response;
}
rawRepository.fetch = checkedRepositoryFetch;
function permissionTarget(target: string | number): string | number {
  if (typeof target === 'number' || typeof target === 'string' && /^[1-9][0-9]*$/.test(target)) {
    const id = Number(target); if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid permission target');
    return id;
  } else {
    if (typeof target !== 'string' || !target.toLowerCase().startsWith(environment.projectRoot.toLowerCase() + '/') && target.toLowerCase() !== environment.projectRoot.toLowerCase() || /\.\.|[\\?#]/.test(target) || [...target].some(character => character.charCodeAt(0) < 32)) throw new Error('Invalid permission target');
    return target;
  }
}
type PermissionRow = { Id: number; Path: string; Name: string; Type: string } & Record<string, unknown>;
async function permissionRows(targets: (string | number)[]): Promise<Record<string, unknown>[]> {
  const checkContext = permissionGuard.context();
  const clauses = targets.map(target => {
    const parsed = permissionTarget(target);
    return typeof parsed === 'number' ? 'Id:' + parsed : 'Path:' + JSON.stringify(parsed);
  });
  const query = '+InTree:' + JSON.stringify(environment.projectRoot) + ' +(' + clauses.join(' ') + ') .AUTOFILTERS:OFF .LIFESPAN:OFF';
  if (targets.length > 1000 || encodeURIComponent(query).length > 15500) throw new Error('Permission review exceeds the supported batch size');
  const rows = await fetchPermissionRows(signal => reader.loadCollection<PermissionRow>({
    path: environment.projectRoot, requestInit: { signal }, oDataOptions: {
      query, select: ['Id', 'Path', 'Actions/Name', 'Actions/Forbidden', 'EffectiveAllowedChildTypes/Name'],
      expand: ['Actions', 'EffectiveAllowedChildTypes'], top: Math.max(100, targets.length), metadata: 'no',
    },
  }));
  checkContext();
  return rows;
}
type PendingPermission = { target: string | number; check: () => void; resolve: (value: Record<string, unknown>) => void; reject: (error: unknown) => void };
let pendingPermissions: PendingPermission[] = [], permissionFlushScheduled = false;
function permissionContent(target: string | number): Promise<Record<string, unknown>> {
  const check = permissionGuard.context();
  const promise = new Promise<Record<string, unknown>>((resolve, reject) => { pendingPermissions.push({ target, check, resolve, reject }); });
  if (!permissionFlushScheduled) {
    permissionFlushScheduled = true;
    void Promise.resolve().then(async () => {
      const batch = pendingPermissions; pendingPermissions = []; permissionFlushScheduled = false;
      try {
        const rows = await permissionRows([...new Set(batch.map(item => item.target))]);
        for (const item of batch) {
          try {
            item.check();
            const parsed = permissionTarget(item.target);
            const row = rows.find(row => typeof parsed === 'number' ? row.Id === parsed : typeof parsed === 'string' && typeof row.Path === 'string' && row.Path.toLowerCase() === parsed.toLowerCase());
            if (!row) throw Object.assign(new Error('Permission target is unavailable'), { permissionUnavailable: false });
            item.resolve(row);
          } catch (error) { item.reject(error); }
        }
      } catch (error) { for (const item of batch) item.reject(error); }
    });
  }
  return promise;
}
async function freshPermissionBatch(operations: readonly import('./operationGuard.mjs').Operation[]): Promise<boolean> {
  const checkContext = permissionGuard.context();
  const writing = operations.find(operation => operation.action !== 'read');
  if (writing) {
    if (!rawRepository.configuration.token || !isConfiguredWriteTarget()) return false;
    await requireNativeWriteReadiness(writing.target, writing.action === 'create'); checkContext();
  }
  const targets = [...new Set(operations.map(operation => operation.target))];
  if (!targets.length) return true;
  const rows = await permissionRows(targets); checkContext();
  // Seed only from this fresh compound response, never from cached UI hints.
  const reviewed = createDisplayPermissions({ identity: () => `${rawRepository.configuration.repositoryUrl}:${rawRepository.configuration.token || ''}`, writable: () => !!rawRepository.configuration.token && isConfiguredWriteTarget(), load: async () => { throw new Error('Reviewed target is missing'); }, ready: async () => true });
  for (const row of rows) reviewed.remember(row);
  const allowed = await reviewed.can(operations); checkContext(); return allowed;
}
const permissionGuard = createOperationGuard({
  probe: async () => false, childTypes: async () => [], batchProbe: freshPermissionBatch,
  writable: isConfiguredWriteTarget,
  identity: () => `${rawRepository.configuration.repositoryUrl}:${rawRepository.configuration.token || ''}`,
});
const displayPermissions = createDisplayPermissions({
  identity: () => `${rawRepository.configuration.repositoryUrl}:${rawRepository.configuration.token || ''}`,
  writable: () => !!rawRepository.configuration.token && isConfiguredWriteTarget(),
  load: permissionContent,
  // All queued descriptors become one compound HTTP request; this is not
  // permission-by-permission or target-by-target network concurrency.
  concurrency: 1000,
  ready: async (target, parent) => { if (!directEditor()) await requireNativeWriteReadiness(target, parent); return true; },
});
export const repository = guardRepository(rawRepository, permissionGuard, {
  writesCheckedByTransport: true,
  readOptions(options) {
    const target = options.idOrPath ?? options.path;
    if (!domainPath(target) && !options.path?.toLowerCase().startsWith(environment.projectRoot.toLowerCase() + '/')) return options;
    const params = options.oDataOptions || {};
    const select = new Set(params.select === 'all' || !params.select?.length ? ['*'] : params.select);
    select.add('Id');
    select.add('Path');
    const expand = new Set(params.expand);
    if (rawRepository.configuration.token && isConfiguredWriteTarget()) {
      select.add('Actions/Name');
      select.add('Actions/Forbidden');
      expand.add('Actions');
      if (expand.has('MediaItem')) {
        for (const field of ['Id', 'Path', 'Actions/Name', 'Actions/Forbidden']) select.add('MediaItem/' + field);
        expand.add('MediaItem/Actions');
      }
    }
    return { ...options, oDataOptions: {
      ...params, select: [...select], metadata: 'no',
      ...(expand.size ? { expand: [...expand] } : {}),
      ...(expand.has('Actions') ? { scenario: params.scenario ?? 'ContextMenu' } : {}),
    } };
  },
});
export const assertOperations = permissionGuard.assert;
export const canOperations = permissionGuard.can;
export const canDisplayOperations = displayPermissions.can;
export const inspectDisplayOperations = displayPermissions.inspect;
subscribePermissions(() => {
  const token = sessionToken();
  if (rawRepository.configuration.token !== token) {
    rawRepository.configuration.token = token;
    invalidateNativeSnapshots();
  }
  displayPermissions.invalidate();
  permissionGuard.invalidate();
});
export const captureOperationContext = permissionGuard.context;

/** Editor revisions are passed separately from fields and remain pinned across unrelated reads. */
export async function patchContentWithRevision<T = Record<string, unknown>>(target: string | number, fields: Record<string, unknown>, expectedRevision?: string, options: { select?: string[]; expand?: string[] } = {}): Promise<{ d: T }> {
  return rawRepository.patch({
    idOrPath: permissionTarget(target), content: fields, oDataOptions: options,
    requestInit: { [pinnedRevision]: expectedRevision },
  });
}

/** Upload targets are resolved by the checked editor snapshot, never by a caller URL. */
export async function uploadBinary(target: string | number, file: Blob, fileName: string, expectedRevision?: string): Promise<void> {
  const check = captureOperationContext();
  if (expectedRevision !== undefined && !expectedRevision) throw new Error('A loaded content revision is required');
  const operation = { target: permissionTarget(target), action: 'upload' as const };
  await assertOperations([operation]);
  const snapshot = await nativeSnapshot(operation.target);
  if (!['MediaItem', 'BookMediaItem'].includes(snapshot.Type) ||
    !snapshot.Path.startsWith(environment.projectRoot + '/MediaLibrary/')) throw new Error('Invalid media cover target');
  const commands: NativeCommand[] = [{
    action: 'cover', targetId: snapshot.Id, expectedRevision: expectedRevision ?? snapshot.revision,
    ...await nativeCoverPayload(file, fileName),
  }];
  check();
  await assertOperations([operation]);
  check();
  await applyNativeCommands(commands, check);
  acknowledgeNativeCommands(commands);
}
