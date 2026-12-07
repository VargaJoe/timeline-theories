import fs from 'node:fs';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { NAME_INVENTORY_FIELDS, digest, migrationManifest } from './lib/content-name-migration.mjs';

/** Native metadata GET only. No application deployment or write is required. */
export async function inventoryContentNames({config,credential,backendAuth='ApiKey',send}){
  const origin=new URL(config.repository);
  if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash||!['ApiKey','Bearer'].includes(backendAuth)||typeof credential!=='string'||!credential)throw new Error('Invalid native inventory binding.');
  if(typeof config.project!=='string'||!config.project.startsWith('/Root/Content/')||config.project.endsWith('/')||config.project.split('/').some(part=>part==='.'||part==='..')||/[\x00-\x1f"\\]/.test(config.project))throw new Error('Invalid project inventory scope.');
  const ca=config.caFile?fs.readFileSync(config.caFile):undefined,requests=[];
  const request=send??(url=>new Promise((resolve,reject)=>{
    const req=https.get(url,{ca,headers:{Accept:'application/json',...(backendAuth==='ApiKey'?{ApiKey:credential}:{Authorization:'Bearer '+credential})}},res=>{
      const chunks=[];let bytes=0;
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>16*1024*1024)req.destroy(new Error('Inventory response exceeds 16MiB.'));else chunks.push(chunk);});
      res.on('end',()=>{if(res.statusCode!==200)return reject(new Error('Inventory GET returned HTTP '+res.statusCode));try{resolve(JSON.parse(Buffer.concat(chunks).toString()));}catch{reject(new Error('Invalid inventory JSON.'));}});
      res.on('error',()=>reject(new Error('Inventory response interrupted.')));
    });req.setTimeout(60000,()=>req.destroy(new Error('Inventory GET timed out.')));req.on('error',()=>reject(new Error('Inventory GET connection failed.')));
  }));
  const get=async(path,query)=>{const url=new URL('/OData.svc'+path,origin);url.search=new URLSearchParams(query);requests.push({method:'GET',path:url.pathname,query,at:new Date().toISOString()});return (await request(url)).d;};
  const actor=await get("/('Root')/GetCurrentUser",{'$select':'Id',metadata:'no'});
  if(!Number.isSafeInteger(actor?.Id)||actor.Id<1)throw new Error('Native inventory identity is unavailable.');
  let total;const rows=[];
  for(let offset=0;total===undefined||offset<total;offset+=100){
    if(offset>=10000)throw new Error('Inventory exceeds the migration limit.');
    const page=await get('/Root/Content',{query:'+InTree:'+JSON.stringify(config.project)+' .AUTOFILTERS:OFF .LIFESPAN:OFF','$select':['Id','ParentId','Name','Path','Type','NodeGuidText','ModificationDate',...NAME_INVENTORY_FIELDS].join(','),'$expand':'MediaItem','$orderby':'Id','$top':'100','$skip':String(offset),'$inlinecount':'allpages',metadata:'no'});
    const count=Number(page?.__count);
    if(!Array.isArray(page?.results)||!Number.isSafeInteger(count)||count<1||count>10000||total!==undefined&&count!==total||page.results.length!==Math.min(100,count-offset))throw new Error('Incomplete or changing inventory.');
    total=count;rows.push(...page.results);
  }
  const result={version:1,scope:config.project,total,readerId:actor.Id,at:new Date().toISOString(),repositoryWrites:0,hasPermissionRequests:0,requests,rows,inventorySha256:digest(rows)};
  // Verify full parent/path/ID consistency and normalization collisions before saving.
  migrationManifest(result,config);return result;
}
async function main(){
  const flags={},args=process.argv.slice(2);for(let i=0;i<args.length;i+=2){if(!args[i]?.startsWith('--')||!args[i+1])throw new Error('Use --config --native-token-file --backend-auth ApiKey|Bearer --out.');flags[args[i].slice(2)]=args[i+1];}
  const config=JSON.parse(fs.readFileSync(flags.config,'utf8')),raw=fs.readFileSync(flags['native-token-file'],'utf8').trim(),credential=raw.startsWith('{')?JSON.parse(raw).token:raw;
  const value=await inventoryContentNames({config,credential,backendAuth:flags['backend-auth']});
  fs.writeFileSync(flags.out,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log(JSON.stringify({total:value.total,readerId:value.readerId,inventorySha256:value.inventorySha256,repositoryWrites:0,output:flags.out}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(()=>{console.error('Native CMS inventory failed. Check the private configuration/credential file; no repository write was sent.');process.exitCode=1;});
