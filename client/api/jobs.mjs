import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../domain/content.mjs';
import { ProviderError } from './providers.mjs';
import { assertUuid, hash, openAppState } from './store.mjs';
import { imageJobAction, imageJobInput, authorizeImageJobResult } from './image-jobs.mjs';

const MAX_INPUT = 4 * 1024 * 1024;
const MAX_RESPONSE = 4 * 1024 * 1024;
export const JOB_RESULT_TYPE = 'application/vnd.timeline.job-result.v1+json';
const MAX_ENVELOPE = 5_750_000;
const resultHeaders = ['content-type', 'content-disposition', 'cache-control', 'retry-after', 'x-skipped-images', 'x-timeline-skipped-images', 'x-timeline-skipped-covers'];
const BACKGROUND_PATH = '/.netlify/functions/native-api-background';
const forwardedHeaders = ['authorization', 'x-timeline-backend-auth', 'x-timeline-client-origin', 'x-timeline-repository', 'x-timeline-authority', 'x-timeline-project'];
const inputHeaders = ['content-type', 'idempotency-key'];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const cancelled = () => new DomainError('job_cancelled', 'The original caller cancelled this background job.', 409);
function errorResponse(error) {
  const provider = error instanceof ProviderError, recognized = provider || error instanceof DomainError;
  const status = recognized && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  const value = { code: recognized ? error.code : 'job_failed', message: recognized ? error.message : 'The background job failed.' };
  if (error instanceof DomainError && error.details) value.details = error.details;
  if (provider && typeof error.source === 'string' && error.source.length <= 64) value.source = error.source;
  if (provider && Number.isSafeInteger(error.retryAfter) && error.retryAfter >= 0) value.retryAfter = error.retryAfter;
  return { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: value })), readTargets: [] };
}

function appOrigin(config) {
  let url;
  try { url = new URL(config.frontendOrigin); } catch { throw new DomainError('invalid_configuration', 'Background jobs require the configured HTTPS app origin.', 503); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash || ((config.local || config.devRuntime) && url.origin !== 'https://localhost:8080')) throw new DomainError('invalid_configuration', 'Background jobs require the configured HTTPS app origin.', 503);
  return url.origin;
}
function owner(context) {
  const principal = context?.principal, identity = context?.identity?.Id;
  if (typeof principal !== 'string' || !principal || principal === 'visitor' || principal.length > 256 || !Number.isSafeInteger(identity) || identity < 1) throw new DomainError('job_owner_required', 'An authenticated application principal and backend identity are required.', 401);
  return { principal, identity };
}
function forwarded(request, origin) {
  const headers = new Headers();
  for (const name of forwardedHeaders) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
  if (!headers.has('x-timeline-client-origin') && request.headers.get('origin') === origin) headers.set('x-timeline-client-origin', origin);
  return headers;
}
function longRoute(request, origin) {
  const url = new URL(request.url);
  if (url.origin !== origin || url.search || url.hash) throw new DomainError('job_route_invalid', 'A background job must use an application API route.');
  const post = /^\/api\/v1\/(plans|plans\/[0-9a-f-]{36}\/apply|providers\/(books\/(search|details)|media\/lookup|trakt\/list)|exchange\/\d+\/preview)$/i;
  const get = /^\/api\/v1\/exchange\/\d+\/export$/;
  if (!(request.method === 'POST' && (post.test(url.pathname) || imageJobAction(url.pathname))) && !(request.method === 'GET' && get.test(url.pathname))) throw new DomainError('job_route_invalid', 'This API route does not support background execution.');
  return url.pathname;
}
/** Credentials travel only in this HTTPS request. Redirects are never followed,
 * including redirects to another origin on behalf of the same app. */
