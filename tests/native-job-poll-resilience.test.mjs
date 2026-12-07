import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from '../client/node_modules/typescript/lib/typescript.js';
import { followNativeResponse } from '../scripts/m1-client.mjs';

globalThis.window = { location: { origin: 'https://job-poll.fixture.invalid' } };
globalThis.__jobPollEnvironment = { repositoryUrl: 'https://repository.fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: '/Root/Fixture' };
const source = fs.readFileSync(new URL('../client/services/nativeApi.ts', import.meta.url), 'utf8')
  .replace("import { environment } from '../configuration';", 'const environment = globalThis.__jobPollEnvironment;');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
let fixtureId = 0;
const web = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
const gateway = (status = 502) => web({ cloudflare_error: true, status, error_code: status, ray_id: 'a'.repeat(16),
  type: `https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-${status}/` }, status, { 'Content-Type': 'application/problem+json' });
const pending = (jobId, recovery) => web({ pending: true, job: { id: jobId, state: 'running' }, recovery }, 202, { 'Retry-After': '0' });
function fastTimers(t) {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => timer(callback, Math.min(delay, 1), ...args));
}
async function fixture(kind, send, options = {}) {
  const calls = [], completed = [], token = { value: 'original-job-token' };
  const record = async (path, init = {}) => { calls.push({ path, init }); return send(path, init, calls.length); };
  if (kind === 'node') return { calls, completed, token,
    run: async () => followNativeResponse(await record('/images/drafts', { method: 'POST' }), record,
      { pollIntervalMs: 0, onJobComplete: id => completed.push(id), ...options }) };
  const native = await import('data:text/javascript;base64,' + Buffer.from(compiled + '\n// fixture ' + ++fixtureId).toString('base64'));
  native.configureNativeAuth(() => token.value);
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer original-job-token');
    assert.equal(headers.get('x-timeline-repository'), globalThis.__jobPollEnvironment.repositoryUrl);
    assert.equal(headers.get('x-timeline-project'), globalThis.__jobPollEnvironment.projectRoot);
    assert.equal(headers.get('x-timeline-authority'), globalThis.__jobPollEnvironment.authority);
    return record(new URL(url).pathname.replace('/api/v1', ''), init);
  };
  return { calls, completed, token, native, run: () => native.nativeResponse('/images/drafts', { method: 'POST', body: '{}', signal: options.signal }) };
}
async function resultValue(kind, result) { return kind === 'browser' ? result.json() : result.value; }
function assertOnlyOriginalJob(calls, jobId) {
  assert.equal(calls.filter(call => call.init.method === 'POST').length, 1, 'Never repeat a publication POST');
  assert.ok(calls.slice(1).every(call => call.path === `/jobs/${jobId}` && call.init.method === 'GET'));
}

