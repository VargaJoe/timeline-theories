import { Repository } from './repository.mjs';
import { filters, sdkPath, snClient } from './sn-client.mjs';
import { DomainError } from '../domain/content.mjs';
import { DEFAULT_MEDIA_SOURCES, MEDIA_SOURCES } from '../domain/media-sources.mjs';
const defaults={omdb:'/(structure)/apikeys/omdb',tmdb:'/(structure)/apikeys/tmdb',trakt:'/(structure)/apikeys/trakt'};
export function configuredKeyPaths(env=process.env) {
  const paths={};
  for(const name of Object.keys(defaults)) {
    const value=env['VITE_'+name.toUpperCase()+'_KEY_PATH'] || defaults[name];
    if(typeof value!=='string'||!value.startsWith('/(structure)/apikeys/')||value.split('/').some(s=>s==='.'||s==='..')||/[\\?#%\x00-\x1f]/.test(value))throw new DomainError('invalid_configuration','Provider key paths must stay inside the configured project key store.',503);
    paths[name]=value;
  }
  return paths;
}
export async function resolveProviderKeys(context,config,operation,input,beforeFetch,env=process.env) {
  if(operation.startsWith('books.'))return {googlebooks:env.GOOGLE_BOOKS_API_KEY};
  const keys={};
  const names=operation==='trakt.list'?['trakt']:input.preferredSources ?? DEFAULT_MEDIA_SOURCES;
  if(!Array.isArray(names)||names.some(name=>typeof name!=='string'||!MEDIA_SOURCES.includes(name)))throw new DomainError('invalid_provider_input','Unsupported metadata provider preference.');
  const publicFallback = names.includes('wikidata') || names.includes('tvmaze');
  const source=config.providerKeySource;
  const repo=source?new Repository({...config,repositoryUrl:source.repositoryUrl,projectRoot:source.projectRoot,ca:undefined,readOnly:true},source.credential):context.repo;
  const root=source?.projectRoot||config.projectRoot;
  const pending = new Map();
  for(const name of new Set(names)) {
    if (!Object.hasOwn(defaults, name)) continue;
    keys[name] ||= env[name.toUpperCase()+'_API_KEY'];
    if(keys[name])continue;
    const target=root+config.providerKeyPaths[name];
    if (operation === 'media.lookup') {
      pending.set(name, target);
      continue;
    }
    await beforeFetch();
    // Only exact configured key nodes and ApiKey are requested. No external
    // request gets repository credentials; no response contains these values.
    try {
      await repo.assert([{target,action:'read'}]);
      const value=await repo.api(target,null,{query:{'$select':'ApiKey',metadata:'no'}});
      if(typeof value?.ApiKey==='string'&&value.ApiKey.trim()&&value.ApiKey.length<=8192)keys[name]=value.ApiKey.trim();
    } catch(error) {
      if (error.status === 404 || publicFallback && [401,403].includes(error.status)) continue;
      throw new DomainError('provider_secret_denied','The server cannot read the configured provider secret.',error.status===403||error.status===401?403:503);
    }
  }
  if (pending.size) {
    await beforeFetch();
    const requested = new Map([...pending.values()].map(path => [path.toLowerCase(), path]));
    const paths = [...requested.values()];
    try {
      const { d } = await snClient(repo).loadCollection({
        path: sdkPath(root), oDataOptions: {
          query: '+(' + paths.map(path => 'Path:' + JSON.stringify(path)).join(' ') + ')' + filters,
          select: ['Path', 'ApiKey'], metadata: 'no', top: paths.length,
        },
      });
      if (!Array.isArray(d?.results)) {
        throw new DomainError('backend_contract', 'Unexpected provider configuration response.', 502);
      }
      const byPath = new Map();
      for (const row of d.results) {
        const path = typeof row?.Path === 'string' && row.Path.toLowerCase();
        if (!requested.has(path) || byPath.has(path))
          throw new DomainError('backend_contract', 'Unexpected provider configuration path.', 502);
        byPath.set(path, row.ApiKey);
      }
      for (const [name, path] of pending) {
        const key = byPath.get(path.toLowerCase());
        if (typeof key === 'string' && key.trim() && key.length <= 8192) keys[name] = key.trim();
      }
    } catch (error) {
      if (error.status !== 404 && !(publicFallback && [401, 403].includes(error.status)))
        throw new DomainError('provider_secret_denied', 'Provider configuration unavailable.', [401, 403].includes(error.status) ? 403 : 503);
    }
  }
  return keys;
}