export function invokeBackground(url, headers, bytes, config) {
  const target = new URL(url), expected = new URL(config.frontendOrigin);
  if (target.protocol !== 'https:' || target.origin !== expected.origin || target.username || target.password || target.pathname !== BACKGROUND_PATH || target.search || target.hash || expected.pathname !== '/' || expected.username || expected.password || expected.search || expected.hash || (config.devRuntime && !['localhost','127.0.0.1','[::1]'].includes(target.hostname))) throw new DomainError('job_dispatch_invalid','Background dispatch must stay on the configured HTTPS application origin.',503);
  // The app CA is scoped to the dev app socket. Ordinary repository requests
  // retain their configured/default trust; deployed Functions use normal TLS.
  const ca = config.devRuntime ? config.appCa : config.local ? config.ca : undefined;
  return new Promise((resolve, reject) => {
    const request = https.request(target, { method: 'POST', headers: Object.fromEntries(headers), ...(ca ? { ca } : {}), timeout: 15000 }, response => {
      response.resume();
      response.once('end', () => response.statusCode === 202 ? resolve() : reject(new Error('Background invocation was not acknowledged.')));
      response.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('Background invocation acknowledgement timed out.')));
    request.once('error', reject);
    request.end(bytes);
  });
}

/** Durable app-local background work. A claim is permanent: automatic runtime
 * retries may read the result, but may never repeat the original execution. */
