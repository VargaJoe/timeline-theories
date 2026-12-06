import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import forge from '../client/node_modules/node-forge/lib/index.js';
import { StockRepository } from '../client/api/stock-repository.mjs';
import { ImageAssets } from '../client/api/image-assets.mjs';
import { DomainError } from '../client/domain/content.mjs';
import { repositoryFailureDetails } from '../client/api/repository-diagnostics.mjs';

test('real HTTPS repository errors keep bounded status/type while excluding native content and credentials', async t => {
  const keys = forge.pki.rsa.generateKeyPair(2048), cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(Date.now() - 60000); cert.validity.notAfter = new Date(Date.now() + 86400000);
  cert.setSubject([{ name: 'commonName', value: 'localhost' }]); cert.setIssuer(cert.subject.attributes);
  cert.setExtensions([{ name: 'basicConstraints', cA: true }, { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const pem = forge.pki.certificateToPem(cert), secret = 'private-native-message-and-token';
  let upstreamStatus = 400, exception = 'SenseNet.ContentRepository.ContentTypeNotAllowedException';
  const server = https.createServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert: pem }, (req, res) => {
    req.resume(); res.writeHead(upstreamStatus, { 'content-type': 'application/json', 'x-private-debug': secret });
    res.end(JSON.stringify({ error: { exceptiontype: exception, message: { value: secret }, code: secret }, secret }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const repositoryUrl = 'https://localhost:' + server.address().port;
  const repo = new StockRepository({ repositoryUrl, projectRoot: '/Root/Content/Fixture', ca: pem }, { mode: 'Bearer', value: secret });
  await assert.rejects(repo.request(repositoryUrl + '/private-path?secret=' + secret, { method: 'PATCH', body: { secret } }), error => {
    assert.equal(error.status, 502); assert.equal(error.code, 'backend_failure');
    assert.deepEqual(error.details, { repository: { status: 400, method: 'PATCH', error: 'ContentTypeNotAllowedException' } });
    assert.equal(JSON.stringify(error).includes(secret), false); assert.equal(JSON.stringify(error).includes('private-path'), false); return true;
  });
  for(const name of ['ContentNameAlreadyExistsException','NodeAlreadyExistsException']) {
    exception='SenseNet.ContentRepository.'+name;
    await assert.rejects(repo.request(repositoryUrl,{method:'POST',body:{Name:'(images)'}}),error=>{
      assert.equal(error.status,409);assert.equal(error.code,'revision_conflict');
      assert.deepEqual(error.details,{repository:{status:400,method:'POST',error:name}});
      assert.equal(JSON.stringify(error).includes(secret),false);return true;
    });
  }
  upstreamStatus = 500; exception = secret;
  await assert.rejects(repo.request(repositoryUrl), error => {
    assert.deepEqual(error.details, { repository: { status: 500, method: 'GET', error: 'unclassified' } });
    assert.equal(JSON.stringify(error).includes(secret), false); return true;
  });
  exception = 'SenseNetSecurityException';
  await assert.rejects(repo.request(repositoryUrl), error => error.status === 403 && error.details.repository.status === 500);
});

test('uncertain image failures retain only allowlisted repository diagnostics through durable result', async () => {
  const safe = { repository: { status: 400, method: 'POST', error: 'ContentTypeNotAllowedException' } };
  const images = new ImageAssets({ revisionMatches() {} });
  images.owner = async () => ({ Id: 20 }); images.assertSources = async () => {};
  images.isPublic = async () => false;
  images.ensureStorage = async (_owner, onDispatch) => { onDispatch(); throw new DomainError('backend_failure', 'The repository rejected the request.', 502, { ...safe, token: 'private' }); };
  const result = await images.write({ action: 'image-draft', targetId: 20, manifest: {} });
  assert.equal(result.uncertain, true); assert.deepEqual(result.repository, safe.repository);
  assert.deepEqual(repositoryFailureDetails(result), safe); assert.equal(JSON.stringify(result).includes('private'), false);
  assert.deepEqual(repositoryFailureDetails({ repository: { ...safe.repository, error: 'private native error' } }), {});
});
