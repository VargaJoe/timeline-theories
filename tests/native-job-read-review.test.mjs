import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import ts from '../client/node_modules/typescript/lib/typescript.js';
import { createClient, followNativeResponse } from '../scripts/m1-client.mjs';

const TYPE = 'application/vnd.timeline.job-result.v1+json';
globalThis.window = { location: { origin: 'https://job-review.fixture.invalid' } };
globalThis.__jobReviewEnvironment = { repositoryUrl: 'https://repo.fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: '/Root/Fixture' };
const source = fs.readFileSync(new URL('../client/services/nativeApi.ts', import.meta.url), 'utf8').replace("import { environment } from '../configuration';", 'const environment = globalThis.__jobReviewEnvironment;');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
let fixtureId = 0;
const web = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
const outcome = id => web({ protocol: 'timeline-job-outcome-v1', jobId: id, status: 201, headers: { 'content-type': 'application/json' }, bodyBase64: Buffer.from('{"saved":true}').toString('base64') }, 200, { 'Content-Type': TYPE });
function fastTimers(t) { const timer = globalThis.setTimeout; t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => timer(callback, Math.min(delay, 1), ...args)); }
async function browserFixture(send, signal) {
  const native = await import('data:text/javascript;base64,' + Buffer.from(compiled + '\n// fixture ' + ++fixtureId).toString('base64'));
  native.configureNativeAuth(() => 'original-token');
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', ''); calls.push({ path, init });
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer original-token');
    assert.equal(new Headers(init.headers).get('x-timeline-project'), '/Root/Fixture');
    return send(path, init, calls.length);
  };
  return { calls, run: path => native.nativeResponse(path, { signal, ...(path === '/images/drafts' ? { method: 'POST', body: '{}' } : {}) }) };
}
function nativeFixture(t, send, signal) {
  const calls = [];
  t.mock.method(https, 'request', (url, init, respond) => {
    const req = new EventEmitter(), path = url.pathname.replace('/api/v1', ''); calls.push({ path, init });
    assert.equal(init.headers.Authorization, 'Bearer original-token');
    assert.equal(init.headers['X-Timeline-Project'], '/Root/Fixture');
    req.setTimeout = () => req;
    req.destroy = error => { req.emit('error', error); req.emit('close'); };
    req.end = () => queueMicrotask(async () => {
      try {
        const response = await send(path, init, calls.length), res = new EventEmitter();
        res.statusCode = response.status; res.headers = Object.fromEntries(response.headers); respond(res);
        res.emit('data', Buffer.from(await response.arrayBuffer())); res.emit('end'); req.emit('close');
      } catch (error) { req.emit('error', error); req.emit('close'); }
    });
    return req;
  });
  const client = createClient({ baseUrl: 'https://native.fixture.invalid/api/v1', repository: 'https://repo.fixture.invalid', authority: 'https://auth.fixture.invalid', project: '/Root/Fixture' });
  return { calls, run: path => client.request(path, { token: 'original-token', signal, pollIntervalMs: 0 }) };
}

