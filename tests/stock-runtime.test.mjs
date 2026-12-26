import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('local repository and SNAuth use pinned upstream images with no extension build or mount', () => {
  const compose = read('deployment/docker-compose.yml');
  for (const name of ['sn-api-sql', 'sn-auth']) {
    assert.match(compose, new RegExp('image: sensenetcsp/' + name + '@sha256:[0-9a-f]{64}\\s'));
  }
  assert.match(compose, /authServerType: SNAuth/);
  assert.doesNotMatch(compose, /\.dll|\bbuild:|identityserver/i);
  assert.doesNotMatch(read('deployment/scripts/m0-runtime.ps1'), /dotnet (build|publish)|build-security/);
});

test('all timeline domain types use built-in repository handlers', () => {
  for (const name of ['Timeline', 'TimelineEntry', 'MediaItem', 'BookMediaItem']) {
    const xml = read('deployment/contenttypes/' + name + '.xml');
    const expected = name === 'Timeline' ? 'Folder' : 'GenericContent';
    assert.equal(xml.match(/<ContentType\s[^>]*\bhandler="([^"]+)"/)?.[1], 'SenseNet.ContentRepository.' + expected);
  }
});
