'use strict';
const local = require('./m0-local-api.cjs');

async function authenticate(role) {
  if (!['editor', 'reader'].includes(role)) throw new Error('Expected a local test role.');
  const account = local.readAccounts()[role];
  const response = await local.request(local.AUTHORITY + '/api/auth/login', {
    method: 'POST',
    body: { loginName: account.loginUsername, password: account.password, siteUrl: 'https://localhost:8080' }
  });
  const token = response.value?.accessToken;
  if (response.status !== 200 || !token) throw new Error(`Local SNAuth login failed for ${role} (HTTP ${response.status}).`);
  const current = await local.api('/Root', { operation: 'GetCurrentUser', account: { token } });
  if (current.Id !== account.id) throw new Error('SNAuth repository identity mismatch.');
  return { role, id: current.Id, token };
}
module.exports = { authenticate };
if (require.main === module) (async () => {
  for (const role of ['reader', 'editor']) {
    const { id } = await authenticate(role);
    console.log(JSON.stringify({ role, id, auth: 'SNAuth', repositoryIdentity: true }));
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
