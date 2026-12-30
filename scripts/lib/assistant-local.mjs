import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { startLocalBlobs } from './netlify-blobs-local.mjs';
import { loadConfig } from '../../client/api/config.mjs';
import { createFunctionApp } from '../../client/api/function.mjs';
import { channel } from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';

// Run the real request and background handlers with an isolated local blob store.
// Only the test process and the loopback transport are instrumented.
export async function localHandlers(directory, certificateDirectory) {
  const config = loadConfig({ local: true });
  const blobs = await startLocalBlobs({ directory });
  const counts = { http: 0, repository: {} };
  const calls = new AsyncLocalStorage();
  const events = channel('http.client.request.start');
  const log = path.join(directory, '..', 'repository.jsonl');
  const outgoing = ({ request }) => {
    const current = calls.getStore();
    if (!current || request.getHeader('host') !== new URL(config.repositoryUrl).host) return;
    const method = request.method;
    counts.repository[method] = (counts.repository[method] || 0) + 1;
    const target = new URL(request.path, config.repositoryUrl);
    const query = [...target.searchParams].filter(([key]) =>
      ['query', 'metadata', '$inlinecount', '$select', '$expand', '$orderby', '$skip', '$top', '$filter', 'contentTypeName', 'version', 'permissions'].includes(key));
    fs.appendFileSync(log, JSON.stringify({ ...current, method, path: target.pathname, query }) + '\n');
  };
  events.subscribe(outgoing);
  const app = createFunctionApp({ ...config, blobOptions: blobs.blobOptions }, {
    invoke: async (url, headers, body) => {
      const job = new Request(url, { method: 'POST', headers, body });
      const response = await app.handleBackgroundRequest(job);
      if (response.status !== 204) throw new Error('Background dispatch failed.');
    },
  });
  const server = https.createServer({
    cert: fs.readFileSync(path.join(certificateDirectory, 'localhost.pem')),
    key: fs.readFileSync(path.join(certificateDirectory, 'localhost.key')),
  }, async (req, res) => {
    try {
      const call = ++counts.http;
      const start = performance.now();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = new Request(config.frontendOrigin + req.url, {
        method: req.method, headers: req.headers, ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const route = req.method + ' ' + new URL(input.url).pathname.replace(/\b[\da-f-]{36}\b/g, ':id');
      const response = await calls.run({ call, route }, () => app.handleRequest(input));
      fs.appendFileSync(path.join(directory, '..', 'requests.jsonl'), JSON.stringify({
        call, route, status: response.status, ms: Math.round(performance.now() - start),
      }) + '\n');
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  return {
    counts, baseUrl: 'https://localhost:' + server.address().port + '/api/v1',
    async close() {
      server.close();
      server.closeAllConnections();
      await blobs.close();
      events.unsubscribe(outgoing);
    },
  };
}
