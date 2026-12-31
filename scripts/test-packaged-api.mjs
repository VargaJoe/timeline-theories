import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const client = fileURLToPath(new URL('../client/', import.meta.url));
const clientRequire = createRequire(join(client, 'package.json'));
const { zipFunction } = await import(pathToFileURL(clientRequire.resolve('@netlify/zip-it-and-ship-it')));

// Evaluate inside each package so missing dependencies cannot resolve from the checkout.
const probe = `
  import assert from 'node:assert/strict';
  import { setEnvironmentContext } from '@netlify/blobs';

  globalThis.fetch = () => assert.fail('Unexpected network request');
  setEnvironmentContext({ siteID: 'fixture', token: 'fixture', apiURL: 'http://127.0.0.1:1' });
  const name = process.argv[1];
  const { default: handler } = await import('./netlify/functions/' + name + '.mjs');
  assert.equal(typeof handler, 'function');

  async function request(path, method, status) {
    const response = await handler(new Request('https://ui.example' + path, { method }), {});
    assert.equal(response.status, status, method + ' ' + path + ' returned ' + response.status);
    console.log(name, method, path, status);
    return response;
  }

  if (name === 'native-api') {
    const capabilities = await request('/api/v1/capabilities', 'GET', 200);
    assert.equal((await capabilities.json()).edits.reviewedEntries, true);
    const openapi = await request('/api/v1/openapi.json', 'GET', 200);
    assert.ok((await openapi.json()).paths['/capabilities'].get);
  } else {
    await request('/.netlify/functions/native-api-background', 'OPTIONS', 204);
  }
`;

const destination = await mkdtemp(join(tmpdir(), 'timeline-packaged-api-'));
try {
  for (const name of ['native-api', 'native-api-background']) {
    const bundle = await zipFunction(join(client, 'netlify/functions', name + '.mjs'), destination, {
      basePath: client,
      archiveFormat: 'none',
      config: { '*': { nodeBundler: 'esbuild' } },
    });
    console.log(name, 'packaged with', bundle.bundler);
    execFileSync(process.execPath, ['--no-experimental-detect-module', '--input-type=module', '--eval', probe, name], {
      cwd: bundle.path,
      stdio: 'inherit',
      env: {
        TIMELINE_AUTHORITY: 'https://auth.example',
        TIMELINE_REPOSITORY_URL: 'https://test.example',
        TIMELINE_PROJECT_ROOT: '/Root/Content/timelines',
        TIMELINE_FRONTEND_ORIGIN: 'https://ui.example',
      },
    });
  }
} finally {
  await rm(destination, { recursive: true, force: true });
}