for (const kind of ['browser', 'node']) {
  test(`${kind}: transient problem+json 502 and network loss retry the original job through pending to success`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), recovery = { operationId: randomUUID(), stoppedRequestId: randomUUID(), requiresStoppedConfirmation: true };
    const success = { setId: 42, saved: true };
    const f = await fixture(kind, (_path, _init, count) => {
      if (count === 1 || count === 4) return pending(jobId, recovery);
      if (count === 2) return gateway();
      if (count === 3) throw new TypeError('fetch failed');
      return web(success);
    });
    assert.deepEqual(await resultValue(kind, await f.run()), success);
    assert.equal(f.calls.length, 5); assertOnlyOriginalJob(f.calls, jobId);
  });

  test(`${kind}: native terminal 502 errors and partial receipts surface unchanged without another read`, async t => {
    fastTimers(t);
    const jobId = randomUUID();
    for (const value of [
      { error: { code: 'backend_failure', message: 'Repository rejected the publication.', details: { uncertain: true } } },
      { ok: false, completed: [{ result: { id: 42 } }], error: { code: 'backend_failure', message: 'Partial receipt.' }, retrySamePlan: true },
    ]) {
      const f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : web(value, 502));
      if (kind === 'browser') await assert.rejects(f.run(), error => error.code === value.error.code && error.message === value.error.message && error.jobId === undefined);
      else { const result = await f.run(); assert.equal(result.status, 502); assert.deepEqual(result.value, value); }
      assert.equal(f.calls.length, 2); assertOnlyOriginalJob(f.calls, jobId);
    }
  });

  test(`${kind}: recognized gateway status variants and Lambda GET timeouts are read again, never reposted`, async t => {
    fastTimers(t);
    const responses = [
      ...[500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527].map(status => () => gateway(status)),
      () => web({ errorType: 'LambdaTimeoutError', errorMessage: 'Task timed out after 120 seconds' }, 502),
      () => web({ errorType: 'TimeoutError', errorMessage: 'Task timed out after 120 seconds' }, 504),
      () => new Response('<html><head><title>502 Bad Gateway</title></head></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('Service Unavailable', { status: 503, headers: { Server: 'Netlify' } }),
    ];
    for (const transient of responses) {
      const jobId = randomUUID(), f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : count === 2 ? transient() : web({ saved: true }));
      assert.deepEqual(await resultValue(kind, await f.run()), { saved: true });
      assert.equal(f.calls.length, 3); assertOnlyOriginalJob(f.calls, jobId);
    }
  });

  test(`${kind}: a broken job-response body is a read transport failure; malformed JSON is not retried`, async t => {
    fastTimers(t);
    const jobId = randomUUID();
    const f = await fixture(kind, (_path, _init, count) => {
      if (count === 1) return pending(jobId);
      if (count === 2) return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('Connection lost while reading the body')); } }), { headers: { 'Content-Type': 'application/json' } });
      return web({ saved: true });
    });
    assert.deepEqual(await resultValue(kind, await f.run()), { saved: true }); assert.equal(f.calls.length, 3); assertOnlyOriginalJob(f.calls, jobId);
    const malformed = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : new Response('{broken', { status: 202, headers: { 'Content-Type': 'application/json' } }));
    await assert.rejects(malformed.run(), error => ['native_job_invalid', 'native_response_invalid'].includes(error.code)); assert.equal(malformed.calls.length, 2);
  });

  test(`${kind}: application-shaped 502 and malformed provider signatures stay terminal`, async t => {
    fastTimers(t);
    for (const value of [
      { message: 'Unknown JSON is application evidence.' },
      { cloudflare_error: true, status: 503, error_code: 502, type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/' },
      { cloudflare_error: true, status: 502, error_code: 502, type: 'https://other.invalid/error-502/' },
      { errorType: 'UnknownError', errorMessage: 'Do not assume a timeout.' },
    ]) {
      const jobId = randomUUID(), f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : web(value, 502));
      if (kind === 'browser') await assert.rejects(f.run(), error => error.status === 502);
      else { const result = await f.run(); assert.equal(result.status, 502); assert.deepEqual(result.value, value); }
      assert.equal(f.calls.length, 2);
    }
  });

  test(`${kind}: exhausted job reads retain original job and exact recovery references without completion`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), operationId = randomUUID(), stoppedRequestId = randomUUID();
    const f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId, { operationId, stoppedRequestId, requiresStoppedConfirmation: true }) : gateway());
    await assert.rejects(f.run(), error => {
      assert.equal(error.jobId, jobId); assert.equal(error.recoverable, true);
      assert.equal(error.details.uncertain, true); assert.equal(error.details.operationId, operationId); assert.equal(error.details.stoppedRequestId, stoppedRequestId);
      return true;
    });
    assert.equal(f.calls.length, 6, 'One first read and four bounded retries'); assertOnlyOriginalJob(f.calls, jobId);
    assert.deepEqual(f.completed, []);
    if (kind === 'browser') {
      let canceled = false;
      globalThis.fetch = async (url, init) => { assert.equal(new URL(url).pathname, `/api/v1/jobs/${jobId}/cancel`); assert.equal(new Headers(init.headers).get('authorization'), 'Bearer original-job-token'); canceled = true; return web({ canceled: true }); };
      f.native.invalidateNativeSnapshots(); assert.equal(canceled, true, 'An unconfirmed job remains bound to its original owner');
    }
  });

  test(`${kind}: 401/403/404 and unrecognized JSON errors are not retried, and malformed 202 fails closed`, async t => {
    fastTimers(t);
    for (const status of [401, 403, 404, 502]) {
      const jobId = randomUUID(), value = { error: { code: 'test_terminal', message: 'Native terminal response.' } };
      const f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : web(value, status));
      if (kind === 'browser') await assert.rejects(f.run(), error => error.status === status && error.code === 'test_terminal');
      else assert.equal((await f.run()).status, status);
      assert.equal(f.calls.length, 2);
    }
    for (const value of [{ pending: true }, { pending: false, job: { id: randomUUID() } }, { job: { id: randomUUID() } }]) {
      const jobId = randomUUID(), f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : web(value, 202));
      await assert.rejects(f.run(), error => error.code === 'native_job_invalid'); assert.equal(f.calls.length, 2);
    }
  });

  test(`${kind}: abort stops a transient job-read retry before another GET`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), controller = new AbortController();
    const f = await fixture(kind, (_path, _init, count) => {
      if (count === 1) return pending(jobId);
      controller.abort(); return gateway();
    }, { signal: controller.signal });
    await assert.rejects(f.run(), error => error.code === 'native_follow_canceled' || error.name === 'AbortError');
    assert.equal(f.calls.length, 2); assertOnlyOriginalJob(f.calls, jobId);
  });

  test(`${kind}: the retry budget remains bounded across successful pending reads`, async t => {
    fastTimers(t);
    const jobId = randomUUID(), f = await fixture(kind, (_path, _init, count) => count % 2 ? pending(jobId) : gateway());
    await assert.rejects(f.run(), error => error.jobId === jobId && error.recoverable === true && error.details.uncertain === true);
    assert.equal(f.calls.length, 10); assertOnlyOriginalJob(f.calls, jobId);
  });

  test(`${kind}: transient reads use bounded exponential backoff`, async t => {
    const timer = globalThis.setTimeout, delays = [];
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => { delays.push(delay); return timer(callback, 1, ...args); });
    const jobId = randomUUID(), f = await fixture(kind, (_path, _init, count) => count === 1 ? pending(jobId) : gateway(), { pollIntervalMs: undefined });
    await assert.rejects(f.run(), error => error.recoverable === true && error.jobId === jobId);
    assert.deepEqual(delays, [250, 250, 500, 1000, 2000]); assert.equal(f.calls.length, 6);
  });

  test(`${kind}: abort reaches the in-flight job GET and stops following immediately`, async t => {
    fastTimers(t);
    const controller = new AbortController(), jobId = randomUUID(); let pollSignal;
    const f = await fixture(kind, (_path, init, count) => {
      if (count === 1) return pending(jobId);
      pollSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError')), { once: true });
        setTimeout(() => controller.abort(), 0);
      });
    }, { signal: controller.signal });
    await assert.rejects(f.run(), error => error.code === 'native_follow_canceled');
    assert.equal(pollSignal.aborted, true); assert.equal(f.calls.length, 2);
  });

  test(`${kind}: a gateway failure at the original deadline cannot extend job following`, async t => {
    fastTimers(t);
    let now = 0; t.mock.method(Date, 'now', () => now);
    const jobId = randomUUID(), operationId = randomUUID(), stoppedRequestId = randomUUID();
    const f = await fixture(kind, (_path, _init, count) => {
      if (count === 1) return pending(jobId, { operationId, stoppedRequestId, requiresStoppedConfirmation: true });
      now = 15 * 60 * 1000; return gateway();
    });
    await assert.rejects(f.run(), error => error.code === 'native_job_pending' && error.jobId === jobId && error.details.operationId === operationId && error.details.stoppedRequestId === stoppedRequestId);
    assert.equal(f.calls.length, 2);
  });
}

test('browser: repository identity changes stop retries and preserve cancellation under the original identity', async t => {
  fastTimers(t);
  const jobId = randomUUID(); let f;
  f = await fixture('browser', (_path, _init, count) => { if (count === 1) return pending(jobId); f.token.value = 'new-token'; return gateway(); });
  await assert.rejects(f.run(), error => error.code === 'identity_changed');
  assert.equal(f.calls.filter(call => call.init.method === 'GET').length, 1);
});

test('node: a changed context cannot start another transient job read', async t => {
  fastTimers(t);
  const jobId = randomUUID(); let changed = false;
  const f = await fixture('node', (_path, _init, count) => { if (count === 1) return pending(jobId); changed = true; return gateway(); },
    { checkContext: () => { if (changed) throw new Error('Repository identity changed'); } });
  await assert.rejects(f.run(), /Repository identity changed/); assert.equal(f.calls.length, 2);
});
