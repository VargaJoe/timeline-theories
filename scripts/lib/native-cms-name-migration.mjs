import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {validateManifest,digest} from './content-name-migration.mjs';
import {assertNativeRename,sameCmsValue} from './native-cms-client.mjs';
import {validateScope} from '../../client/api/mutation-scopes.mjs';

const check=(condition,message)=>{if(!condition)throw new Error(message);};
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
export function saveNativeAudit(file,value){const fd=fs.openSync(file,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
const original=(manifest,id)=>manifest.baseline.find(row=>row.id===id);
const stepPath=change=>change.oldPath.slice(0,-change.oldName.length)+change.newName;
const namesKey=name=>name.normalize('NFC').toLowerCase();
export function cmsMigrationScope(manifest){
 validateManifest(manifest);const resources=[];
 for(const row of manifest.pathMap)resources.push({key:'node:'+row.id,mode:'write'},{key:'subtree:'+row.id,mode:'write'});
 for(const row of manifest.changes){resources.push({key:'subtree:'+row.parentId,mode:'read'},{key:'namespace:project',mode:'read'},{key:'namespace:'+row.parentId,mode:'read'},{key:'children:'+row.parentId,mode:'change'});for(const name of [row.oldName,row.newName]){const resource={key:'name:'+row.parentId+':'+namesKey(name),mode:'write'};try{validateScope({version:2,resources:[resource]});resources.push(resource);}catch{resources.push({key:'namespace:'+row.parentId,mode:'write'});}}}
 return validateScope({version:2,resources});
}
function assertBaseline(before,row,change){
 check(before.data.Id===row.id&&before.data.ParentId===row.parentId&&before.data.Type===row.type&&before.data.Name===row.name&&before.data.Path===row.path&&before.data.NodeGuidText===row.nodeGuid,'CMS snapshot differs from approved identity: '+row.id);
 if(change?.modificationDate)check(before.data.ModificationDate===change.modificationDate,'CMS target changed since inventory: '+row.id);
 for(const [field,value]of Object.entries(row.contentGuard))check(sameCmsValue(before.content[field]??null,value??null),'CMS content changed since inventory: '+row.id+' '+field);
}

/** Prepare is GET-only. Native writes recheck these exact snapshots under the
 * application's existing overlapping-write coordination; no deploy is needed. */
export async function prepareNativeMigration({manifest,cms,auditDir,onProgress=()=>{}}){
 validateManifest(manifest);check(cms.repository===manifest.binding.repository&&cms.project===manifest.binding.project,'Native CMS binding differs from manifest.');
 const actor=await cms.identity(),dir=path.resolve(auditDir);check(!fs.existsSync(dir),'Preserve existing native audit; use its resume flow.');fs.mkdirSync(dir,{recursive:false});
 saveNativeAudit(path.join(dir,'manifest.json'),manifest);saveNativeAudit(path.join(dir,'run.json'),{id:randomUUID(),manifestSha256:manifest.sha256,actor,preparedAt:new Date().toISOString(),mode:'direct native CMS; preparation GET-only'});fs.mkdirSync(path.join(dir,'before'));fs.mkdirSync(path.join(dir,'steps'));
 let index=0,finished=0;const failures=[];
 await Promise.all(Array.from({length:Math.min(4,manifest.pathMap.length)},async()=>{while(index<manifest.pathMap.length&&!failures.length){const item=manifest.pathMap[index++];try{const before=await cms.snapshot(item.id,item.type);assertBaseline(before,original(manifest,item.id),manifest.changes.find(row=>row.id===item.id));saveNativeAudit(path.join(dir,'before',item.id+'.json'),before);finished++;if(finished%50===0||finished===manifest.pathMap.length)onProgress({prepared:finished,total:manifest.pathMap.length,repositoryWrites:0});}catch(error){failures.push({id:item.id,message:error.message});}}}));
 if(failures.length){saveNativeAudit(path.join(dir,'preparation-failure.json'),{failures,prepared:finished,repositoryWrites:0});throw new Error('Native CMS preparation stopped at '+failures[0].id+': '+failures[0].message);}
 saveNativeAudit(path.join(dir,'prepared.json'),{prepared:finished,manifestSha256:manifest.sha256,actorId:actor.id,repositoryWrites:0});return{prepared:finished,repositoryWrites:0,auditDir:dir};
}

/** Guard must acquire the existing shared coordinator and check pending
 * boundaries. It persists its exact own lease; it never edits foreign state.
 * An intent is dispatched at most once. Resume only reads uncertain outcomes. */
export async function applyNativeMigration({manifest,cms,auditDir,guard,approveSha256,onProgress=()=>{}}){
 validateManifest(manifest);check(approveSha256===manifest.sha256,'Explicit approval must match the reviewed native manifest hash.');
 check(cms.repository===manifest.binding.repository&&cms.project===manifest.binding.project,'Native CMS binding differs from manifest.');
 const dir=path.resolve(auditDir),run=read(path.join(dir,'run.json')),prepared=read(path.join(dir,'prepared.json')),saved=read(path.join(dir,'manifest.json'));
 check(sameCmsValue(saved,manifest)&&run.manifestSha256===manifest.sha256&&prepared.manifestSha256===manifest.sha256&&prepared.prepared===manifest.pathMap.length,'Native preparation binding mismatch.');
 const actor=await cms.identity();check(actor.id===run.actor.id,'Native CMS account changed after preparation.');
 check(guard&&typeof guard.begin==='function','A real shared-write guard is required; native migration cannot bypass application writes.');
 const scope=cmsMigrationScope(manifest),lease=await guard.begin({manifest,scope,actor,runId:run.id,auditDir:dir});
 check(typeof lease.assert==='function'&&typeof lease.release==='function','Invalid shared-write guard.');
 const outstanding=new Set(manifest.changes.filter(change=>fs.existsSync(path.join(dir,'steps',String(change.id),'intent.json'))).map(change=>change.id));let uncertain=outstanding.size>0;const completed=[];
 try{
  await lease.assert();
  // The shared lease excludes application writes only. Native CMS operators
  // remain outside that protocol; verify fresh subtree membership as well.
  if(cms.inventory){const current=await cms.inventory(),rows=new Map(current.map(row=>[row.Id,row])),affected=new Set(manifest.pathMap.map(row=>row.id));for(const row of manifest.baseline.filter(row=>affected.has(row.id))){const now=rows.get(row.id);check(now&&now.ParentId===row.parentId&&now.Type===row.type&&now.NodeGuidText===row.nodeGuid,'CMS subtree membership changed before dispatch: '+row.id);}for(const row of current){let parent=row,seen=new Set();while(parent&&!seen.has(parent.Id)){seen.add(parent.Id);if(affected.has(parent.Id)){check(affected.has(row.Id),'New descendant is outside the approved CMS audit: '+row.Id);break;}parent=rows.get(parent.ParentId);}}}
  for(const change of manifest.changes){
   const step=path.join(dir,'steps',String(change.id));if(!fs.existsSync(step))fs.mkdirSync(step);const file=name=>path.join(step,name+'.json'),before=read(path.join(dir,'before',change.id+'.json'));
   assertBaseline(before,original(manifest,change.id),change);await lease.assert();
   // A previous intent may still have an unknown native outcome. A damaged
   // local receipt must never authorize releasing that original lease.
   if(fs.existsSync(file('intent')))uncertain=true;
   if(fs.existsSync(file('verified'))){const verified=read(file('verified')),intent=read(file('intent')),after=read(file('after')),ack=read(file('ack'));check(intent.runId===run.id&&intent.manifestSha256===manifest.sha256&&intent.targetId===change.id&&intent.nodeGuid===change.nodeGuid&&intent.beforeSha256===digest(before)&&intent.method==='PATCH'&&intent.path==='/OData.svc/content('+change.id+')'&&sameCmsValue(intent.body,{Name:change.newName}),'Saved native intent differs from the approved rename.');check(ack.status>=200&&ack.status<300&&verified.manifestSha256===manifest.sha256&&verified.id===change.id&&verified.requestId===intent.requestId&&verified.nodeGuid===change.nodeGuid&&verified.oldName===change.oldName&&verified.oldPath===change.oldPath&&verified.newName===change.newName&&verified.newPath===stepPath(change)&&verified.beforeSha256===digest(before)&&verified.afterSha256===digest(after),'Saved native receipt binding mismatch.');assertNativeRename(before,after,{name:change.newName,path:stepPath(change)});completed.push(verified);outstanding.delete(change.id);uncertain=outstanding.size>0;continue;}
   const expected={name:change.newName,path:stepPath(change)};
   if(!fs.existsSync(file('intent'))){
    const current=await cms.snapshot(change.id,change.type);check(sameCmsValue(before,current),'Native target/ACL/binary changed before dispatch: '+change.id);await lease.assert();
    saveNativeAudit(file('intent'),{requestId:randomUUID(),runId:run.id,manifestSha256:manifest.sha256,targetId:change.id,nodeGuid:change.nodeGuid,beforeSha256:digest(before),method:'PATCH',path:'/OData.svc/content('+change.id+')',body:{Name:change.newName},at:new Date().toISOString()});
    outstanding.add(change.id);uncertain=true;
    try{const response=await cms.patchName(change.id,change.newName);saveNativeAudit(file('ack'),{status:response.status,at:new Date().toISOString()});}catch(error){saveNativeAudit(file('dispatch-error'),{at:new Date().toISOString(),message:error.message,serverStoppedConfirmed:false,readOnlyRecoveryRequired:true});}
   }else{
    const intent=read(file('intent'));check(intent.runId===run.id&&intent.manifestSha256===manifest.sha256&&intent.targetId===change.id&&intent.nodeGuid===change.nodeGuid&&intent.beforeSha256===digest(before)&&intent.method==='PATCH'&&intent.path==='/OData.svc/content('+change.id+')'&&sameCmsValue(intent.body,{Name:change.newName}),'Saved native intent differs from the approved rename.');uncertain=true;
   }
   // Even after a lost response, never redispatch this native intent.
   const after=await cms.snapshot(change.id,change.type);assertNativeRename(before,after,expected);await lease.assert();
   if(!fs.existsSync(file('ack'))){saveNativeAudit(file('readback-'+randomUUID()),after);throw new Error('Uncertain native request lacks terminal ACK; read-only recovery retained the original lease.');}
   const ack=read(file('ack'));check(ack.status>=200&&ack.status<300,'Native terminal ACK is invalid.');
   if(!fs.existsSync(file('after')))saveNativeAudit(file('after'),after);else check(sameCmsValue(read(file('after')),after),'Saved native after snapshot differs from fresh readback.');
   const verified={id:change.id,manifestSha256:manifest.sha256,requestId:read(file('intent')).requestId,oldName:change.oldName,newName:change.newName,oldPath:before.data.Path,newPath:after.data.Path,nodeGuid:change.nodeGuid,beforeSha256:digest(before),afterSha256:digest(read(file('after'))),acknowledged:true,confirmedBy:'native terminal ACK and GUID/content/original binary/raw ACL readback',at:new Date().toISOString()};saveNativeAudit(file('verified'),verified);completed.push(verified);outstanding.delete(change.id);uncertain=outstanding.size>0;onProgress({completed:completed.length,total:manifest.changes.length,id:change.id});
  }
  // Check implicit descendants at their final paths and compare all content,
  // references, original bytes and raw ACLs with the pre-migration snapshots.
  let verified=0;
  for(const item of manifest.pathMap){await lease.assert();const before=read(path.join(dir,'before',item.id+'.json')),after=await cms.snapshot(item.id,item.type);
   // Ancestor path metadata may change at several levels. Rewrite the entire
   // approved path map for ACL provenance, never permission values.
   const approved=new Map(manifest.pathMap.map(row=>[row.oldPath,row.newPath]));const rewrite=value=>Array.isArray(value)?value.map(rewrite):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,rewrite(item)])):typeof value==='string'?(approved.get(value)??value):value;
   assertNativeRename({...before,acl:rewrite(before.acl)},after,{name:item.newName,path:item.newPath});verified++;if(verified%50===0||verified===manifest.pathMap.length)onProgress({verified,total:manifest.pathMap.length});
  }
  const result={completed:completed.length,verifiedPaths:verified,manifestSha256:manifest.sha256,actorId:actor.id,at:new Date().toISOString()};if(!fs.existsSync(path.join(dir,'completed.json')))saveNativeAudit(path.join(dir,'completed.json'),result);await lease.release();return result;
 }catch(error){
  saveNativeAudit(path.join(dir,'failure-'+Date.now()+'-'+randomUUID()+'.json'),{message:error.message,uncertain,ownLeaseRetained:uncertain,serverStoppedConfirmed:false,at:new Date().toISOString()});
  if(!uncertain)await lease.release();throw error;
 }
}
