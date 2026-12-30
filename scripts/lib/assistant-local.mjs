import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { startLocalBlobs } from './netlify-blobs-local.mjs';
import { loadConfig } from '../../client/api/config.mjs';
import { createFunctionApp } from '../../client/api/function.mjs';
import { StockRepository } from '../../client/api/stock-repository.mjs';

// Run the real request and background handlers with an isolated local blob store.
// Only the test process and the loopback transport are instrumented.
export async function localHandlers(directory, certificateDirectory) {
  const config = loadConfig({ local: true });
  const blobs = await startLocalBlobs({ directory });
  const counts = { http: 0, repository: {} };
  const request = StockRepository.prototype.request;
  StockRepository.prototype.request = function (url, options) {
    const method = options?.method || 'GET';
    counts.repository[method] = (counts.repository[method] || 0) + 1;
    return request.call(this, url, options);
  };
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
      counts.http++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = new Request(config.frontendOrigin + req.url, {
        method: req.method, headers: req.headers, ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const response = await app.handleRequest(input);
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
      StockRepository.prototype.request = request;
    },
  };
}