export class JobService {
  constructor(config, { store, invoke = invokeBackground, prepareResponse } = {}) {
    this.config = config; this.origin = appOrigin(config); this.invoke = invoke; this.prepareResponse = prepareResponse;
    Object.assign(this, store || openAppState(config));
  }
  key(id, suffix) { assertUuid(id, 'Job ID'); return this.prefix + `jobs/${id}/${suffix}`; }
  async read(id, suffix) { return this.blobs.getWithMetadata(this.key(id, suffix), { type: 'json', consistency: 'strong' }); }
  async owned(id, context) {
    const caller = owner(context), saved = await this.read(id, 'input');
    if (!saved || saved.data.principal !== caller.principal || saved.data.identity !== caller.identity) throw new DomainError('job_unavailable', 'This job is unavailable for the current application principal.', 404);
    if (saved.data.binding !== this.prefix) throw new DomainError('job_binding_mismatch', 'The saved job belongs to a different application target.', 503);
    await context.check();
    return saved.data;
  }
  async descriptor(id, context) {
    const saved = await this.owned(id, context), caller = owner(context);
    const [claim, cancellation, dispatch, writer] = await Promise.all([this.read(id, 'claim'), this.read(id, 'cancel'), this.read(id, 'dispatch-unconfirmed'), this.blobs.getWithMetadata(this.prefix + 'writer', { type: 'json', consistency: 'strong' })]);
    let recovery;
    const held = writer?.data;
    const current = held?.owners ? Object.values(held.owners).find(value => value.jobId === id && value.principal === caller.principal && value.identity === caller.identity) : held?.owner;
    if (held?.binding === this.binding && held.state === 'held' && current?.jobId === id && current.principal === caller.principal && current.identity === caller.identity && (saved.planId && current.planId === saved.planId || saved.image && current.operationId === saved.image.operationId)) {
      assertUuid(current.requestId, 'Stopped request ID');
      if (saved.image) assertUuid(current.operationId, 'Image operation ID'); else assertUuid(current.planId, 'Plan ID');
      recovery = { ...(saved.image ? { operationId: current.operationId } : { planId: current.planId }), stoppedRequestId: current.requestId, requiresStoppedConfirmation: true };
    }
    if (!recovery && saved.image && claim) recovery = { operationId: saved.image.operationId, stoppedRequestId: saved.requestId, requiresStoppedConfirmation: true };
    await context.check();
    return json(202, { job: { id, state: claim ? cancellation ? 'cancelling' : 'running' : cancellation ? 'cancelled' : dispatch ? 'dispatch_unconfirmed' : 'queued' }, pending: true, ...(recovery ? { recovery } : {}) });
  }
  async enqueue(request, context, input, { requestId = randomUUID(), planId } = {}) {
    const caller = owner(context), route = longRoute(request, this.origin);
    assertUuid(requestId, 'Request ID');
    const apply = route.match(/^\/api\/v1\/plans\/([0-9a-f-]{36})\/apply$/i);
    if (apply) { assertUuid(apply[1], 'Plan ID'); planId = apply[1]; }
    if (planId !== undefined) assertUuid(planId, 'Plan ID');
    const idempotencyKey = request.headers.get('idempotency-key');
    if (apply && (!idempotencyKey || !/^[A-Za-z0-9_.:-]{8,128}$/.test(idempotencyKey))) throw new DomainError('invalid_idempotency_key', 'Idempotency-Key must contain 8..128 safe characters.');
    const bytes = input === undefined ? Buffer.from(await request.arrayBuffer()) : Buffer.isBuffer(input) || input instanceof Uint8Array ? Buffer.from(input) : Buffer.from(JSON.stringify(input));
    if (bytes.length > MAX_INPUT) throw new DomainError('job_input_limit', 'Prepare an app upload before queuing input larger than 4 MiB.', 413);
    if (request.method === 'GET' && bytes.length) throw new DomainError('job_input_invalid', 'An export job cannot have a request body.');
    const image = imageJobInput(route, bytes, context, this.config.projectRoot, idempotencyKey);
    await context.check();
    const id = randomUUID(), headers = {};
    for (const name of inputHeaders) if (request.headers.has(name)) headers[name] = request.headers.get(name);
    const row = { id, binding: this.prefix, ...caller, requestId, ...(planId ? { planId } : {}), ...(image ? { image } : {}), method: request.method, path: route, headers, body: bytes.toString('base64'), createdAt: new Date().toISOString() };
    const saved = await this.blobs.setJSON(this.key(id, 'input'), row, { onlyIfNew: true });
    if (!saved.modified) throw new DomainError('job_conflict', 'The generated job already exists.', 409);
    if (apply || image) {
      const binding = image ? { image } : { planId };
      const matches = data => data?.principal === caller.principal && data.identity === caller.identity && (image ? data.image && hash(data.image) === hash(image) : data.planId === planId);
      const mappingKey = this.prefix + (image ? `image-job-operations/${image.operationId}` : `job-operations/${hash({ principal: caller.principal, key: idempotencyKey })}`);
      const reservation = await this.blobs.setJSON(mappingKey, { id, ...caller, ...binding }, { onlyIfNew: true });
      if (!reservation.modified) {
        const previous = await this.blobs.getWithMetadata(mappingKey, { type: 'json', consistency: 'strong' });
        if (!matches(previous?.data)) throw new DomainError('idempotency_conflict', 'This application key already belongs to a different saved request.', 409);
        const previousResult = await this.read(previous.data.id, 'result');
        let final;
        try { final = previousResult && JSON.parse(Buffer.from(previousResult.data.body, 'base64').toString()); } catch { final = null; }
        const busy = previousResult?.data.status === 409 && final?.error?.code === 'coordinator_busy' && final.ok !== false && !Object.hasOwn(final, 'completed') && !Object.hasOwn(final, 'partial');
        const uncertainReceipt = final?.ok === false && final.planId === planId && final.retrySamePlan === true && Array.isArray(final.completed) && Array.isArray(final.notApplied);
        const uncertainError = final?.error?.details?.uncertain === true && final.ok === undefined && final.planId === undefined && !Object.hasOwn(final, 'completed') && !Object.hasOwn(final, 'notApplied');
        // Only an explicit same-owner API POST may reserve a new invocation
        // after a before-dispatch busy failure or terminal uncertainty. The
        // same saved plan/key reaches the journal's read-only reconciliation;
        // an existing pending dispatch is never sent to SenseNet again.
        // Automatic retries of the old job retain its permanent claim/result.
        if (!previousResult || final?.error?.code === 'job_cancelled' || !(busy || uncertainReceipt || uncertainError)) return this.status(previous.data.id, context);
        if (!previous.etag) throw new DomainError('state_invalid', 'The saved job reservation ETag is unavailable.', 503);
        await context.check();
        const replaced = await this.blobs.setJSON(mappingKey, { id, ...caller, ...binding }, { onlyIfMatch: previous.etag });
        if (!replaced.modified) {
          const latest = await this.blobs.getWithMetadata(mappingKey, { type: 'json', consistency: 'strong' });
          if (!matches(latest?.data)) throw new DomainError('idempotency_conflict', 'The saved job reservation changed for a different caller or request.', 409);
          return this.status(latest.data.id, context);
        }
      }
    }
    const outbound = forwarded(request, this.origin), payload = Buffer.from(JSON.stringify({ jobId: id }));
    outbound.set('content-type', 'application/json'); outbound.set('content-length', String(payload.length));
    try { await this.invoke(new URL(BACKGROUND_PATH, this.origin), outbound, payload, this.config); }
    catch {
      // The accepted request may still be running. Never auto-redispatch it.
      await this.blobs.setJSON(this.key(id, 'dispatch-unconfirmed'), { id, at: new Date().toISOString() }, { onlyIfNew: true });
      return this.descriptor(id, context);
    }
    return this.descriptor(id, context);
  }
  async status(id, context, { envelope = false } = {}) {
    const saved = await this.owned(id, context);
    const result = await this.read(id, 'result');
    if (!result) return this.descriptor(id, context);
    const final = result.data;
    await authorizeImageJobResult(context, saved.image);
    if (final.readTargets?.length) await context.repo.assert(final.readTargets.map(target => ({ target, action: 'read' })));
    await context.check();
    if (envelope) {
      const body = Buffer.from(final.body, 'base64'), headers = { 'cache-control': 'no-store' };
      if (!Number.isInteger(final.status) || final.status < 200 || final.status > 599 || body.length > MAX_RESPONSE || body.toString('base64') !== final.body) throw new DomainError('job_response_invalid', 'The saved job result is invalid.', 500);
      for (const [name, value] of Object.entries(final.headers ?? {})) {
        if (!resultHeaders.includes(name.toLowerCase()) || name.toLowerCase() === 'cache-control') continue;
        if (typeof value !== 'string' || value.length > 2048 || Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new DomainError('job_response_invalid', 'The saved job result headers are invalid.', 500);
        headers[name.toLowerCase()] = value;
      }
      if (Buffer.byteLength(JSON.stringify(headers)) > 8192) throw new DomainError('job_response_invalid', 'The saved job result headers exceed the wire limit.', 500);
      const wire = JSON.stringify({ protocol: 'timeline-job-outcome-v1', jobId: id, status: final.status, headers, bodyBase64: final.body });
      if (Buffer.byteLength(wire) > MAX_ENVELOPE) throw new DomainError('job_response_limit', 'The saved job result exceeds the envelope wire limit.', 413);
      return new Response(wire, { status: 200, headers: { 'Content-Type': JOB_RESULT_TYPE, 'Cache-Control': 'no-store' } });
    }
    return new Response([204, 205, 304].includes(final.status) ? null : Buffer.from(final.body, 'base64'), { status: final.status, headers: { ...final.headers, 'cache-control': 'no-store' } });
  }
  async completeImageRecovery(context, value, attempt = 0) {
    if (value.pending !== false || value.repositoryWrites !== 0 || !(value.confirmed || value.failure || value.notPrepared)) return;
    const mappingKey = this.prefix + `image-job-operations/${assertUuid(value.operationId, 'Image operation ID')}`;
    const mapping = await this.blobs.getWithMetadata(mappingKey, { type: 'json', consistency: 'strong' });
    if (!mapping) return; // Older synchronous publications have no job mapping.
    const original = mapping.data, saved = (await this.read(original.id, 'input'))?.data;
    if (!saved || original.identity !== context.identity.Id || saved.identity !== original.identity || saved.principal !== original.principal || saved.binding !== this.prefix || saved.image?.operationId !== value.operationId || hash(saved.image) !== hash(original.image)) throw new DomainError('job_binding_mismatch', 'The recovered image job differs from its original owner or application target.', 409);
    const metadata = imageJobInput(saved.path, Buffer.from(saved.body, 'base64'), { ...context, principal: saved.principal }, this.config.projectRoot, saved.headers['idempotency-key']);
    if (!metadata || hash(metadata) !== hash(saved.image)) throw new DomainError('job_binding_mismatch', 'The recovered image job differs from its exact saved request.', 409);
    await authorizeImageJobResult(context, saved.image);
    const existing = await this.read(saved.id, 'result');
    let response;
    if (value.failure || value.notPrepared) {
      const failure = value.failure || { code: 'image_publication_not_prepared', message: 'The stopped image attempt prepared no mutation. Start a new preview.', status: 409 };
      response = errorResponse(new DomainError(failure.code, failure.message, failure.status || 409, { uncertain: false, ...(value.notPrepared ? { notPrepared: true } : {}), ...(value.abandoned ? { abandoned: true } : {}) }));
    } else {
      const sources = value.result?.manifest?.sourceIds ?? [];
      await context.repo.assert(sources.map(target => ({ target, action: 'read' })));
      response = { status: saved.image.action === 'image-draft' ? 201 : 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ data: value.result })), readTargets: [saved.image.targetId, ...sources] };
    }
    await context.check();
    // A confirmed journal outcome may finish a permanently claimed job whose
    // worker stopped before saveResult. This never invokes that worker again.
    let resultId = saved.id;
    if (existing) {
      let code;
      try { code = JSON.parse(Buffer.from(existing.data.body, 'base64')).error?.code; } catch { /* A corrupt old error is not a native completion receipt. */ }
      if (existing.data.status >= 200 && existing.data.status < 300) {
        if (value.failure || value.notPrepared) throw new DomainError('job_recovery_conflict', 'The existing image job already reports a successful result.', 409);
        return;
      }
      if (response.status === existing.data.status && code === (value.failure?.code || (value.notPrepared ? 'image_publication_not_prepared' : undefined))) return;
      // Keep the old immutable error. Publish a completed receipt view via
      // conditional mapping replacement, without queuing another invocation.
      resultId = randomUUID();
      const created = await this.blobs.setJSON(this.key(resultId, 'input'), { ...saved, id: resultId, recoveredFrom: saved.id }, { onlyIfNew: true });
      if (!created.modified) throw new DomainError('job_conflict', 'The recovered receipt job ID already exists.', 409);
    }
    await this.saveResult(resultId, response, context);
    if (existing) {
      if (!mapping.etag) throw new DomainError('state_invalid', 'The image job mapping ETag is unavailable.', 503);
      const replaced = await this.blobs.setJSON(mappingKey, { ...original, id: resultId }, { onlyIfMatch: mapping.etag });
      if (replaced.modified) return;
    } else {
      const observed = await this.read(resultId, 'result');
      if (observed?.data.status === response.status) return;
    }
    if (attempt >= 2) throw new DomainError('job_recovery_conflict', 'The image job changed during receipt recovery. Check the same saved operation again.', 409);
    return this.completeImageRecovery(context, value, attempt + 1);
  }
  async cancel(id, context) {
    await this.owned(id, context);
    if (await this.read(id, 'result')) return this.status(id, context);
    await this.blobs.setJSON(this.key(id, 'cancel'), { id, ...owner(context), at: new Date().toISOString() }, { onlyIfNew: true });
    if (!await this.read(id, 'claim')) await this.saveResult(id, errorResponse(cancelled()), context);
    return this.status(id, context);
  }
  async saveResult(id, response, context) {
    let prepared = response;
    if (this.prepareResponse) prepared = await this.prepareResponse(response, context, { jobId: id });
    if (prepared instanceof Response) prepared = { status: prepared.status, headers: prepared.headers, body: Buffer.from(await prepared.arrayBuffer()), readTargets: response.readTargets };
    const body = Buffer.from(prepared.body ?? []), targets = prepared.readTargets ?? [];
    if (body.length > MAX_RESPONSE) throw new DomainError('job_response_limit', 'Prepare an app download before returning output larger than 4 MiB.', 413);
    if (!Number.isInteger(prepared.status) || prepared.status < 200 || prepared.status > 599 || !Array.isArray(targets) || targets.some(target => !Number.isSafeInteger(target) || target < 1)) throw new DomainError('job_response_invalid', 'The background result status or read targets are invalid.', 500);
    const headers = Object.fromEntries(new Headers(prepared.headers ?? {}));
    for (const name of ['authorization', 'proxy-authorization', 'set-cookie', 'connection', 'transfer-encoding', 'content-length']) delete headers[name];
    const row = { id, status: prepared.status, headers, body: body.toString('base64'), readTargets: [...new Set(targets)], completedAt: new Date().toISOString() };
    await this.blobs.setJSON(this.key(id, 'result'), row, { onlyIfNew: true });
  }
  async run(request, context, execute) {
    if (request.method !== 'POST' || new URL(request.url).origin !== this.origin || new URL(request.url).pathname !== BACKGROUND_PATH) throw new DomainError('job_dispatch_invalid', 'Use the application background POST endpoint.');
    const bytes = Buffer.from(await request.arrayBuffer());
    if (bytes.length > 256 * 1024) throw new DomainError('job_dispatch_invalid', 'The background envelope is too large.', 413);
    let envelope; try { envelope = JSON.parse(bytes.toString()); } catch { throw new DomainError('invalid_json', 'A job ID envelope is required.'); }
    if (!envelope || Object.keys(envelope).length !== 1 || typeof envelope.jobId !== 'string') throw new DomainError('job_dispatch_invalid', 'Only a saved job ID may be dispatched.');
    const id = assertUuid(envelope.jobId, 'Job ID'), row = await this.owned(id, context);
    if (await this.read(id, 'result')) return new Response(null, { status: 204 });
    const claim = { id, principal: row.principal, identity: row.identity, nonce: randomUUID(), startedAt: new Date().toISOString() };
    const reserved = await this.blobs.setJSON(this.key(id, 'claim'), claim, { onlyIfNew: true });
    if (!reserved.modified) return new Response(null, { status: 204 });
    const checkCancelled = async () => { if (await this.read(id, 'cancel')) throw cancelled(); };
    const assertOwner = async () => {
      const current = await this.read(id, 'claim');
      if (!current || current.data.nonce !== claim.nonce || current.data.principal !== row.principal || current.data.identity !== row.identity) throw new DomainError('job_owner_lost', 'This invocation no longer owns the saved job.', 409);
      await checkCancelled();
      await context.check();
      await checkCancelled();
    };
    const headers = forwarded(request, this.origin);
    for (const [name, value] of Object.entries(row.headers)) headers.set(name, value);
    const originalRequest = new Request(new URL(row.path, this.origin), { method: row.method, headers, ...(row.method === 'GET' ? {} : { body: Buffer.from(row.body, 'base64') }) });
    const job = { id, requestId: row.requestId, ...(row.planId ? { planId: row.planId } : {}), principal: row.principal, identity: row.identity, originalRequest, checkCancelled, assertOwner };
    try {
      await assertOwner();
      await this.saveResult(id, await execute({ request: originalRequest, context, job }), context);
    } catch (error) {
      const response = errorResponse(error);
      if (row.image) {
        const failure = JSON.parse(response.body.toString());
        const details = failure.error.details;
        const explicitReference = details && (Object.hasOwn(details, 'operationId') || Object.hasOwn(details, 'stoppedRequestId'));
        const matchingReference = details?.operationId === row.image.operationId && typeof details.stoppedRequestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(details.stoppedRequestId);
        if (failure.error.code === 'pending_recovery_required' || details?.blockedBeforeWrite === true || explicitReference && !matchingReference) {
          // A conflicting fence belongs to an older operation. This rejected
          // job's IDs cannot identify or recover that blocking dispatch.
          if (details) {
            delete details.operationId;
            delete details.stoppedRequestId;
          }
        } else if (!explicitReference) failure.error.details = { ...details, operationId: row.image.operationId, stoppedRequestId: row.requestId };
        // A matching held invocation may be older than this retrying job.
        // Preserve its exact request reference instead of substituting ours.
        response.body = Buffer.from(JSON.stringify(failure));
      }
      await this.saveResult(id, response, context);
    }
    return new Response(null, { status: 204 });
  }
}