for (const kind of ['browser', 'node']) {
  test(`${kind}: the first direct owned job GET retries transport loss using its known ID`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), send = (_path, _init, count) => { if (count === 1) throw new TypeError('First GET lost'); return outcome(jobId); };
    const f = kind === 'browser' ? await browserFixture(send) : nativeFixture(t, send);
    const result = await f.run(`/jobs/${jobId}`);
    assert.deepEqual(kind === 'browser' ? await result.json() : result, { saved: true });
    assert.equal(f.calls.length, 2);
    for (const call of f.calls) { assert.equal(call.path, `/jobs/${jobId}`); assert.equal(call.init.method, 'GET'); assert.equal(new Headers(call.init.headers).get('accept'), TYPE); }
  });

  test(`${kind}: exhausted first direct job GETs retain their original known ID`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), send = () => { throw new TypeError('GET still unavailable'); };
    const f = kind === 'browser' ? await browserFixture(send) : nativeFixture(t, send);
    await assert.rejects(f.run(`/jobs/${jobId}`), error => error.jobId === jobId && error.recoverable === true && error.details.uncertain === true);
    assert.equal(f.calls.length, 5); assert.ok(f.calls.every(call => call.path === `/jobs/${jobId}` && call.init.method === 'GET'));
  });

  test(`${kind}: caller cancellation of the first direct GET is never retried`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), controller = new AbortController();
    const send = () => { controller.abort(); throw new DOMException('Caller canceled the first read', 'AbortError'); };
    const f = kind === 'browser' ? await browserFixture(send, controller.signal) : nativeFixture(t, send, controller.signal);
    await assert.rejects(f.run(`/jobs/${jobId}`), error => error.code === 'native_follow_canceled' || error.name === 'AbortError');
    assert.equal(f.calls.length, 1);
  });

  test(`${kind}: streamed TimeoutError and NetworkError retry only the same owned job read`, async t => {
    fastTimers(t);
    for (const name of ['TimeoutError', 'NetworkError']) for (const contentType of ['application/json', TYPE]) {
      const jobId = randomUUID(), operationId = randomUUID(), stoppedRequestId = randomUUID(), calls = [];
      const pending = () => web({ pending: true, job: { id: jobId }, recovery: { operationId, stoppedRequestId, requiresStoppedConfirmation: true } }, 202, { 'Retry-After': '0' });
      const send = async (path, init = {}) => {
        calls.push({ path, init });
        if (calls.length === 1) return pending();
        if (calls.length === 2) return new Response(new ReadableStream({ start(controller) { controller.error(new DOMException('Job body read interrupted', name)); } }), { headers: { 'Content-Type': contentType } });
        return outcome(jobId);
      };
      let result;
      if (kind === 'browser') { const f = await browserFixture(send); result = await (await f.run('/images/drafts')).json(); }
      else result = (await followNativeResponse(await send('/images/drafts', { method: 'POST' }), send, { pollIntervalMs: 0 })).value;
      assert.deepEqual(result, { saved: true }); assert.equal(calls.length, 3);
      assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
      assert.ok(calls.slice(1).every(call => call.path === `/jobs/${jobId}` && call.init.method === 'GET'));
    }
  });

  test(`${kind}: an aborted job body is cancellation, with no second GET or publication POST`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), calls = [], controller = new AbortController();
    const send = async (path, init = {}) => {
      calls.push({ path, init });
      if (calls.length === 1) return web({ pending: true, job: { id: jobId } }, 202, { 'Retry-After': '0' });
      controller.abort();
      return new Response(new ReadableStream({ start(stream) { stream.error(new DOMException('Caller canceled the body', 'AbortError')); } }), { headers: { 'Content-Type': TYPE } });
    };
    const run = kind === 'browser' ? (await browserFixture(send, controller.signal)).run('/images/drafts') : followNativeResponse(await send('/images/drafts', { method: 'POST' }), send, { pollIntervalMs: 0, signal: controller.signal });
    await assert.rejects(run, error => error.code === 'native_follow_canceled' || error.name === 'AbortError'); assert.equal(calls.length, 2);
  });

  test(`${kind}: repeated streamed timeouts exhaust the shared read budget and retain the saved recovery IDs`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), operationId = randomUUID(), stoppedRequestId = randomUUID(), calls = [];
    const send = async (path, init = {}) => {
      calls.push({ path, init });
      if (calls.length === 1) return web({ pending: true, job: { id: jobId }, recovery: { operationId, stoppedRequestId, requiresStoppedConfirmation: true } }, 202, { 'Retry-After': '0' });
      return new Response(new ReadableStream({ start(stream) { stream.error(new DOMException('Job read timeout', 'TimeoutError')); } }), { headers: { 'Content-Type': TYPE } });
    };
    const run = kind === 'browser' ? (await browserFixture(send)).run('/images/drafts') : followNativeResponse(await send('/images/drafts', { method: 'POST' }), send, { pollIntervalMs: 0 });
    await assert.rejects(run, error => error.jobId === jobId && error.recoverable === true && error.details.operationId === operationId && error.details.stoppedRequestId === stoppedRequestId && error.details.uncertain === true);
    assert.equal(calls.length, 6); assert.equal(calls.filter(call => call.init.method === 'POST').length, 1);
  });

  test(`${kind}: body AbortError remains cancellation even before the caller signal reports abort`, async t => {
    fastTimers(t);
    for (const contentType of ['application/json', TYPE]) {
      const jobId = randomUUID(), calls = [];
      const send = async (path, init = {}) => {
        calls.push({ path, init });
        if (calls.length === 1) return web({ pending: true, job: { id: jobId } }, 202, { 'Retry-After': '0' });
        return new Response(new ReadableStream({ start(stream) { stream.error(new DOMException('Caller canceled the body', 'AbortError')); } }), { headers: { 'Content-Type': contentType } });
      };
      const run = kind === 'browser' ? (await browserFixture(send)).run('/images/drafts') : followNativeResponse(await send('/images/drafts', { method: 'POST' }), send, { pollIntervalMs: 0 });
      await assert.rejects(run, error => error.name === 'AbortError'); assert.equal(calls.length, 2);
    }
  });
}

test('the CLI one-read job mode retries a failed GET but returns pending without starting another wait', async t => {
  fastTimers(t);
  const jobId = randomUUID(), calls = [];
  const result = await followNativeResponse(undefined, async (path, init) => {
    calls.push({ path, init });
    if (calls.length === 1) throw new DOMException('Transport read timeout', 'TimeoutError');
    return web({ pending: true, job: { id: jobId, state: 'running' } }, 202);
  }, { jobId, followPending: false, pollIntervalMs: 0 });
  assert.equal(result.status, 202); assert.equal(result.value.pending, true); assert.equal(calls.length, 2);
  assert.ok(calls.every(call => call.path === `/jobs/${jobId}` && call.init.method === 'GET'));
});
