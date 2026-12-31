import { createRequire } from 'node:module';
import { DomainError, assertId } from '../domain/content.mjs';

// Use the package's CommonJS entry when module detection is disabled.
const require = createRequire(import.meta.url);
const { Repository } = require('@sensenet/client-core');

export const sdkPath = path => path.split('/').map(encodeURIComponent).join('/');
export const projection = { metadata: 'no', select: ['Id', 'ParentId', 'Name', 'Path', 'Type'] };
export const filters = ' .AUTOFILTERS:OFF .LIFESPAN:OFF';

// Keep the invocation's credential, TLS trust, deadline and origin checks in one transport.
export function snClient(repo) {
  return new Repository({ repositoryUrl: repo.config.repositoryUrl }, async request => {
    const { method } = request;
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
    const headers = body ? { 'Content-Type': request.headers.get('content-type') } : {};
    const response = await repo.request(request.url, { method, body, headers });
    return new Response(response.status === 204 ? null : response.bytes, { status: response.status,
      headers: { 'Content-Type': response.contentType || 'application/json' } });
  });
}

export async function target(client, repo, id, expectedType, extra = []) {
  const { d } = await client.load({ idOrPath: assertId(id), oDataOptions: { ...projection, select: [...projection.select, ...extra] } });
  if (d?.Id !== id) throw new DomainError('invalid_target', 'Target unavailable.', 403);
  return repo.scope(d, { expectedType });
}
