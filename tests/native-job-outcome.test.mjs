import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import ts from '../client/node_modules/typescript/lib/typescript.js';
import { followNativeResponse, unwrapNativeJobResult } from '../scripts/m1-client.mjs';

const TYPE = 'application/vnd.timeline.job-result.v1+json', web = (value, status = 200, headers = {}) => Response.json(value, { status, headers });
globalThis.window = { location: { origin: 'https://job-outcome.fixture.invalid' } };
globalThis.__jobOutcomeEnvironment = { repositoryUrl: 'https://repo.fixture.invalid', authority: 'https://auth.fixture.invalid', projectRoot: '/Root/Fixture' };
const source = fs.readFileSync(new URL('../client/services/nativeApi.ts', import.meta.url), 'utf8').replace("import { environment } from '../configuration';", 'const environment = globalThis.__jobOutcomeEnvironment;');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
let fixtureId = 0;
function envelope(id, body, status = 200, headers = { 'content-type': 'application/json' }) { return { protocol: 'timeline-job-outcome-v1', jobId: id, status, headers, bodyBase64: Buffer.from(body).toString('base64') }; }
async function fixture(kind, terminal, direct = false, apply = false) {
  const jobId = randomUUID(), operationId = randomUUID(), stoppedRequestId = randomUUID(), calls = [];
  const send = async (path, init = {}) => {
    calls.push({ path, init });
    if (path === '/images/drafts' || path.endsWith('/apply')) return web({ pending: true, job: { id: jobId }, recovery: { operationId, stoppedRequestId, requiresStoppedConfirmation: true } }, 202, { 'Retry-After': '0' });
    if (path.startsWith('/jobs/')) assert.equal(new Headers(init.headers).get('accept'), TYPE);
    return terminal(jobId, calls.length);
  };
  if (kind === 'node') return { jobId, operationId, stoppedRequestId, calls, run: async () => {
    if (direct) return unwrapNativeJobResult(await send(`/jobs/${jobId}`, { method: 'GET', headers: { Accept: TYPE } }), jobId);
    return followNativeResponse(await send(apply ? `/plans/${randomUUID()}/apply` : '/images/drafts', { method: 'POST' }), send, { pollIntervalMs: 0 });
  } };
  const native = await import('data:text/javascript;base64,' + Buffer.from(compiled + '\n// fixture ' + ++fixtureId).toString('base64'));
  native.configureNativeAuth(() => 'original-token');
  globalThis.fetch = async (url, init) => { assert.equal(new Headers(init.headers).get('authorization'), 'Bearer original-token'); return send(new URL(url).pathname.replace('/api/v1', ''), init); };
  return { jobId, operationId, stoppedRequestId, calls, run: () => native.nativeResponse(direct ? `/jobs/${jobId}` : apply ? `/plans/${randomUUID()}/apply` : '/images/drafts', direct ? {} : { method: 'POST', body: '{}' }) };
}
function fastTimers(t) { const timer = globalThis.setTimeout; t.mock.method(globalThis, 'setTimeout', (callback, _delay, ...args) => timer(callback, 0, ...args)); }
for (const kind of ['browser', 'node']) {
  test(`${kind}: native error status and recovery details survive a successful outcome transport`, async t => {
    fastTimers(t);
    for (const status of [403, 409, 502]) {
      const value = { error: { code: 'backend_failure', message: 'Rejected by repository.', details: { uncertain: true, operationId: randomUUID(), stoppedRequestId: randomUUID(), repository: { status: 500, method: 'POST', error: 'unclassified' } } } };
      const bytes = Buffer.from(' ' + JSON.stringify(value) + '\n');
      const f = await fixture(kind, id => web(envelope(id, bytes, status), 200, { 'Content-Type': TYPE }));
      if (kind === 'browser') await assert.rejects(f.run(), error => { assert.equal(error.status, status); assert.equal(error.code, value.error.code); assert.deepEqual(error.details, value.error.details); return true; });
      else { const result = await f.run(); assert.equal(result.status, status); assert.deepEqual(result.body, bytes); assert.deepEqual(result.value, value); }
      assert.equal(f.calls.length, 2); assert.equal(f.calls.filter(call => call.init.method === 'POST').length, 1);
    }
  });

  test(`${kind}: outcomes preserve binary bytes, direct owned reads and download manifests`, async t => {
    fastTimers(t);
    for (const direct of [false, true]) {
      const bytes = Buffer.from([0, 255, 17, 128, 9]);
      const f = await fixture(kind, id => web(envelope(id, bytes, 200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="a.zip"' }), 200, { 'Content-Type': TYPE }), direct);
      const result = await f.run(); assert.equal(result.status, 200);
      assert.deepEqual(kind === 'browser' ? Buffer.from(await result.arrayBuffer()) : result.body, bytes);
    }
    const bytes = Buffer.from('exact export'), downloadId = randomUUID(), sha = createHash('sha256').update(bytes).digest('hex');
    const manifest = { download: { id: downloadId, size: bytes.length, sha256: sha, chunkSize: 2 * 1024 * 1024, chunks: 1, status: 200, contentType: 'application/zip' } };
    const f = await fixture(kind, (id, count) => count === 2 ? web(envelope(id, JSON.stringify(manifest)), 200, { 'Content-Type': TYPE }) : new Response(bytes, { headers: { 'X-Content-SHA256': sha } }));
    const result = await f.run();
    assert.deepEqual(kind === 'browser' ? Buffer.from(await result.arrayBuffer()) : result.body, bytes);
  });

  test(`${kind}: a partial apply receipt remains the exact terminal result`, async t => {
    fastTimers(t);
    const receipt = { ok: false, completed: [{ result: { id: 42, revision: 'original' } }], notApplied: [{ index: 1 }], uncertainTargets: [43], retrySamePlan: true, error: { code: 'backend_failure', message: 'Partial application.' } };
    const bytes = Buffer.from(JSON.stringify(receipt));
    const f = await fixture(kind, id => web(envelope(id, bytes, 502), 200, { 'Content-Type': TYPE }), false, true);
    if (kind === 'browser') await assert.rejects(f.run(), error => { assert.equal(error.status, 502); assert.deepEqual(error.applyResult, receipt); return true; });
    else { const result = await f.run(); assert.equal(result.status, 502); assert.deepEqual(result.body, bytes); assert.deepEqual(result.value, receipt); }
    assert.equal(f.calls.length, 2);
  });

  test(`${kind}: an unwrapped terminal provider-shaped error is never polled again`, async t => {
    fastTimers(t);
    const value = { cloudflare_error: true, status: 502, error_code: 502, type: 'https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/' };
    const f = await fixture(kind, id => web(envelope(id, JSON.stringify(value), 502), 200, { 'Content-Type': TYPE }));
    if (kind === 'browser') await assert.rejects(f.run(), error => error.status === 502 && error.code === 'native_gateway_upstream_error');
    else { const result = await f.run(); assert.equal(result.status, 502); assert.deepEqual(result.value, value); }
    assert.equal(f.calls.length, 2);
  });

  test(`${kind}: the maximum decoded result remains byte-exact and bounded`, async t => {
    fastTimers(t);
    const bytes = Buffer.alloc(4 * 1024 * 1024, 97), f = await fixture(kind, id => web(envelope(id, bytes, 200, { 'content-type': 'application/zip' }), 200, { 'Content-Type': TYPE }));
    const result = await f.run(); assert.deepEqual(kind === 'browser' ? Buffer.from(await result.arrayBuffer()) : result.body, bytes);
  });

  test(`${kind}: empty no-content outcomes restore their original status`, async t => {
    fastTimers(t);
    for (const status of [204, 205]) {
      const f = await fixture(kind, id => web(envelope(id, '', status), 200, { 'Content-Type': TYPE }));
      const result = await f.run(); assert.equal(result.status, status);
      assert.equal(kind === 'browser' ? (await result.arrayBuffer()).byteLength : result.body.length, 0);
    }
  });

  test(`${kind}: malformed or oversized envelopes fail closed with the exact saved job references`, async t => {
    fastTimers(t);
    const corruptions = [
      value => ({ ...value, jobId: randomUUID() }), value => ({ ...value, protocol: 'future-version' }), value => ({ ...value, status: 600 }),
      value => ({ ...value, bodyBase64: '!!!!' }), value => ({ ...value, bodyBase64: 'AB==' }), value => ({ ...value, bodyBase64: 'A'.repeat(5592412) }),
      value => ({ ...value, headers: { authorization: 'secret' } }), value => ({ ...value, headers: { 'content-type': 'x'.repeat(2049) } }),
      value => ({ ...value, headers: { 'content-type': 'a\r\nb' } }), value => ({ ...value, extra: true }), value => ({ ...value, status: 204, bodyBase64: 'YQ==' }),
      value => ({ ...value, headers: Object.fromEntries(['content-type', 'content-disposition', 'retry-after', 'x-skipped-images', 'x-timeline-skipped-covers'].map(name => [name, 'x'.repeat(2048)])) }),
    ];
    for (const corrupt of corruptions) {
      const f = await fixture(kind, id => web(corrupt(envelope(id, '{}')), 200, { 'Content-Type': TYPE }));
      await assert.rejects(f.run(), error => {
        assert.equal(error.code, 'native_job_result_invalid'); assert.equal(error.jobId, f.jobId); assert.equal(error.recoverable, true);
        assert.equal(error.details.uncertain, true); assert.equal(error.details.operationId, f.operationId); assert.equal(error.details.stoppedRequestId, f.stoppedRequestId); return true;
      });
      assert.equal(f.calls.length, 2);
    }
  });

  test(`${kind}: HTTP200 gateway pages and wrongly typed envelopes cannot become publication success`, async t => {
    fastTimers(t);
    for (const terminal of [() => new Response('<html>Bad gateway</html>', { headers: { 'Content-Type': 'text/html' } }),
      id => web(envelope(id, '{}')), () => web({ cloudflare_error: true, status: 502 })]) {
      const f = await fixture(kind, terminal);
      await assert.rejects(f.run(), error => error.code === 'native_job_result_invalid' && error.jobId === f.jobId && error.recoverable === true);
      assert.equal(f.calls.length, 2);
    }
  });

  test(`${kind}: truncated or wrongly transported envelope JSON retains the saved operation references`, async t => {
    fastTimers(t);
    for (const terminal of [() => new Response('{broken', { headers: { 'Content-Type': TYPE } }),
      id => web(envelope(id, '{}'), 503, { 'Content-Type': TYPE }),
      () => new Response(' '.repeat(5_750_001), { headers: { 'Content-Type': TYPE } })]) {
      const f = await fixture(kind, terminal);
      await assert.rejects(f.run(), error => error.code === 'native_job_result_invalid' && error.jobId === f.jobId && error.details.operationId === f.operationId && error.details.stoppedRequestId === f.stoppedRequestId);
      assert.equal(f.calls.length, 2);
    }
  });
}
