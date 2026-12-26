import { Repository } from '@sensenet/client-core';
import { environment } from '../configuration';
export type AuthServerType = 'SNAuth' | 'IdentityServer';
export interface AuthServerSettings { type: AuthServerType; authority?: string; issuer?: string; }
export interface AuthConfig { authServerSettings: AuthServerSettings; }
// Auto profiles resolve before AppProviders mounts the editor.
export let resolvedAuthType = environment.authType;
export async function getAuthConfig(repoUrl: string): Promise<AuthConfig> {
  if (repoUrl.replace(/\/$/, '') !== environment.repositoryUrl) throw new Error('Repository/profile mismatch');
  let type = environment.authType;
  if (type === 'auto') {
    const discovery = new Repository({ repositoryUrl: environment.repositoryUrl });
    const settings = await discovery.executeAction({
      idOrPath: '/Root', name: 'GetClientRequestParameters', method: 'GET',
      body: { clientType: 'adminui' }, requestInit: { redirect: 'error' },
    });
    type = settings.authServerSettings?.type ?? settings.type;
    if (type !== 'SNAuth' && type !== 'IdentityServer') throw new Error('Unsupported authentication server type');
  }
  resolvedAuthType = type;
  // Discovery chooses only the provider; .env still owns authority and client ID.
  return { authServerSettings: { type: type as AuthServerType, authority: environment.authority } };
}
export async function detectAuthType(repoUrl: string): Promise<AuthServerType> { return (await getAuthConfig(repoUrl)).authServerSettings.type; }
