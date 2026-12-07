import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Coordinator} from '../../client/api/coordinator.mjs';
import {appBinding,assertUuid} from '../../client/api/store.mjs';
import {scopesConflict,validateScope} from '../../client/api/mutation-scopes.mjs';
import {sameCmsValue} from './native-cms-client.mjs';
import {saveNativeAudit} from './native-cms-name-migration.mjs';

const check=(condition,message)=>{if(!condition)throw new Error(message);};
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));

/** Official site-wide coordinator only. Credentials are supplied by the own
 * operator environment/configuration, never read from a browser. Pending
 * payload/before_state strings are not decoded or copied to the audit. */
export function createGuard(config,{coordinator=new Coordinator(config)}={}){
 return {async begin({manifest,scope,actor,runId,auditDir}){
  check(config.repositoryUrl===manifest.binding.repository&&config.projectRoot===manifest.binding.project,'Shared guard repository/project differs from native CMS.');
  check(typeof config.authority==='string'&&config.authority===manifest.binding.authority,'Shared guard authority differs from approved binding.');
  assertUuid(runId,'Migration run');scope=validateScope(scope);
  const file=path.join(auditDir,'shared-write-request.json'),ownerFile=path.join(auditDir,'shared-write-owner.json');
  if(!fs.existsSync(file))saveNativeAudit(file,{requestId:randomUUID(),identity:actor.id,principal:'cms-migration:'+actor.id+':'+runId,scope,binding:appBinding(config),manifestSha256:manifest.sha256});
  const saved=read(file);assertUuid(saved.requestId,'Shared write request');
  check(saved.identity===actor.id&&saved.principal==='cms-migration:'+actor.id+':'+runId&&saved.binding===appBinding(config)&&saved.manifestSha256===manifest.sha256&&sameCmsValue(saved.scope,scope),'Saved shared writer request binding differs.');
  const pending=async()=>{
   for(const row of await coordinator.store.pendingMutations()){
    // Missing historical scope stays fail closed, without parsing private
    // application mutation bodies or impersonating their original account.
    let other;try{other=validateScope(row.scope);}catch{throw new Error('Pending application write has no supported persisted scope; recover it through its original account/plan.');}
    if(scopesConflict(scope,other))throw new Error('An overlapping pending application write needs its original recovery; no CMS PATCH was authorized.');
   }
  };
  await pending();
  let owner,newlyAcquired=false;
  if(fs.existsSync(ownerFile))owner=read(ownerFile);
  else{
   const record=await coordinator.record(),held=record&&coordinator.owners(record.data)[saved.requestId];
   if(held)owner=held;
   else{
    // Never replay an acquire with the same registered UUID, and never replace
    // a lost acquire by a fresh UUID. Its exact record needs inspection.
    check(!await coordinator.store.read('writer-requests/'+saved.requestId),'Saved acquire was registered without a confirmed lease; inspect that exact request.');
    owner=await coordinator.acquire({requestId:saved.requestId,identity:saved.identity,principal:saved.principal,scope});
    newlyAcquired=true;
   }
   saveNativeAudit(ownerFile,owner);
  }
  check(owner.requestId===saved.requestId&&owner.identity===saved.identity&&owner.principal===saved.principal&&sameCmsValue(owner.scope,scope),'Saved shared writer owner binding differs.');
  await coordinator.assertHeld(owner);
  try{await pending();}catch(error){if(newlyAcquired)await coordinator.releaseOwned(owner);throw error;}
  return {async assert(){await coordinator.assertHeld(owner);await pending();},async release(){await coordinator.releaseOwned(owner);}};
 }};
}
