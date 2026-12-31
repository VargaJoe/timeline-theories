import { lookupBook } from './book-match.mjs';
import { randomUUID } from 'node:crypto';
import { personalProgress } from './progress.mjs';
import { repositoryFailureDetails } from './repository-diagnostics.mjs';
import { currentMutationScope as mutationScope, mergeScopes } from './mutation-scopes.mjs';
import { Store, WRITER_REQUEST_DISCOVERY_LIMIT, pendingMutationScope } from './store.mjs';
import { edit } from './sn-edits.mjs';
import { Coordinator } from './coordinator.mjs';
import { MutationJournal } from './journal.mjs';
import { loadConfig } from './config.mjs';
import { authenticate, issueGrant, SCOPES } from './auth.mjs';
import { preview, apply, requireScope, receiptTargets } from './plans.mjs';
import { DomainError, assertId, assertObject, TYPES, FIELDS } from '../domain/content.mjs';
import { createProviderService } from './providers.mjs';
import { decodeArchive, encodeArchive } from './exchange.mjs';
import { entryFieldsFromRow } from '../domain/exchange.mjs';
import { openApi } from './openapi.mjs';
import { fetchPublicCover, coverOrigins, storedCoverMime } from './covers.mjs';
import { resolveProviderKeys } from './provider-secrets.mjs';
import { lookupSavedMedia, mediaIdentity } from './media-lookup.mjs';
import { JobService } from './jobs.mjs';
import { TransferService, TRANSFER_JSON_BYTES, TRANSFER_CHUNK_BYTES } from './transfers.mjs';
import { verifyAppStorage } from './storage-selftest.mjs';
import { IMAGE_PROTOCOL, IMAGE_LIMITS, imageOperationId, validateImageManifest, validateImageVariant, decodeImageVariant, readImageSources } from './image-assets.mjs';
import { hash, assertUuid } from './store.mjs';
import { observeHeldImage, recoverImage } from './image-recovery.mjs';
import { imageJobAction } from './image-jobs.mjs';
import { resumeImageSet } from './image-resume.mjs';
import { discoverPendingImageDrafts } from './image-recovery-discovery.mjs';

