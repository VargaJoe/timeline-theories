import https from 'node:https';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {FIELDS} from '../../client/domain/content.mjs';
import {referenceId} from './content-name-migration.mjs';

const check=(value,message)=>{if(!value)throw new Error(message);};
const validId=value=>Number.isSafeInteger(value)&&value>0;
const metadata=['Id','ParentId','Name','Path','Type','NodeGuidText','CreationDate','CreatedById','ModificationDate','ModifiedById','Version','VersionId'];
const guid=value=>typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)&&value!=='00000000-0000-0000-0000-000000000000';
export const cmsHash=value=>createHash('sha256').update(Buffer.isBuffer(value)?value:JSON.stringify(value)).digest('hex');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])):value;
export const sameCmsValue=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));

/** Fixed-origin stock CMS API only. No application write endpoint, redirect,
 * permission probe, automatic write retry, or credential-bearing log. */
export function createNativeCmsClient({repository,project,credential,backendAuth='ApiKey',caFile,onRequest}){
 const origin=new URL(repository);check(origin.protocol==='https:'&&origin.pathname==='/'&&!origin.username&&!origin.password&&!origin.search&&!origin.hash,'Invalid CMS origin.');
 check(typeof project==='string'&&project.startsWith('/Root/Content/')&&!project.endsWith('/')&&!project.split('/').some(s=>s==='.'||s==='..'),'Invalid CMS project.');
 check(typeof credential==='string'&&credential&&['ApiKey','Bearer'].includes(backendAuth),'Missing own native CMS credential.');
 const ca=caFile?fs.readFileSync(caFile):undefined,schemas=new Map();
 const request=async(method,path,{query={},body,maxBytes=16*1024*1024}={})=>{
  check(['GET','PATCH'].includes(method)&&path.startsWith('/')&&!/HasPermission/i.test(path),'Unsupported CMS request.');
  const url=new URL(path,origin);check(url.origin===origin.origin&&!url.username&&!url.password&&!url.hash,'CMS target escaped its origin.');url.search=new URLSearchParams(query);
  if(method==='PATCH')check(/^\/OData\.svc\/content\([1-9][0-9]*\)$/.test(path)&&body&&Object.keys(body).length===1&&typeof body.Name==='string','CMS migration writes only Name by numeric ID.');
  onRequest?.({method,path:url.pathname,at:new Date().toISOString()});
  return new Promise((resolve,reject)=>{
   const bytes=body===undefined?undefined:Buffer.from(JSON.stringify(body));
   const req=https.request(url,{method,ca,headers:{Accept:'application/json',...(backendAuth==='ApiKey'?{ApiKey:credential}:{Authorization:'Bearer '+credential}),...(bytes?{'Content-Type':'application/json','Content-Length':bytes.length}:{})}},res=>{
    const parts=[];let size=0;res.on('data',part=>{size+=part.length;if(size>maxBytes)req.destroy(new Error('CMS response exceeds the migration limit.'));else parts.push(part);});
    res.on('end',()=>{const bytes=Buffer.concat(parts);if(res.statusCode<200||res.statusCode>=300)return reject(Object.assign(new Error('CMS request HTTP '+res.statusCode),{status:res.statusCode,uncertain:method==='PATCH'}));let value;try{value=JSON.parse(bytes.toString());}catch{}resolve({status:res.statusCode,bytes,contentType:res.headers['content-type'],data:value?.d??value});});res.on('error',()=>reject(Object.assign(new Error('CMS response interrupted.'),{uncertain:method==='PATCH'})));
   });req.setTimeout(60000,()=>req.destroy(new Error('CMS request timed out.')));req.on('error',()=>reject(Object.assign(new Error('CMS connection failed.'),{uncertain:method==='PATCH'})));req.end(bytes);
  });
 };
 const get=async(id,query)=>{check(validId(id),'Invalid CMS ID.');return (await request('GET','/OData.svc/content('+id+')',{query:{...query,metadata:'no'}})).data;};
 const schema=async(type)=>{
  if(schemas.has(type))return schemas.get(type);const fields=new Map(),seen=new Set();let name=type;
  while(name){check(!seen.has(name)&&seen.size<20,'Invalid CMS schema inheritance.');seen.add(name);const response=await request('GET',"/OData.svc/('Root')/GetSchema",{query:{contentTypeName:name,metadata:'no'}});const rows=Array.isArray(response.data)?response.data:response.data?.results,row=rows?.find(row=>row.ContentTypeName===name);check(row&&Array.isArray(row.FieldSettings),'CMS schema unavailable.');for(const field of row.FieldSettings)if(!fields.has(field.Name))fields.set(field.Name,field);name=row.ParentTypeName;}
  check(fields.get('Name')?.ReadOnly===false&&fields.has('NodeGuidText'),'CMS Name/GUID schema is unsupported.');schemas.set(type,fields);return fields;
 };
 const snapshot=async(id,type)=>{
  const fields=await schema(type),names=[...new Set([...metadata,...(FIELDS[type]??['DisplayName','Description']),...['CoverImageBin','IsVisible','Hidden','AllowedChildTypes'].filter(name=>fields.has(name))])].filter(name=>fields.has(name));
  if(type==='File'&&fields.has('Binary'))names.push('Binary');
  const data=await get(id,{'$select':names.join(','),'$expand':'MediaItem,AllowedChildTypes'});
  check(data?.Id===id&&data.Type===type&&guid(data.NodeGuidText)&&typeof data.ModificationDate==='string'&&typeof data.Version==='string','CMS identity/version proof is unavailable.');
  check(data.Path.startsWith(project+'/')&&data.Path.endsWith('/'+data.Name),'CMS snapshot escaped its project.');
  check(['Timeline','MediaItem','BookMediaItem','TimelineEntry'].includes(type)||type==='Folder'&&data.Path.startsWith(project+'/MediaLibrary/')||['Folder','File','SystemFolder'].includes(type)&&/\/(?:\(images\)|_images)\//.test(data.Path+'/'),'Unsupported CMS audit target.');
  const content=Object.fromEntries(names.filter(name=>!metadata.includes(name)&&!['Name','CoverImageBin','Binary'].includes(name)).map(name=>[name,name==='MediaItem'?referenceId(data[name]):name==='AllowedChildTypes'?(Array.isArray(data[name])?data[name]:data[name]?.results??[]).map(row=>typeof row==='string'?row:row.Id).sort():data[name]??null]));
  let binary={state:'not-applicable'};
  const binaryField=type==='File'?'Binary':'CoverImageBin';
  if(fields.has(binaryField)){
   let r;try{r=await request('GET','/binaryhandler.ashx',{query:{nodeid:String(id),propertyname:binaryField},maxBytes:16*1024*1024});}catch(error){if(error.status!==404||data[binaryField]?.__mediaresource?.content_type||type==='File')throw error;r={bytes:Buffer.alloc(0)};}
   if(r.bytes.length===0&&!r.contentType&&!data[binaryField]?.__mediaresource?.content_type&&type!=='File')binary={state:'absent'};
   else{check(typeof r.contentType==='string'&&r.contentType.includes('/'),'Original binary type is unavailable.');binary={state:'present',sha256:cmsHash(r.bytes),byteLength:r.bytes.length,contentType:r.contentType.split(';')[0].trim().toLowerCase()};}
  }
  const acl=(await request('GET','/OData.svc/content('+id+')/GetAcl',{query:{metadata:'no'}})).data;
  check(acl?.id===id&&acl.path===data.Path&&Array.isArray(acl.entries),'CMS ACL proof is unavailable.');
  // Keep the original field identity without saving opaque download addresses.
  const safeData={...data};delete safeData.CoverImageBin;delete safeData.Binary;delete safeData.AllowedChildTypes;delete safeData.MediaItem;
  return{data:safeData,content,binary,acl};
 };
 const patchName=async(id,name)=>{check(validId(id),'Invalid CMS ID.');return request('PATCH','/OData.svc/content('+id+')',{body:{Name:name}});};
 const identity=async()=>{const data=(await request('GET',"/OData.svc/('Root')/GetCurrentUser",{query:{'$select':'Id,Type',metadata:'no'}})).data;check(validId(data?.Id),'Native CMS identity unavailable.');return{id:data.Id,type:data.Type};};
 const inventory=async()=>{const rows=[];let total;for(let offset=0;total===undefined||offset<total;offset+=100){const page=(await request('GET','/OData.svc/Root/Content',{query:{query:'+InTree:'+JSON.stringify(project)+' .AUTOFILTERS:OFF .LIFESPAN:OFF','$select':'Id,ParentId,Name,Path,Type,NodeGuidText','$orderby':'Id','$top':'100','$skip':String(offset),'$inlinecount':'allpages',metadata:'no'}})).data;const count=Number(page?.__count);check(Number.isSafeInteger(count)&&count>0&&count<=10000&&(total===undefined||count===total)&&Array.isArray(page.results)&&page.results.length===Math.min(100,count-offset),'CMS inventory changed or is incomplete.');total=count;rows.push(...page.results);}return rows;};
 return{repository:origin.origin,project,get,schema,snapshot,patchName,identity,inventory,request};
}

/** Exact raw ACL including provenance; only approved path strings may change.
 * M0-only exceptions belong to the local acceptance harness, never production. */
export function assertNativeRename(before,after,{name,path}){
 check(after.data.Name===name&&after.data.Path===path,'CMS Name/Path readback differs from the intended rename.');
 for(const field of ['Id','ParentId','Type','NodeGuidText','CreationDate','CreatedById'])check(sameCmsValue(before.data[field],after.data[field]),'CMS identity changed: '+field);
 check(sameCmsValue(before.content,after.content),'CMS human fields or references changed.');check(sameCmsValue(before.binary,after.binary),'Original binary changed.');
 const rewrite=value=>Array.isArray(value)?value.map(rewrite):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,rewrite(item)])):value===before.data.Path?path:value;
 check(sameCmsValue(rewrite(before.acl),after.acl),'CMS ACL changed beyond its approved path metadata.');return true;
}
