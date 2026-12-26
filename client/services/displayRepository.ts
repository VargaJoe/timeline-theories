import { Repository } from '@sensenet/client-core';
import type { Repository as SnRepository } from '@sensenet/client-core/types';
import { repositoryUrl } from '../configuration';

// The display client is never exposed to callers. Only read methods are exported.
const client = new Repository({ repositoryUrl });
const listeners = new Set<() => void>();
let epoch = 0;
export function subscribePermissions(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function invalidatePermissions() {
  epoch++;
  for (const listener of listeners) listener();
}
export const sessionToken = (): string | undefined => client.configuration.token;
export function setRepositoryAccessToken(value: string) {
  const token = value?.trim() ? value : undefined;
  if (token === sessionToken()) return;
  client.configuration.token = token;
  invalidatePermissions();
}
export function captureOperationContext() {
  const start = epoch;
  return () => { if (start !== epoch) throw new Error('Operation context changed; start again'); };
}

// Check again after SDK readiness, before the SDK attaches the bearer.
const send = client.fetch.bind(client);
client.fetch = async (input: RequestInfo, init?: RequestInit) => {
  if (typeof input !== 'string' || new URL(input).origin !== repositoryUrl || init?.method !== 'GET') {
    throw new Error('Invalid display request');
  }
  const check = captureOperationContext();
  await client.awaitReadyState();
  check();
  init.signal?.throwIfAborted();
  const response = await send(input, { ...init, redirect: 'error' }, false);
  check();
  init.signal?.throwIfAborted();
  return response;
};

export async function readRepositoryBinary(url: URL, signal: AbortSignal, accessToken?: string) {
  if (url.origin !== repositoryUrl || url.protocol !== 'https:' || url.username || url.password ||
    (accessToken || undefined) !== (client.configuration.token || undefined)) {
    throw new Error('Unexpected image origin or identity');
  }
  return client.fetch(url.href, { method: 'GET', signal, credentials: 'omit', cache: 'no-store' });
}

export const reader: Pick<SnRepository, 'load' | 'loadCollection'> = {
  async load(options) {
    const check = captureOperationContext();
    options.requestInit?.signal?.throwIfAborted();
    const response = await client.load(options);
    options.requestInit?.signal?.throwIfAborted();
    check();
    return response;
  },
  async loadCollection(options) {
    const check = captureOperationContext();
    options.requestInit?.signal?.throwIfAborted();
    const response = await client.loadCollection(options);
    options.requestInit?.signal?.throwIfAborted();
    check();
    return response;
  },
};

const backgrounds = new Map<string, Promise<string | null>>();
subscribePermissions(() => backgrounds.clear());

export function loadBackgroundImage(imagePath: string): Promise<string | null> {
  const cached = backgrounds.get(imagePath);
  if (cached) return cached;
  const pending = reader.load<{ Id: number; Name: string; Path: string; Type: string; Binary?: { __mediaresource?: { media_src?: string } } }>({ idOrPath: imagePath, oDataOptions: { select: ['Binary'], metadata: 'no' } })
    .then(({ d }) => {
      const source = d.Binary?.__mediaresource?.media_src;
      if (!source) return null;
      const url = new URL(source, repositoryUrl);
      return url.origin === repositoryUrl ? url.href : null;
    }).catch(() => null);
  backgrounds.set(imagePath, pending);
  void pending.then(url => { if (!url && backgrounds.get(imagePath) === pending) backgrounds.delete(imagePath); });
  return pending;
}