const routes = ['capabilities','progress/{timelineId}','openapi.json','schemas/{type}','lookup','snapshots','content/{id}','content/{id}/cover','content/{id}/image-presentation','content/{id}/image-presentation/editor','content/{id}/image-sets','images/capabilities','images/preview-sources','images/resume','images/recovery','images/recovery/pending','images/drafts','images/drafts/{setId}/variants/{name}','images/drafts/{setId}/seal','images/drafts/{setId}/delete','images/{ownerId}/{generationId}/{name}','timelines','media','books','entries','edits','plans','plans/{id}/apply','recovery','providers/books/search','providers/books/details','providers/media/lookup','providers/trakt/list','exchange/{timelineId}/export','exchange/{timelineId}/preview','grants','grants/{id}/revoke','jobs/{id}','jobs/{id}/cancel','uploads','uploads/{id}/chunks/{index}','uploads/{id}/complete','downloads/{id}/chunks/{index}'];
const longRoute = (method, route) => method === 'POST' && (imageJobAction(route) || route === 'plans' || /^plans\/[0-9a-f-]{36}\/apply$/.test(route) || (route.startsWith('providers/') && route !== 'providers/media/lookup') || /^exchange\/\d+\/preview$/.test(route)) || method === 'GET' && /^exchange\/\d+\/export$/.test(route);
const descriptor = (status, value, readTargets = []) => ({ status, headers: {'Content-Type':'application/json; charset=utf-8'}, body: Buffer.from(JSON.stringify(value)), readTargets });
function failure(error, requestId) {
  const recognized = error instanceof DomainError || error?.code?.startsWith('provider_') || error?.code === 'invalid_provider_input';
  const status = recognized ? error.status || 500 : 500;
  return descriptor(status, { error: { code: recognized ? error.code : 'internal_error', message: status === 500 ? 'Application API operation failed.' : error.message, details: error instanceof DomainError ? error.details : undefined, source: error.source, retryAfter: error.retryAfter }, requestId });
}
async function bytes(request, limit = TRANSFER_JSON_BYTES) {
  if (Number(request.headers.get('content-length')) > limit) throw new DomainError('input_limit','Request exceeds the app wire limit. Use owned upload chunks.',413);
  const reader = request.body?.getReader(), parts = []; let size = 0;
  if (!reader) return Buffer.alloc(0);
  try { for (;;) { const {done,value} = await reader.read(); if (done) break; size += value.length; if (size > limit) { await reader.cancel(); throw new DomainError('input_limit','Request exceeds the app wire limit. Use owned upload chunks.',413); } parts.push(Buffer.from(value)); } }
  finally { reader.releaseLock(); }
  return Buffer.concat(parts);
}
async function bodyJson(request, limit = TRANSFER_JSON_BYTES) {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new DomainError('content_type','Use application/json.',415);
  let input; try { input = JSON.parse((await bytes(request, limit)).toString()); } catch (error) { if (error instanceof DomainError) throw error; throw new DomainError('invalid_json','Invalid JSON body.'); }
  assertObject(input); return input;
}
function normalized(request, config, background = false) {
  const incoming = new URL(request.url), url = new URL(config.frontendOrigin);
  url.pathname = background ? '/.netlify/functions/native-api-background' : incoming.pathname.replace(/^\/\.netlify\/functions\/native-api\/(?:v1\/)?/, '/api/v1/');
  url.search = incoming.search;
  return new Request(url, { method: request.method, headers: request.headers, ...(request.body ? { body: request.body, duplex: 'half' } : {}) });
}
function nodeHeaders(request) { return {headers:Object.fromEntries(request.headers)}; }
function capabilities(config) {
  return { version:'1', basePath:'/api/v1', runtime:'Netlify Functions in the Timeline app', repository:config.repositoryUrl, authority:config.authority, project:config.projectRoot, readOnly:config.readOnly, backendProtocolRequired:'gateway-coordinated-v1', backendAvailability:'Standard SenseNet HTTP API; verified on exact requests.',
    authentication:{scheme:'Bearer',scopedCredentials:true,browserSession:'Backend-validated user credential with the configured app Origin or X-Timeline-Client-Origin.',maxLifetimeSeconds:2592000,bindingHeaders:['X-Timeline-Repository','X-Timeline-Authority','X-Timeline-Project']},scopes:SCOPES,operations:routes,
    limits:{pageSize:100,planTargets:5000,planLifetimeSeconds:900,jsonBytes:TRANSFER_JSON_BYTES,logicalPlanJsonBytes:20*1024*1024,chunkBytes:TRANSFER_CHUNK_BYTES,coverBytes:10*1024*1024,zipBytes:64*1024*1024,backgroundSeconds:900},
    images:{protocol:IMAGE_PROTOCOL,availability:'Standard caller-authorized SystemFolder/Folder/File storage; owner permissions and child settings are checked before writing.',storage:'SenseNet owner/(images) SystemFolder; generated bytes never enter application plans, jobs or Blobs transfers.',limits:IMAGE_LIMITS,recoveryDiscovery:{path:'/api/v1/images/recovery/pending',method:'GET',scope:'covers:write',ownerSessionRequired:true,actions:['image-draft','image-variant'],requestRegistrationLimit:WRITER_REQUEST_DISCOVERY_LIMIT,policy:'Explicit read-only owner discovery. Historical request registration does not prove an invocation stopped; exact original-key recovery and explicit stopped confirmation remain separate.'}},
    providers:{environment:createProviderService({keys:{omdb:process.env.OMDB_API_KEY,tmdb:process.env.TMDB_API_KEY,trakt:process.env.TRAKT_API_KEY,googlebooks:process.env.GOOGLE_BOOKS_API_KEY}}).status(),repositoryKeyStore:config.providerKeyPaths,keyAvailability:'Checked privately using the caller credential.'},
    edits:{scope:'Scoped grants only',maxWrites:50,orderBatches:true,deleteBatch:true,fillMissing:true,fillMetadata:true,reviewedEntries:true,order:'Complete caller-readable order, changed positions only',revision:'Last write wins',receipt:'Read with the original grant, UUID key and empty JSON object.'},
    concurrency:{appliesTo:'Saved plans',protocol:'gateway-coordinated-v1',revision:'sha256 snapshot hash',coordinator:'Strong Netlify app Blobs CAS admits disjoint resource scopes concurrently; each invocation retains unique nonce/scope ownership.',receipts:'Private durable intents fence overlapping resources only. Uncertain writes are reconciled without redispatch.',stoppedInvocation:'Original backend identity must confirm the exact stopped request ID; no automatic takeover.',externalRepositoryWriters:'Outside the application coordination boundary.',atomicBatch:false,atomicFieldsAndCover:false},
    inventory:{appliesTo:'Saved plans',configured:!!config.inventoryCredential,requiredFor:['create/rename collision preflight','full order','timeline deletion','media reference preflight'],policy:'Explicit read-only identity. Mutations and public snapshots always use caller ACL.'},exchange:'19-column timeline_data.tsv plus covers; references require existing local media IDs.' };
}
async function readCover(context, media) {
  // The source GET already proves Open; the binary handler enforces its own
  // caller ACL. A separate permission round trip adds no authorization proof.
  await context.check();
  if (!media.CoverImageBin || !(Number(media.CoverImageBin.Size)>0) && !['image/png','image/jpeg','image/webp','application/octet-stream'].includes(media.CoverImageBin.ContentType)) {
    if (!media.CoverImageUrl) return null;
    return fetchPublicCover(media.CoverImageUrl,{origins:coverOrigins(process.env.TIMELINE_COVER_ORIGINS),beforeFetch:async()=>{await context.check();}});
  }
  const result = await context.repo.request(context.repo.config.repositoryUrl+'/binaryhandler.ashx?'+new URLSearchParams({nodeid:String(media.Id),propertyname:'CoverImageBin'}),{maxBytes:10*1024*1024});
  const contentType=storedCoverMime(result.bytes,result.contentType);
  return result.bytes.length && contentType ? {data:result.bytes,contentType} : null;
}
export function createFunctionApp(config, { store = new Store(config), coordinator = new Coordinator(config), invoke } = {}) {
  const transfers = new TransferService(config,store), jobs = new JobService(config,{store,invoke,prepareResponse:(result,context)=>transfers.prepareResponse(result,context)});
  async function recovery(request, context) {
    const input=await bodyJson(request);
    if (Object.keys(input).some(k=>!['planId','stoppedRequestId'].includes(k)) || typeof input.planId !== 'string') throw new DomainError('invalid_input','Recovery requires the original planId and optionally the exact confirmed stoppedRequestId.');
    const plan=await store.recoveryPlan(input.planId,context.identity.Id);
    if (input.stoppedRequestId !== undefined) {
      const held=await coordinator.inspect({planId:plan.id,requestId:input.stoppedRequestId});
      if (held.owner?.planId !== plan.id) throw new DomainError('coordinator_owner_conflict','The stopped invocation belongs to another plan.',409);
      await context.check(); await coordinator.releaseAbandoned(input.stoppedRequestId,context.identity.Id);
    }
    return coordinator.run(async()=>{
      const journal=new MutationJournal(store,plan.principal,context.repo),operations=[],readTargets=new Set();
      for (const step of plan.steps) {
        await context.check(); if (!await journal.row(step.payload)) continue;
        try { const receipt=await journal.receipt(step.payload);if(receipt.found)for(const target of await receiptTargets(context,{steps:[step]},{completed:[{index:0,result:receipt.result||receipt.failure}]}))readTargets.add(target);operations.push({operationId:step.payload.operationId,confirmed:receipt.found,ok:receipt.ok!==false,result:receipt.result,failure:receipt.failure}); }
        catch(error) { if (!(error instanceof DomainError)) throw error; operations.push({operationId:step.payload.operationId,confirmed:false,error:{code:error.code,message:error.message,details:error.details}}); }
      }
      return descriptor(200,{planId:plan.id,repositoryWrites:0,operations,pending:operations.some(op=>!op.confirmed),policy:'Read-only reconciliation with current backend identity and ACL; no expired grant or plan redispatches a write.'},[...readTargets]);
    },{requestId:randomUUID(),identity:context.identity.Id,principal:context.principal,planId:plan.id,scope:mergeScopes(plan.steps.map(step=>mutationScope(step.payload,{}, {legacy:true})))});
  }
  async function execute(request, context, job) {
    const url=new URL(request.url), route=url.pathname.slice('/api/v1/'.length), method=request.method;
    if (job) await job.assertOwner();
    if (route === 'images/capabilities' && method === 'GET') {
      requireScope(context, 'content:read'); const value = await context.repo.images.capabilities();
      return descriptor(200, { data: { available: value.supported, protocol: value.protocol, limits: IMAGE_LIMITS } });
    }
    if (route === 'images/preview-sources' && method === 'POST') {
      requireScope(context, 'content:read');
      const input = await bodyJson(request, 16384);
      if (Object.keys(input).some(key => !['ownerId', 'sourceIds'].includes(key)) ||
        !Array.isArray(input.sourceIds) || !input.sourceIds.length || input.sourceIds.length > IMAGE_LIMITS.sources || new Set(input.sourceIds).size !== input.sourceIds.length) {
        throw new DomainError('invalid_input', 'Preview needs an owner and distinct bounded source IDs.');
      }
      const ownerId = assertId(input.ownerId), ids = input.sourceIds.map(assertId);
      const owner = await context.repo.read(ownerId, { image: false });
      if (!['Timeline', 'MediaItem', 'BookMediaItem'].includes(owner.Type) || owner.Type !== 'Timeline' && (ids.length !== 1 || ids[0] !== ownerId)) throw new DomainError('invalid_input', 'Preview sources do not match this owner type.');
      const sources = await readImageSources(ids, async id => {
        const source = await context.repo.imageSourceSnapshot(id);
        if (owner.Type === 'Timeline' && !['MediaItem', 'BookMediaItem'].includes(source.Type)) throw new DomainError('invalid_input', 'Timeline posters require media sources.');
        if (!source.CoverImageBin || !['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'].includes(source.CoverImageBin.ContentType)) throw new DomainError('cover_unavailable', 'Upload an original cover before preparing image sizes.', 404);
        if (!source.ModificationDate || typeof source.Version !== 'string' || !source.Version) throw new DomainError('backend_revision_unavailable', 'Source version metadata is unavailable.', 503);
        return { id: source.Id, url: `/api/v1/content/${source.Id}/cover`, version: 'sha256:' + hash(source) };
      }, 4);
      await context.check();
      return descriptor(200, { data: { owner, sources } }, [owner.Id, ...ids]);
    }
    const imagePresentation = route.match(/^content\/(\d+)\/image-presentation(\/editor)?$/), imageSets = route.match(/^content\/(\d+)\/image-sets$/), imageRead = route.match(/^images\/(\d+)\/([0-9a-f-]{36})\/(w[1-9][0-9]{0,3})$/);
    if (imagePresentation && method === 'GET') {
      requireScope(context, 'content:read'); const owner = await context.repo.images.owner(assertId(Number(imagePresentation[1])));
      // Only editors receive reconstruction details. Public snapshots contain
      // the small active/stale descriptor and same-origin variant URLs.
      const includeRecipe = !!imagePresentation[2];
      return descriptor(200, { data: await context.repo.images.presentation(owner, { recipe: includeRecipe }) }, [owner.Id]);
    }
    if (imageSets && method === 'GET') {
      requireScope(context, 'covers:write'); const ownerId = assertId(Number(imageSets[1]));
      const result = await context.repo.images.list(ownerId, context.grant ? undefined : context.identity.Id);
      return descriptor(200, { data: result.sets, hasMore: result.hasMore }, [ownerId]);
    }
    if (imageRead && method === 'GET') {
      requireScope(context, 'content:read'); await context.check();
      const binary = await context.repo.images.readVariant(assertId(Number(imageRead[1])), imageRead[2], imageRead[3]); await context.check();
      return { status: 200, headers: { 'Content-Type': binary.contentType, 'Cache-Control': 'no-store' }, body: binary.bytes, readTargets: binary.readTargets };
    }
    const imageVariant = route.match(/^images\/drafts\/(\d+)\/variants\/(w[1-9][0-9]{0,3})$/), imageSeal = route.match(/^images\/drafts\/(\d+)\/seal$/), imageDelete = route.match(/^images\/drafts\/(\d+)\/delete$/);
    if (method === 'POST' && (route === 'images/drafts' || imageVariant || imageSeal || imageDelete)) {
      requireScope(context, 'covers:write');
      const input = await bodyJson(request, imageVariant ? 1500000 : 32768), action = imageVariant ? 'image-variant' : imageSeal ? 'image-seal' : imageDelete ? 'image-delete' : 'image-draft';
      const allowed = action === 'image-draft' ? ['ownerId','generationId','expectedRevision','manifest'] : action === 'image-variant' ? ['ownerId','variant','bytesBase64'] : action === 'image-delete' ? ['ownerId'] : ['ownerId','variants'];
      if (Object.keys(input).some(key => !allowed.includes(key))) throw new DomainError('invalid_image_asset', 'Unknown image request property.');
      const targetId = assertId(input.ownerId), operationId = imageOperationId(context.principal, request.headers.get('idempotency-key'), action);
      const payload = { operationId, action, targetId }; let transient, variantSet;
      if (action === 'image-draft') {
        if (typeof input.expectedRevision !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(input.expectedRevision)) throw new DomainError('invalid_image_asset', 'Draft preparation needs the exact editor revision.');
        const manifest = validateImageManifest(input.manifest, { draft: true }); assertUuid(input.generationId, 'Image generation ID');
        if (manifest.ownerId !== targetId || manifest.generationId !== input.generationId || manifest.projectPath !== context.repo.paths.root) throw new DomainError('image_owner_mismatch', 'Draft manifest owner, generation and project must match the request.', 403);
        Object.assign(payload, { generationId: input.generationId, expectedRevision: input.expectedRevision, manifest });
      } else {
        const setId = assertId(Number((imageVariant || imageSeal || imageDelete)[1]));
        const set = action === 'image-delete' ? null : await context.repo.images.set(setId, targetId, { variantUpload: !!imageVariant });
        Object.assign(payload, { setId, ...(set ? { manifestHash: hash({ ...set.manifest, variants: [] }) } : {}) });
        if (action === 'image-variant') {
          variantSet = set;
          const variant = validateImageVariant(input.variant, { withId: false });
          if (variant.name !== imageVariant[2]) throw new DomainError('invalid_image_asset', 'Variant name must match its route.');
          payload.variant = variant; transient = { bytes: decodeImageVariant(input.bytesBase64, variant) };
        } else if (action === 'image-seal') {
          const manifest = validateImageManifest({ ...set.manifest, variants: input.variants }); payload.variants = manifest.variants;
        }
      }
      payload.requestHash = hash(payload);
      await observeHeldImage(context, payload, store, coordinator);
      const imageRequestId = job?.requestId ?? randomUUID();
      // Reuse the authorized manifest for initial admission only. A held retry
      // still needs current source access before observation, saved operations
      // keep their original scope, and mutation() rereads under the writer.
      let scope;
      if (variantSet) {
        const saved = await context.journal.row(payload);
        scope = saved ? pendingMutationScope(saved) : mutationScope(payload, context.repo.images.draftState(variantSet));
      } else scope = await context.journal.scopeFor(payload);
      return coordinator.run(async guard => {
        context.journal.activeScope = guard.scope;
        context.repo.beforeWrite = async () => { await job?.assertOwner(); await guard.assertOwner(); await context.check(); await guard.assertOwner(); await job?.assertOwner(); };
        await context.check(); await context.journal.assertRecoveryBoundary([payload]);
        if (!context.grant && (variantSet || action === 'image-draft' && !await context.journal.row(payload))) {
          await store.indexImageRequest({ identity: context.identity.Id, ownerId: targetId, generationId: payload.generationId ?? variantSet.GenerationId },
            imageRequestId, operationId, action === 'image-draft');
        }
        const result = await context.journal.mutation(payload, transient);
        if (!result?.ok) throw new DomainError(result?.code || 'image_write_failed', result?.message || 'Image write failed.', result?.status || 502, { uncertain: result?.uncertain === true, ...repositoryFailureDetails(result), ...(result?.uncertain ? { operationId, stoppedRequestId: imageRequestId } : {}) });
        // Even a replayed receipt requires current owner Save, caller Open
        // and, for public owners, anonymous source Open and binary access.
        const authorizedSet = result.result?.setId && !result.result.deleted ? await context.repo.images.set(result.result.setId, targetId, { variantUpload: !!imageVariant }) : null;
        if (!authorizedSet) await context.repo.images.owner(targetId, { write: true });
        await context.check();
        const value = action === 'image-variant' ? result.result.variant : result.result;
        const sources = authorizedSet?.manifest.sourceIds ?? [];
        return descriptor(action === 'image-draft' ? 201 : 200, { data: value }, [...new Set([targetId, ...sources])]);
      }, { requestId: imageRequestId, ...(job ? { jobId: job.id } : {}), identity: context.identity.Id, principal: context.principal, operationId, scope, waitMs: 5000 }).catch(async error => {
        if (error instanceof DomainError && error.code === 'coordinator_busy' && !await store.mutationRow(context.principal, operationId)
          && (await coordinator.inspect({operationId,principal:context.principal,identity:context.identity.Id})).state !== 'held')
          throw new DomainError(error.code, error.message, 409, {blockedBeforeWrite:true});
        throw error;
      });
    }
    if (route==='plans' && method==='POST') { const input=await bodyJson(request); const plan=await preview(context,{...input,commands:await transfers.hydrateCommands(context,input.commands)},store); return descriptor(200,plan,plan.targets); }
    const applyRoute=route.match(/^plans\/([0-9a-f-]{36})\/apply$/);
    if (applyRoute && method==='POST') {
      if (Object.keys(await bodyJson(request)).length) throw new DomainError('invalid_input','Apply accepts only the saved plan and Idempotency-Key.');
      const savedPlan=await store.plan(applyRoute[1],context.principal);
      const scope=await context.journal.scopeForAll(savedPlan.steps.map(step=>step.payload));
      return coordinator.run(async guard=>{
        context.journal.activeScope=guard.scope;
        context.repo.beforeWrite=async()=>{await guard.assertOwner();if(job)await job.assertOwner();else await context.check();await guard.assertOwner();if(job)await job.checkCancelled();};
        const result=await apply(context,applyRoute[1],request.headers.get('idempotency-key'),store);
        const plan=await store.plan(applyRoute[1],context.principal),targets=await receiptTargets(context,plan,result);
        return descriptor(result.ok?200:result.completed.length?207:result.error?.status || (result.conflicted.length?409:403),result,targets);
      },{requestId:randomUUID(),identity:context.identity.Id,principal:context.principal,planId:applyRoute[1],jobId:job?.id,scope,waitMs:5000});
    }
    const schema=route.match(/^schemas\/([A-Za-z]+)$/);
    if (schema && method==='GET') {
      requireScope(context,'content:read'); const type=schema[1]; if (!TYPES.includes(type)) throw new DomainError('invalid_type','Unsupported application schema.');
      await context.repo.assert([{target:type==='Timeline'||type==='TimelineEntry'?context.repo.paths.timelines:context.repo.paths.media,action:'read'}]);
      const actual=await context.repo.schemaFor(type),fields=FIELDS[type].map(name=>{const field=actual.FieldSettings.find(f=>f.Name===name);return {name,supported:!!field,writable:field?.ReadOnly===false,required:field?.Compulsory===true,...(field?.Type==='ChoiceFieldSetting'?{choices:field.Options.filter(o=>o.Enabled!==false).map(o=>o.Value),multiple:field.AllowMultiple===true}:{})};});
      return descriptor(200,{data:{type,fields,binaryCover:['Timeline','MediaItem','BookMediaItem'].includes(type),policy:'Only supported writable fields may appear in a plan.'}});
    }
    const content=route.match(/^content\/(\d+)$/),cover=route.match(/^content\/(\d+)\/cover$/);
    if (content && method==='GET') { requireScope(context,'content:read'); const data=await context.repo.read(assertId(Number(content[1])));return descriptor(200,{data},[data.Id]); }
    if (cover && method==='GET') { requireScope(context,'content:read');const media=await context.repo.imageSourceSnapshot(assertId(Number(cover[1]))),binary=await readCover(context,media);if(!binary)throw new DomainError('cover_unavailable','Binary cover is unavailable.',404);return {status:200,headers:{'Content-Type':binary.contentType},body:binary.data,readTargets:[media.Id]}; }
    if (route==='lookup' && method==='POST') { requireScope(context,'content:read');const input=await bodyJson(request);if(Object.keys(input).some(k=>!['target','parent'].includes(k)))throw new DomainError('invalid_input','Lookup accepts target and optional parent.');const data=await context.repo.read(input.target,{parent:input.parent===true});return descriptor(200,{data},[data.Id]); }
    if (route === 'snapshots' && method === 'POST') {
      requireScope(context, 'content:read');
      const input = await bodyJson(request);
      if (!Array.isArray(input?.ids) || input.ids.length > 100 || Object.keys(input).some(k => !['ids', 'includeImages'].includes(k)) ||
          (input.includeImages !== undefined && typeof input.includeImages !== 'boolean')) {
        throw new DomainError('invalid_input', 'Expected up to 100 content IDs and an optional includeImages boolean.');
      }
      const options = input.includeImages === false ? { image: false, binarySize: false } : {};
      const data = await context.repo.readMany(input.ids.map(id => assertId(id)), options);
      return descriptor(200, { data }, data.map(row => row.Id));
    }
    const type={timelines:'Timeline',media:'MediaItem',books:'BookMediaItem',entries:'TimelineEntry'}[route];
    if (type && method==='GET') { requireScope(context,'content:read');for(const key of url.searchParams.keys())if(!['skip','top','search','timelineId','includeHidden'].includes(key))throw new DomainError('invalid_query','Unknown list parameter.');const data=await context.repo.list(type,{skip:Number(url.searchParams.get('skip')||0),top:Number(url.searchParams.get('top')||50),search:url.searchParams.get('search')||'',parentId:url.searchParams.has('timelineId')?Number(url.searchParams.get('timelineId')):undefined,includeHidden:url.searchParams.get('includeHidden')==='true'});return descriptor(200,data,data.items.map(row=>row.Id)); }
    if (route === 'providers/media/lookup' && method === 'POST' && !job) {
      requireScope(context, 'providers:read');
      requireScope(context, 'metadata:write');
      const data = await lookupSavedMedia(context, config, await bodyJson(request));
      return descriptor(200, { data });
    }
    // Continue to accept previously queued jobs during a rolling deployment.
    if (route.startsWith('providers/') && method==='POST') {
      requireScope(context,'providers:read');const input=await bodyJson(request),operation={'providers/books/search':'books.search','providers/books/details':'books.details','providers/media/lookup':'media.lookup','providers/trakt/list':'trakt.list'}[route];
      if(!operation)throw new DomainError('route_unavailable','Provider route not found.',404);
      const ops=[{target:context.repo.paths.media,action:'read'}],mediaRoot=await context.repo.read(context.repo.paths.media,{parent:true}),readTargets=[mediaRoot.Id];
      if(operation==='media.lookup') { const media=await context.repo.read(assertId(input.mediaItem?.Id),{expectedType:'MediaItem'});input.mediaItem=mediaIdentity(media);ops.push({target:media.Id,action:'update'});requireScope(context,'metadata:write');readTargets.push(media.Id); }
      if(operation==='trakt.list') { requireScope(context,'entries:write');requireScope(context,'media:write');ops.push({target:context.repo.paths.media,action:'create',type:'MediaItem'}); }
      const beforeFetch=async()=>{if(job)await job.assertOwner();else await context.check();await context.repo.assert(ops);};await beforeFetch();
      const book = operation === 'media.lookup' && (input.mediaItem.Type === 'BookMediaItem' || input.mediaItem.MediaType === 'book');
      const service=createProviderService({keys:await resolveProviderKeys(context,config,book ? 'books.search' : operation,input,beforeFetch)});
      if (book) return descriptor(200, { data: await lookupBook(service, input.mediaItem, input.bookSources ?? ['openlibrary'], { beforeFetch }) }, readTargets);
      return descriptor(200,{data:await service.execute(operation,input,{beforeFetch})},readTargets);
    }
    const exchange=route.match(/^exchange\/(\d+)\/(export|preview)$/);
    if (exchange && method===(exchange[2]==='export'?'GET':'POST')) {
      const operation=exchange[2];requireScope(context,operation==='export'?'exchange:read':'exchange:write');
      const timeline=await context.repo.read(assertId(Number(exchange[1])),{expectedType:'Timeline'}),entries=await context.repo.all('TimelineEntry',{parentId:timeline.Id,includeHidden:operation!=='export'});
      if(operation==='export') {
        const cache=new Map();for(const entry of entries){if(!entry.MediaItem)throw new DomainError('reference_unavailable','Export needs readable local media references.',403);if(!cache.has(entry.MediaItem))cache.set(entry.MediaItem,await context.repo.read(entry.MediaItem,{expectedType:'MediaItem'}));}
        await context.check();const full=entries.sort((a,b)=>a.Position-b.Position||a.Id-b.Id).map(entry=>({...entry,mediaItem:cache.get(entry.MediaItem)}));
        const archive=await encodeArchive(timeline,full,async media=>{try{return await readCover(context,media);}catch(error){if(error?.code?.startsWith('cover_')||error?.code==='invalid_cover')return null;throw error;}});
        return {status:200,headers:{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="timeline.zip"','X-Timeline-Skipped-Covers':String(archive.skippedImagesCount)},body:archive.buffer,readTargets:[timeline.Id,...entries.map(e=>e.Id),...cache.keys()]};
      }
      let archiveBytes;
      if(request.headers.get('content-type')?.startsWith('application/json')) { const input=await bodyJson(request);if(Object.keys(input).some(k=>k!=='uploadId')||typeof input.uploadId!=='string')throw new DomainError('invalid_input','Archive preview accepts one completed uploadId.');archiveBytes=await transfers.loadUpload(context,input.uploadId,{kind:'zip',targetId:timeline.Id}); }
      else if(request.headers.get('content-type')?.startsWith('application/zip'))archiveBytes=await bytes(request);
      else throw new DomainError('content_type','Use application/zip or a completed owned ZIP upload.',415);
      const archive=await decodeArchive(archiveBytes),byName=new Map(entries.map(e=>[e.Name,e])),commands=[],covers=new Map();
      for(const row of archive.entries) {
        const media=await context.repo.read(assertId(Number(row.mediaId)),{expectedType:'MediaItem'}),previous=byName.get(row.entryName);
        if(previous&&previous.MediaItem!==media.Id)throw new DomainError('reference_conflict','Archive media differs from the existing occurrence.',409);
        const fields=entryFieldsFromRow(row,{displayName:media.Title||media.DisplayName});commands.push(previous?{action:'update',targetId:previous.Id,expectedRevision:previous.revision,fields}:{action:'create',type:'TimelineEntry',parentId:timeline.Id,fields});
        if(row.coverImageFilename){const data=archive.covers.get(row.coverImageFilename),base64=data.toString('base64');if(covers.has(media.Id)&&covers.get(media.Id)!==base64)throw new DomainError('cover_conflict','Archive has different covers for the same shared media.',409);if(!covers.has(media.Id)){commands.push({action:'cover',targetId:media.Id,expectedRevision:media.revision,bytesBase64:base64,mimeType:data[0]===137?'image/png':data[0]===255?'image/jpeg':'image/webp',fileName:row.coverImageFilename});covers.set(media.Id,base64);}}
      }
      const plan=await preview(context,{commands},store);return descriptor(200,{...plan,archive:archive.stats},plan.targets);
    }
    throw new DomainError('route_unavailable','Application route not found.',404);
  }
  async function handle(request, background=false) {
    const requestId=randomUUID();let originHeader=request.headers.get('origin');
    const headers={'X-Request-Id':requestId,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    try {
      request=normalized(request,config,background);const url=new URL(request.url),route=url.pathname.slice('/api/v1/'.length),method=request.method;
      if(originHeader && originHeader!==config.frontendOrigin)throw new DomainError('origin_denied','App origin is not allowed.',403);
      if(originHeader===config.frontendOrigin)Object.assign(headers,{'Access-Control-Allow-Origin':config.frontendOrigin,Vary:'Origin','Access-Control-Allow-Headers':'Authorization,Content-Type,Idempotency-Key,X-Timeline-Repository,X-Timeline-Authority,X-Timeline-Project,X-Timeline-Backend-Auth,X-Timeline-Client-Origin','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});
      if(!background && (!url.pathname.startsWith('/api/v1/')||url.pathname.includes('//')))throw new DomainError('route_unavailable','Application route not found.',404);
      if(method==='OPTIONS')return new Response(null,{status:204,headers});
      if(!background && method==='GET' && ['capabilities','openapi.json'].includes(route)){const value=capabilities(config);return new Response(JSON.stringify(route==='capabilities'?value:openApi(value)),{headers:{...headers,'Content-Type':'application/json'}});}
      // Fixed, credential-free diagnostic. It accesses only its internally
      // generated app-storage records, once per trusted preview deployment.
      if(!background && route==='__verification/storage') {
        if(config.deployContext!=='deploy-preview' && config.local!==true && config.devRuntime!==true || method!=='POST')throw new DomainError('route_unavailable','Application route not found.',404);
        if(request.headers.has('authorization') || request.headers.has('apikey') || Object.keys(await bodyJson(request,256)).length)throw new DomainError('invalid_input','Storage verification accepts only an empty JSON object without credentials.');
        const response=await verifyAppStorage(config,store);for(const [name,value] of Object.entries(headers))response.headers.set(name,value);return response;
      }
      if(route.startsWith('__verification/'))throw new DomainError('route_unavailable','Application route not found.',404);
      const revoke=route.match(/^grants\/([0-9a-f-]{36})\/revoke$/);
      const publicRead=method==='GET' && (['timelines','media','books','entries','images/capabilities'].includes(route)||/^content\/\d+(\/(cover|image-presentation))?$/.test(route)||/^images\/\d+\/[0-9a-f-]{36}\/w[1-9][0-9]{0,3}$/.test(route)||/^downloads\/[0-9a-f-]{36}\/chunks\/\d+$/.test(route))||method==='POST'&&['lookup','snapshots','images/preview-sources'].includes(route);
      const context=await authenticate(nodeHeaders(request),config,store,{session:['grants','recovery','images/resume','images/recovery','images/recovery/pending'].includes(route)||!!revoke&&!request.headers.get('authorization')?.startsWith('Bearer tta_'),anonymous:publicRead});
      let response;
      if(background)response=await jobs.run(request,context,({request,context,job})=>execute(request,context,job));
      else if(revoke && method==='POST'){if(Object.keys(await bodyJson(request)).length)throw new DomainError('invalid_input','Revoke accepts an empty object.');await context.check();if(context.grant&&revoke[1]!==context.grant.id)throw new DomainError('grant_admin_denied','A delegated grant may revoke only itself.',403);if(!await store.revoke(revoke[1],context.identity.Id))throw new DomainError('grant_unavailable','Grant is unavailable for this identity.',404);await store.audit(context.principal,'grant','revoked',[]);response=new Response(JSON.stringify({revoked:true}),{headers:{'Content-Type':'application/json'}});}
      else if(route==='grants' && method==='POST')response=await transfers.prepareResponse(descriptor(201,await issueGrant(context,await bodyJson(request),config,store)),context);
      else if (route === 'edits' && method === 'POST') {
        const result = await edit(context, store, await bodyJson(request), request.headers.get('idempotency-key'));
        response = Response.json(result, { status: result.status ?? 200 });
      }
      else if(route==='recovery' && method==='POST')response=await transfers.prepareResponse(await recovery(request,context),context);
      else if (/^progress\/[1-9]\d*$/.test(route) && (method === 'GET' || method === 'POST')) {
        if (url.search) throw new DomainError('invalid_query', 'Personal progress accepts no query parameters.');
        const input = method === 'POST' ? await bodyJson(request, 16384) : undefined;
        const data = await personalProgress(context, store, Number(route.split('/')[1]), input);
        response = Response.json({ data });
      }
      else if (route === 'images/resume' && method === 'POST') {
        const data = await resumeImageSet(context, await bodyJson(request, 1024), store, coordinator);
        response = Response.json({ data }, { headers: { 'Cache-Control': 'no-store' } });
      }
      else if(route==='images/recovery/pending' && method==='GET'){const value=await discoverPendingImageDrafts(context,store);response=new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}});}
      else if(route==='images/recovery' && method==='POST'){requireScope(context,'covers:write');const result=await recoverImage(context,await bodyJson(request,16384),request.headers.get('idempotency-key'),store,coordinator);await jobs.completeImageRecovery(context,result.value);response=await transfers.prepareResponse(descriptor(result.status,result.value),context);}
      else if(/^jobs\/[0-9a-f-]{36}(\/cancel)?$/.test(route)){const parts=route.split('/');if(parts.length===2&&method==='GET')response=await jobs.status(parts[1],context,{envelope:request.headers.get('accept')?.split(',').some(value=>value.trim().toLowerCase()==='application/vnd.timeline.job-result.v1+json')});else if(parts[2]==='cancel'&&method==='POST'){if(Object.keys(await bodyJson(request)).length)throw new DomainError('invalid_input','Cancellation accepts an empty object.');response=await jobs.cancel(parts[1],context);}else throw new DomainError('route_unavailable','Job route not found.',404);}
      else if(longRoute(method,route))response=await jobs.enqueue(request,context,await bytes(request),{requestId});
      else response=await transfers.handle(request,context) || await transfers.prepareResponse(await execute(request,context),context);
      for(const [name,value] of Object.entries(headers))response.headers.set(name,value);return response;
    } catch(error){const result=failure(error,requestId);return new Response(result.body,{status:result.status,headers:{...result.headers,...headers}});}
  }
  return {handleRequest:request=>handle(request),handleBackgroundRequest:request=>handle(request,true),store,coordinator,jobs,transfers};
}
export function invocationTimeoutMs(request, background = false, devRuntime = false) {
  if (background) return 895000;
  if (devRuntime) return 25000;
  const path = new URL(request.url).pathname;
  // A variant carries transient bytes and runs synchronously. Keep five
  // seconds for journal and writer cleanup on the deployed 60s worker.
  if (/\/images\/drafts\/\d+\/variants\/w\d+$/.test(path)) return 55000;
  return request.method === 'POST' && /\/(?:api\/v1|native-api\/(?:v1\/)?)(?:\/)?images\/drafts(?:\/|$)/.test(path) ? 25000 : 55000;
}
async function invoke(request, background, runtimeContext) {
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),invocationTimeoutMs(request,background,process.env.TIMELINE_NETLIFY_DEV==='true'));
  try { const config={...loadConfig({runtimeContext,requestUrl:request.url}),signal:controller.signal};const app=createFunctionApp(config);return await (background?app.handleBackgroundRequest(request):app.handleRequest(request)); }
  catch(error){const result=failure(error,randomUUID());return new Response(result.body,{status:result.status,headers:result.headers});}
  finally { clearTimeout(timeout); }
}
export const handleRequest=(request,context)=>invoke(request,false,context);
export const handleBackgroundRequest=(request,context)=>invoke(request,true,context);
