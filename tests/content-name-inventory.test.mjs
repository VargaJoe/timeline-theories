import test from 'node:test';
import assert from 'node:assert/strict';
import {inventoryContentNames} from '../scripts/inventory-content-names.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
const config={baseUrl:'https://app.test/api/v1',repository:'https://repo.test',authority:'https://auth.test',project:'/Root/Content/project'};
const rows=[{Id:1,ParentId:99,Type:'Workspace',Name:'project',Path:config.project},{Id:2,ParentId:1,Type:'Folder',Name:'Timelines',Path:config.project+'/Timelines'},{Id:3,ParentId:2,Type:'Timeline',Name:'Old Name',Path:config.project+'/Timelines/Old Name',DisplayName:'Keep title'}];
test('inventory uses metadata GET paths only, keeps actual actor and complete parent tree',async()=>{
  const calls=[];
  const value=await inventoryContentNames({config,credential:'never-print-this',send:async url=>{calls.push(url);return {d:url.pathname.endsWith('/GetCurrentUser')?{Id:42}:{__count:3,results:rows}};}});
  assert.equal(value.total,3);assert.equal(value.readerId,42);assert.equal(value.repositoryWrites,0);
  assert.equal(calls.length,2);assert.ok(calls.every(url=>url.origin==='https://repo.test'&&!/HasPermission/.test(url.pathname)));
  assert.ok(calls[1].searchParams.get('$select').includes('DisplayName'));
  assert.doesNotMatch(JSON.stringify(value),/never-print-this/);
});
test('inventory refuses missing page rows, duplicate IDs and invalid project before writing',async()=>{
  const send=async url=>({d:url.pathname.endsWith('/GetCurrentUser')?{Id:42}:{__count:3,results:rows.slice(0,2)}});
  await assert.rejects(inventoryContentNames({config,credential:'x',send}),/Incomplete/);
  await assert.rejects(inventoryContentNames({config:{...config,project:'/Root'},credential:'x',send:()=>{throw new Error('must not fetch');}}),/scope/);
  const dup=rows.map(row=>({...row,Id:1}));
  await assert.rejects(inventoryContentNames({config,credential:'x',send:async url=>({d:url.pathname.endsWith('/GetCurrentUser')?{Id:42}:{__count:3,results:dup}})}),/Duplicate/);
});

test('inventory CLI never prints malformed native credential input in parser errors',t=>{
 const dir=fs.mkdtempSync(path.resolve('.inventory-cli-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const cf=path.join(dir,'config.json'),token=path.join(dir,'credential.json');fs.writeFileSync(cf,JSON.stringify(config));fs.writeFileSync(token,'{"token":private-review-marker}');const r=spawnSync(process.execPath,['scripts/inventory-content-names.mjs','--config',cf,'--native-token-file',token,'--backend-auth','ApiKey','--out',path.join(dir,'out.json')],{encoding:'utf8'});assert.equal(r.status,1);assert.doesNotMatch(r.stdout+r.stderr,/private-review-marker|Unexpected token/);assert.match(r.stderr,/no repository write was sent/);
});
