import { FIELDS, CHOICES, METADATA_FILL_FIELDS, REVIEWED_ENTRY_FIELDS } from '../domain/content.mjs';
import { DEFAULT_MEDIA_SOURCES, MEDIA_SOURCES } from '../domain/media-sources.mjs';
import { TRANSFER_CHUNK_BYTES, TRANSFER_INLINE_BYTES, TRANSFER_JSON_BYTES } from './transfers.mjs';
import { IMAGE_LIMITS } from './image-assets.mjs';
import { MAX_POSTER_SOURCES } from '../utils/posterStripLayout.mjs';
export function openApi(capabilities) {
  const limits = { jsonBytes: TRANSFER_JSON_BYTES, inlineBytes: TRANSFER_INLINE_BYTES, chunkBytes: TRANSFER_CHUNK_BYTES, coverBytes: 10*1024*1024, zipBytes: 64*1024*1024, transferLifetimeSeconds: 900, backgroundSeconds: 900, ...capabilities.limits };
  const json = schema => ({content:{'application/json':{schema}}});
  const binding = ['Repository','Authority','Project'].map(name=>({in:'header',name:'X-Timeline-'+name,required:true,schema:{type:'string'},description:'Must match capability discovery.'}));
  const responses = {'200':{description:'Success',...json({type:'object'})},'400':{description:'Invalid input'},'401':{description:'Invalid, expired or revoked credential'},'403':{description:'Scope, backend ACL, project or read-only denial'},'409':{description:'Revision, membership, reference or idempotency conflict'},'410':{description:'Private transfer expired; prepare a fresh transfer.'},'413':{description:'Input or response exceeds its wire or transfer limit.'},'415':{description:'Unsupported request content type.'},'502':{description:'Repository/provider transport failure'},'503':{description:'Required backend/provider capability unavailable'}};
  const post = (description,schema)=>({description,parameters:binding,requestBody:{required:true,...json(schema)},responses});
  const get = description=>({description,parameters:binding,responses});
  const progressId = { type: 'integer', minimum: 1 };
  const progressFields = { entryId: progressId, status: { enum: ['read', 'watched', null] }, rating: { enum: [1, 2, 3, 4, 5, null] } };
  const progressCount = { type: 'integer', minimum: 0 };
  const progressResponses = { ...responses, 200: {
    description: 'Private completion and ratings for accessible occurrences. nextEntryId follows Position then Id, or null when finished.',
    ...json({ type: 'object', additionalProperties: false, required: ['data'], properties: { data: {
      type: 'object', additionalProperties: false, required: ['timelineId', 'version', 'items', 'completed', 'total', 'nextEntryId'],
      properties: {
        timelineId: progressId, version: progressCount, completed: progressCount, total: progressCount,
        nextEntryId: { anyOf: [progressId, { type: 'null' }] },
        items: { type: 'array', maxItems: 10000, items: {
          type: 'object', additionalProperties: false, required: ['entryId', 'status', 'rating', 'completedAt'],
          properties: { ...progressFields, completedAt: { anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }] } },
        } },
      },
    } } }),
  } };
  const paths = {
    '/progress/{timelineId}': {
      get: { ...get('Read your own progress with content:read and progress:read. Supports up to 10,000 occurrences.'), responses: progressResponses },
      post: {
        ...post('Requires content:read, progress:read and progress:write. Update each occurrence at most once. Omit a field to retain it or send null to clear it. Reload before retrying an uncertain save or a 409 conflict.', {
          type: 'object', additionalProperties: false, required: ['expectedVersion', 'changes'],
          properties: { expectedVersion: progressCount, changes: { type: 'array', minItems: 1, maxItems: 100, items: {
            type: 'object', additionalProperties: false, required: ['entryId'], properties: progressFields,
            anyOf: [{ required: ['status'] }, { required: ['rating'] }],
          } } },
        }),
        responses: progressResponses,
      },
    },
    '/capabilities':{get:{description:'Discover implemented operations, target binding, auth and limits.',security:[],responses:{200:{description:'Capabilities',...json({type:'object'})}}}},
    '/openapi.json':{get:{description:'This implementation-generated OpenAPI document.',security:[],responses:{200:{description:'OpenAPI 3.1 document'}}}},
    '/schemas/{type}':{get:get('Read actual support/writability/required flags for each application field. Older repositories may omit optional Year/SeriesName; reads work, but unsupported writes fail the complete plan preflight.')},
    '/grants':{post:post('Issue a scoped grant using a backend-authenticated user credential; no owner fallback. Native clients use the issued token. Browser sessions may use their backend-validated user token with the configured Origin or X-Timeline-Client-Origin; these routing headers alone are not authentication.',{type:'object',additionalProperties:false,required:['scopes'],properties:{scopes:{type:'array',uniqueItems:true,minItems:1,items:{enum:capabilities.scopes}},expiresInSeconds:{type:'integer',minimum:60,maximum:2592000}}})},
    '/grants/{id}/revoke':{post:post('A delegated token can revoke itself. Revoking another grant requires a current backend owner credential and matching actual backend identity.',{type:'object',additionalProperties:false})},
    '/recovery':{post:post('Read-only reconciliation of original mutation receipts. Requires a current backend owner credential and owned plan. An abandoned writer is released only when its original identity confirms its exact stopped invocation UUID. Killed jobs are never automatically redispatched; inspect returned recovery operations.',{type:'object',additionalProperties:false,required:['planId'],properties:{planId:{type:'string',format:'uuid'},stoppedRequestId:{type:'string',format:'uuid'}}})},
    '/lookup':{post:post('Read an exact application content or permitted parent; no provisioning.',{type:'object',additionalProperties:false,required:['target'],properties:{target:{oneOf:[{type:'integer',minimum:1},{type:'string'}]},parent:{type:'boolean'}}})},
    '/snapshots':{post:post('Read at most 100 exact application snapshots with revisions.',{type:'object',additionalProperties:false,required:['ids'],properties:{includeImages:{type:'boolean',default:true,description:'Set false to omit image presentation and binary size.'},ids:{type:'array',maxItems:100,items:{type:'integer',minimum:1}}}})},
    '/content/{id}':{get:get('Read one application snapshot. Revision is an opaque sha256 hash of the authorized stock SenseNet snapshot, checked under the shared application coordinator.')},
    '/content/{id}/cover':{get:{...get('Read the authorized binary cover; never forwards the repository credential to an external cover origin.'),responses:{...responses,200:{description:'Binary image',content:{'image/png':{schema:{type:'string',format:'binary'}},'image/jpeg':{schema:{type:'string',format:'binary'}},'image/webp':{schema:{type:'string',format:'binary'}}}}}}},
    '/content/{id}/image-presentation':{get:get('Read the owner-bound image descriptor. Active variants have same-origin URLs; timeline strips include only public layout template/count for one-resource card rendering. Recipe/source identities remain editor-only. Blocked/missing states do not fall back to originals.')},
    '/content/{id}/image-presentation/editor':{get:get('Read the reconstruction recipe and sourceStamps after actual owner Save; public snapshots omit this editor metadata.')},
    '/content/{id}/image-sets':{get:get('At most 50 stock Folder generation rows after actual owner Save. ownDraft identifies a draft created by this backend session account. Verify receipts and files via /images/resume before continuing. Clear the active selection before deleting an inactive generation with actual Delete permissions.')},
    '/images/capabilities':{get:get('Discover standard Folder/File image support. The writer validates actual owner Save/AddNew and stock child settings; no custom repository operation is required.')},
    '/images/preview-sources':{post:post('Read one fresh owner revision and minimal caller-readable original metadata in a bounded batch. Source version hashes include actual repository version metadata; they are cache validators, never authorization. This endpoint writes no content.',{type:'object',additionalProperties:false,required:['ownerId','sourceIds'],properties:{ownerId:{type:'integer',minimum:1},sourceIds:{type:'array',minItems:1,maxItems:MAX_POSTER_SOURCES,uniqueItems:true,items:{type:'integer',minimum:1}}}})},
    '/images/resume':{post:post('Check an unsealed set with the original backend account and current edit access. Verify saved receipts and native files and reconcile a matching pending step without re-uploading. No image bytes or stop attestation.',{type:'object',additionalProperties:false,required:['ownerId','setId','generationId'],properties:{ownerId:{type:'integer',minimum:1},setId:{type:'integer',minimum:1},generationId:{type:'string',format:'uuid'}}})},
    '/images/recovery':{post:post('Reconcile one exact dedicated image operation using a current backend owner session and the original Idempotency-Key. No plan ID and no image bytes. A held writer is never released from elapsed time/network failure: the operator must verify the exact invocation stopped, then explicitly supply stoppedRequestId and confirmStopped:true. Ordinary retries only inspect held receipts and report operatorMustConfirmStopped. Never redispatches an upload.',{type:'object',additionalProperties:false,required:['operationId'],properties:{operationId:{type:'string',format:'uuid'},stoppedRequestId:{type:'string',format:'uuid'},confirmStopped:{const:true}}})},
    '/images/recovery/pending':{get:get('Explicit read-only discovery using a current backend owner credential and covers:write; delegated grants are rejected. Lists only that backend identity\'s pending draft creation and variant uploads after current owner Save. Verifies the saved payload/hash and exact generation and step key binding. Searches at most 200 immutable writer registrations with exact strong reads; missing or bounded history returns no request IDs and requestReferenceRequired:true. Registration is historical provenance, never evidence that an invocation stopped. Creates no aliases, receipts, transfers, coordinator records or repository writes; recovery and explicit stopped confirmation remain separate.')},
    '/images/drafts':{post:post('Prepare a stock owner/(images) SystemFolder generation using the reviewed owner revision and actual original SHA hashes. Existing AllowedChildTypes is minimally extended per owner; the system root itself allows only Folder/File. Only metadata enters the journal; the response contains the exact post-setup ownerRevision.',{type:'object',additionalProperties:false,required:['ownerId','generationId','expectedRevision','manifest'],properties:{ownerId:{type:'integer',minimum:1},generationId:{type:'string',format:'uuid'},expectedRevision:{type:'string',pattern:'^sha256:[0-9a-f]{64}$'},manifest:{$ref:'#/components/schemas/ImageManifest'}}})},
    '/images/drafts/{setId}/variants/{name}':{post:post('Upload at most 1 MiB directly to the SenseNet draft. Journal stores the variant SHA/size, never bytes. App writes one stock File per dimension key; uncertain uploads reconcile actual repository bytes without redispatch.',{type:'object',additionalProperties:false,required:['ownerId','variant','bytesBase64'],properties:{ownerId:{type:'integer',minimum:1},variant:{$ref:'#/components/schemas/ImageVariantUpload'},bytesBase64:{type:'string',contentEncoding:'base64',maxLength:4*Math.ceil(IMAGE_LIMITS.variantBytes/3)}}})},
    '/images/drafts/{setId}/seal':{post:post('Seal a complete 1..3-file manifest. App checks bounded file signatures, MIME, dimensions, size, SHA and current original hashes before marking Folder.Description complete. This is a logical seal; native authors can still edit standard Files.',{type:'object',additionalProperties:false,required:['ownerId','variants'],properties:{ownerId:{type:'integer',minimum:1},variants:{type:'array',minItems:1,maxItems:3,items:{$ref:'#/components/schemas/ImageVariant'}}}})},
    '/images/drafts/{setId}/delete':{post:post('Delete an inactive draft or sealed generation after owner Save and stock generation/child Delete checks. Clear the active presentation in a separate reviewed plan first. Originals are preserved.',{type:'object',additionalProperties:false,required:['ownerId'],properties:{ownerId:{type:'integer',minimum:1}}})},
    '/images/{ownerId}/{generationId}/{name}':{get:{...get('Read exactly one current active variant with the original caller. Current owner/file access is checked; app validates the selected file hash and rechecks the pointer. Published copies follow owner ACL independently of later source changes. No admin credential or image transfer storage.'),responses:{...responses,200:{description:'Bounded image bytes; no-store.',content:{'image/png':{schema:{type:'string',format:'binary'}},'image/jpeg':{schema:{type:'string',format:'binary'}},'image/webp':{schema:{type:'string',format:'binary'}}}}}}},
    '/edits':{post:{
      ...post('Scoped grant only. Direct edits, up to 50 writes per call. Send an order alone with all IDs. If remaining is positive, send the same order with a new UUID after the confirmed response. Group deletes separately. Send {} with the original key to read its receipt without dispatching writes.',
        {type:'object',additionalProperties:false,properties:{commands:{type:'array',minItems:1,maxItems:50,items:{$ref:'#/components/schemas/Edit'}}}}),
      parameters:[...binding,{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',format:'uuid'}}],
      responses:{...responses,207:{description:'Partial or uncertain write. Inspect completed commands and reload before continuing.'}},
    }},
    '/plans':{post:post('Read-only preview. Validates the complete target/permission set and stores a private durable plan; zero repository writes.',{type:'object',additionalProperties:false,required:['commands'],properties:{commands:{type:'array',minItems:1,maxItems:5000,items:{$ref:'#/components/schemas/Command'}}}})},
    '/plans/{id}/apply':{post:{...post('Explicitly apply a saved plan. Saved plans use a durable application coordinator and gateway intents/results across restart. Raw repository admin writes are outside this boundary. Batches, full order and fields+cover are not atomic. HTTP 207 reports completed/notApplied/conflicted targets; retrySamePlan signals an uncertain outcome which must be checked with the original saved plan/key without redispatch.',{type:'object',additionalProperties:false}),parameters:[...binding,{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_.:-]{8,128}$'}}],responses:{...responses,207:{description:'Partial result; inspect completed, notApplied and conflicted.'}}}},
    '/providers/books/search':{post:post('Search configured OpenLibrary/GoogleBooks after library read authorization.',{type:'object',required:['query'],properties:{query:{type:'string',maxLength:500},sources:{type:'array',items:{enum:['openlibrary','googlebooks']}},limit:{type:'integer'}}})},
    '/providers/books/details':{post:post('Read a selected book provider record.',{type:'object',required:['source','externalId'],properties:{source:{enum:['openlibrary','googlebooks']},externalId:{type:'string'}}})},
    '/providers/media/lookup':{post:post('Preview metadata directly for a saved media ID. The server checks library access and Edit permission and uses the stored identity. Provider keys stay server-side.',{type:'object',required:['mediaItem'],properties:{mediaItem:{type:'object',required:['Id'],properties:{Id:{type:'integer',minimum:1}}},baseline:{type:'object',properties:{VersionId:{type:['integer','null']},ModificationDate:{type:'string'}}},bookSources:{type:'array',default:['openlibrary'],items:{enum:['openlibrary','googlebooks']}},preferredSources:{type:'array',default:DEFAULT_MEDIA_SOURCES,items:{enum:MEDIA_SOURCES},description:'Trakt is used only when explicitly selected.'}}})},
    '/providers/trakt/list':{post:post('Read the existing Trakt list-items path. Library MediaItem create and entry-write scope are required before provider fetch.',{type:'object',required:['username','listSlug'],properties:{username:{type:'string'},listSlug:{type:'string'}}})},
    '/exchange/{timelineId}/export':{get:{...get('Export the active 19-column TSV+cover ZIP. Existing local media IDs; no cross-repository portability claim.'),responses:{...responses,200:{description:'Timeline ZIP; skipped covers count in X-Timeline-Skipped-Covers.',content:{'application/zip':{schema:{type:'string',format:'binary'}}}}}}},
    '/exchange/{timelineId}/preview':{post:{description:'Prepare active ZIP import into an existing timeline. All targets/cover rights and revisions are preflighted. Then apply its returned plan with explicit approval.',parameters:binding,requestBody:{required:true,content:{'application/zip':{schema:{type:'string',format:'binary'}}}},responses}},
    '/jobs/{id}':{get:get('Poll an owned job. HTTP 202 is pending; the terminal response preserves the original operation HTTP status/body, including partial and uncertain receipts. Current credential and result Open rights are rechecked.')},
    '/jobs/{id}/cancel':{post:post('Cancel only an owned job. Cancellation is checked before every later repository write; dispatched writes require receipt recovery.',{type:'object',additionalProperties:false})},
    '/uploads':{post:post('Create one private 15-minute upload reserved for an exact target, revision, size and SHA-256. Current caller scope and target permissions apply.',{type:'object',additionalProperties:false,required:['kind','targetId','size','sha256'],properties:{kind:{enum:['cover','zip']},targetId:{type:'integer',minimum:1},size:{type:'integer',minimum:1,maximum:67108864},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'},mimeType:{enum:['image/png','image/jpeg','image/webp','application/zip']},fileName:{type:'string',maxLength:100},expectedRevision:{type:'string',pattern:'^sha256:[0-9a-f]{64}$'}}})},
    '/uploads/{id}/chunks/{index}':{post:{description:'Upload one immutable octet-stream chunk, at most 2 MiB. Identical replay is allowed; conflicting replay fails.',parameters:binding,requestBody:{required:true,content:{'application/octet-stream':{schema:{type:'string',format:'binary'}}}},responses}},
    '/uploads/{id}/complete':{post:post('Verify all chunks, full size, SHA-256 and format signature before use. Each phase checks the original principal and current permissions.',{type:'object',additionalProperties:false})},
    '/downloads/{id}/chunks/{index}':{get:{...get('Read one private download chunk. Every original target Open right and credential is checked again; no public storage URL is exposed.'),responses:{...responses,200:{description:'Verified binary chunk',content:{'application/octet-stream':{schema:{type:'string',format:'binary'}}}}}}},
  };
  paths['/images/resume'].post.responses = { ...responses, 200: {
    description: 'Current authorized draft and verified files, in ascending width order. Rebuild the preview with the original recipe and verify source stamps before uploading missing sizes.',
    ...json({ type: 'object', required: ['data'], properties: { data: {
      type: 'object', required: ['ownerId', 'setId', 'generationId', 'ownerRevision', 'manifest', 'uploaded'],
      properties: {
        ...paths['/images/resume'].post.requestBody.content['application/json'].schema.properties,
        ownerRevision: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' },
        manifest: { $ref: '#/components/schemas/ImageManifest' },
        uploaded: { type: 'array', maxItems: 3, items: { $ref: '#/components/schemas/ImageVariant' } },
      },
    } } }),
  } };
  paths['/images/recovery/pending'].get.responses = { ...responses, 200: { description: 'Current authenticated backend account and its own owner-authorized pending drafts. Clear means this account has no pending work; foreign drafts neither appear nor change discovery availability.', ...json({ type:'object', additionalProperties:false, required:['data','account','pendingState'], properties:{
    account:{type:'object',additionalProperties:false,required:['id','name'],properties:{id:{type:'integer',minimum:1},name:{type:'string',maxLength:500}}},
    pendingState:{enum:['clear','recoverable','unavailable']},
    data:{ type:'array', maxItems:100, items:{ type:'object', additionalProperties:false, required:['operationId','ownerId','title','action','idempotencyKey','requestIds'], properties:{ operationId:{type:'string',format:'uuid'}, ownerId:{type:'integer',minimum:1}, title:{type:'string',maxLength:500}, action:{enum:['image-draft','image-variant']}, idempotencyKey:{type:'string',pattern:'^[0-9a-fA-F-]{36}:(draft|w[1-9][0-9]{0,3})$'}, requestIds:{type:'array',maxItems:200,uniqueItems:true,items:{type:'string',format:'uuid'}}, requestReferenceRequired:{const:true} }, allOf:[{if:{required:['requestReferenceRequired']},then:{properties:{requestIds:{maxItems:0}}}}] } }, unsupportedPending:{const:true} },
    allOf:[{if:{properties:{pendingState:{const:'recoverable'}}},then:{properties:{data:{minItems:1}}},else:{properties:{data:{maxItems:0}}}},{if:{properties:{pendingState:{const:'clear'}}},then:{not:{required:['unsupportedPending']}}}]
  }) } };
  paths['/images/preview-sources'].post.responses = { ...responses, 200: { description: 'Fresh caller-readable source metadata and exact owner revision.', ...json({ type:'object', required:['data'], properties:{ data:{ type:'object', required:['owner','sources'], properties:{ owner:{ type:'object', required:['Id','revision'], properties:{ Id:{type:'integer',minimum:1}, revision:{type:'string',pattern:'^sha256:[a-f0-9]{64}$'} } }, sources:{ type:'array', minItems:1, maxItems:MAX_POSTER_SOURCES, items:{ type:'object', additionalProperties:false, required:['id','url','version'], properties:{ id:{type:'integer',minimum:1}, url:{type:'string',pattern:'^/api/v1/content/[1-9][0-9]*/cover$'}, version:{type:'string',pattern:'^sha256:[a-f0-9]{64}$'} } } } } } } }) } };
  const pending = {description:'Accepted background work, not a completed write. Poll GET /jobs/{id} with the original credential.',...json({type:'object',required:['job','pending'],properties:{job:{type:'object',required:['id','state'],properties:{id:{type:'string',format:'uuid'},state:{type:'string'}}},pending:{const:true}}})};
  for(const [route,item] of Object.entries(paths)) {
    const parameters=[...route.matchAll(/\{([^}]+)\}/g)].map(([,name])=>({in:'path',name,required:true,schema:name==='type'?{enum:['Timeline','MediaItem','BookMediaItem','TimelineEntry']}:name==='name'?{type:'string',pattern:'^w[1-9][0-9]{0,3}$'}:['timelineId','ownerId','setId','index'].includes(name)||route.startsWith('/content/')?{type:'integer',minimum:name==='index'?0:1}:{type:'string',format:'uuid'}}));
    if(parameters.length)item.parameters=parameters;
    for(const [method,operation] of Object.entries(item))if(['get','post'].includes(method) && (route==='/plans'||route==='/plans/{id}/apply'||(route.startsWith('/providers/')&&route!=='/providers/media/lookup')||route.startsWith('/exchange/')||route==='/jobs/{id}'||route==='/jobs/{id}/cancel'))operation.responses={...operation.responses,202:pending};
  }
  for (const route of ['/images/drafts','/images/drafts/{setId}/variants/{name}','/images/drafts/{setId}/seal','/images/drafts/{setId}/delete']) {
    const operation = paths[route].post;
    operation.parameters = [...operation.parameters, { name:'Idempotency-Key', in:'header', required:true, schema:{type:'string',pattern:'^[A-Za-z0-9_.:-]{8,128}$'} }];
    operation.requestBody['x-max-bytes'] = route.includes('/variants/') ? 1500000 : 32768;
  }
  paths['/images/recovery'].post.parameters=[...binding,{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string',pattern:'^[A-Za-z0-9_.:-]{8,128}$'}}];
  paths['/images/drafts'].post.responses={...responses,201:{description:'Caller-owned SenseNet draft metadata',...json({type:'object',required:['data'],properties:{data:{type:'object',required:['setId','generationId','manifest','sealed','ownerRevision'],properties:{setId:{type:'integer',minimum:1},generationId:{type:'string',format:'uuid'},manifest:{$ref:'#/components/schemas/ImageManifest'},sealed:{const:false},ownerRevision:{type:'string',pattern:'^sha256:[0-9a-f]{64}$'}}}}})}};
  for (const route of ['/images/drafts', '/images/drafts/{setId}/seal', '/images/drafts/{setId}/delete']) {
    const operation = paths[route].post;
    operation.responses = { ...operation.responses, 202: pending };
    operation.description += ' Metadata-only background work: retain the same Idempotency-Key and poll the owned job. An identical retry shares its in-flight job; a platform retry never repeats execution. Image bytes are not stored in the app job journal.';
  }
  paths['/images/recovery'].post.requestBody.content['application/json'].schema.properties.abandon = { const: true, description: 'Explicitly close an unconfirmed stopped attempt without repository writes. Requires confirmStopped and the exact stoppedRequestId. Partial files are preserved; a successful or terminal receipt is never overwritten.' };
  paths['/exchange/{timelineId}/preview'].post.requestBody.content['application/json']={schema:{type:'object',additionalProperties:false,required:['uploadId'],properties:{uploadId:{type:'string',format:'uuid'}}}};
  for (const route of ['timelines','media','books','entries']) paths['/'+route]={get:{...get('Stable ID pagination and ACL-filtered application search.'),parameters:[...binding,...['skip','top','timelineId'].map(name=>({name,in:'query',schema:{type:'integer',minimum:name==='skip'?0:1,maximum:name==='top'?100:undefined}})),{name:'search',in:'query',schema:{type:'string',maxLength:200}},{name:'includeHidden',in:'query',schema:{type:'boolean'}}]}};
  for (const [route,item] of Object.entries(paths)) for(const method of ['get','post']) {
    const operation=item[method];if(!operation)continue;
    if(operation.requestBody)operation.requestBody['x-max-bytes']=['/images/recovery','/images/preview-sources'].includes(route)?16384:route.startsWith('/images/drafts')?route.includes('/variants/')?1500000:32768:route==='/uploads/{id}/chunks/{index}'?limits.chunkBytes:route==='/uploads'||route==='/uploads/{id}/complete'?16384:limits.jsonBytes;
    if (route === '/progress/{timelineId}') {
      if (operation.requestBody) operation.requestBody['x-max-bytes'] = 16384;
      continue;
    }
    if (route === '/images/resume') operation.requestBody['x-max-bytes'] = 1024;
    if(['/capabilities','/openapi.json','/images/resume','/images/recovery/pending','/uploads','/uploads/{id}/chunks/{index}','/uploads/{id}/complete','/downloads/{id}/chunks/{index}'].includes(route))continue;
    const success=operation.responses[200];
    const original=success?.content?.['application/json']?.schema;
    operation.responses={...operation.responses,200:{...success,description:(success?.description||'Success')+`. Bodies above ${limits.inlineBytes} bytes return an owned download manifest; read its authenticated chunks.`,content:{...success?.content,'application/json':{schema:original?{anyOf:[original,{$ref:'#/components/schemas/DownloadManifest'}]}:{$ref:'#/components/schemas/DownloadManifest'}}}}};
    if(operation.responses[207])operation.responses[207]={...operation.responses[207],...json({anyOf:[{type:'object'},{$ref:'#/components/schemas/DownloadManifest'}]})};
    if(route.startsWith('/jobs/'))operation.responses[200].content['application/zip']={schema:{type:'string',format:'binary'}};
  }
  paths['/uploads'].post.requestBody.content['application/json'].schema={$ref:'#/components/schemas/UploadRequest'};
  paths['/uploads'].post.responses={...responses,201:{description:'Reserved private upload; send exact chunks and complete it before use.',...json({type:'object',required:['upload'],properties:{upload:{$ref:'#/components/schemas/TransferDescriptor'}}})}};
  delete paths['/uploads'].post.responses[200];
  paths['/uploads/{id}/complete'].post.responses={...responses,200:{description:'Verified private upload ready for this original principal and target.',...json({type:'object',required:['upload'],properties:{upload:{$ref:'#/components/schemas/TransferDescriptor'}}})}};
  const fields = Object.fromEntries(Object.entries(FIELDS).map(([type,names])=>[type+'Fields',{type:'object',additionalProperties:false,properties:Object.fromEntries(names.map(name=>[name,fieldSchema(name)]))}]));
  const target = {targetId:{type:'integer',minimum:1},expectedRevision:{type:'string',pattern:'^sha256:[0-9a-f]{64}$'}};
  const variant=(action,properties,required)=>({type:'object',additionalProperties:false,required:['action',...required],properties:{action:{const:action},...properties}});
  const fieldChoice={anyOf:Object.keys(FIELDS).map(type=>({$ref:'#/components/schemas/'+type+'Fields'}))};
  const metadataProposal={type:'object',required:['fields','sources'],properties:{fields:fieldChoice,sources:{type:'array',minItems:1,maxItems:20,items:{type:'object',required:['url','confidence','note'],properties:{url:{type:'string',format:'uri'},confidence:{type:'number',minimum:0,maximum:1},note:{type:'string',maxLength:2000}}}}}};
  const fieldSubset=names=>({type:'object',additionalProperties:false,minProperties:1,properties:Object.fromEntries(names.map(name=>[name,fieldSchema(name)]))});
  const byteSources={anyOf:[{required:['bytesBase64'],not:{required:['uploadId']}},{required:['uploadId'],not:{required:['bytesBase64']}}]};
  const coverProperties={bytesBase64:{type:'string',contentEncoding:'base64',minLength:1,maxLength:limits.jsonBytes,description:`Entire inline JSON request is limited to ${limits.jsonBytes} bytes. Use an owned uploadId for larger images; decoded image maximum is ${limits.coverBytes} bytes.`},uploadId:{type:'string',format:'uuid',description:'Completed cover upload owned by this exact principal and matching target, revision, MIME type and file name.'},mimeType:{enum:['image/png','image/jpeg','image/webp']},fileName:{type:'string',minLength:1,maxLength:100}};
  const transferProperties={id:{type:'string',format:'uuid'},size:{type:'integer',minimum:1,maximum:limits.zipBytes},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'},chunkSize:{const:limits.chunkBytes},chunks:{type:'integer',minimum:1,maximum:Math.ceil(limits.zipBytes/limits.chunkBytes)},expiresAt:{type:'string',format:'date-time'}};
  const transferRequired=Object.keys(transferProperties);
  const uploadProperties={targetId:{type:'integer',minimum:1},size:{type:'integer',minimum:1},sha256:transferProperties.sha256,fileName:{type:'string',minLength:1,maxLength:100},expectedRevision:target.expectedRevision};
  const uploadVariant=(kind,maximum,mimeType,required)=>({type:'object',additionalProperties:false,required:['kind','targetId','size','sha256',...required],properties:{...uploadProperties,kind:{const:kind},size:{...uploadProperties.size,maximum},mimeType}});
  const imageVariantProperties = {name:{type:'string',pattern:'^w[1-9][0-9]{0,3}$'},width:{type:'integer',minimum:1,maximum:4096},height:{type:'integer',minimum:1,maximum:4096},mimeType:{enum:['image/png','image/jpeg','image/webp']},byteLength:{type:'integer',minimum:1,maximum:IMAGE_LIMITS.variantBytes},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'}};
  return {openapi:'3.1.0',info:{title:'Timeline Theories native content API',version:'1.0.0'},servers:[{url:'/api/v1'}],'x-timeline-limits':limits,security:[{scopedBearer:[]}],paths,components:{securitySchemes:{scopedBearer:{type:'http',scheme:'bearer',description:'Issued revocable tta_ credential, bound to the configured repo/auth/project and actual backend user.'}},schemas:{...fields,
  CoverSource:{type:'object',additionalProperties:false,required:['mimeType'],properties:coverProperties,...byteSources},
  ImageVariantUpload:{type:'object',additionalProperties:false,required:Object.keys(imageVariantProperties),properties:imageVariantProperties},
  ImageVariant:{type:'object',additionalProperties:false,required:['id',...Object.keys(imageVariantProperties)],properties:{id:{type:'integer',minimum:1},...imageVariantProperties}},
  ImageManifest:{type:'object',additionalProperties:false,required:['schemaVersion','kind','projectPath','ownerId','generationId','sourceIds','sourceStamps','recipe','variants'],properties:{schemaVersion:{const:1},kind:{enum:['timeline-composite','media-sizes']},projectPath:{type:'string'},ownerId:{type:'integer',minimum:1},generationId:{type:'string',format:'uuid'},sourceIds:{type:'array',minItems:1,maxItems:MAX_POSTER_SOURCES,uniqueItems:true,items:{type:'integer',minimum:1}},sourceStamps:{type:'array',minItems:1,maxItems:MAX_POSTER_SOURCES,items:{type:'object',additionalProperties:false,required:['id','stamp'],properties:{id:{type:'integer',minimum:1},stamp:{type:'string',pattern:'^[0-9a-f]{64}$'}}}},recipe:{type:'object',additionalProperties:false,required:['template','sourceIds'],properties:{template:{enum:['poster-strip-v1','media-sizes-v1']},sourceIds:{type:'array',minItems:1,maxItems:MAX_POSTER_SOURCES,uniqueItems:true,items:{type:'integer',minimum:1}},seed:{type:'integer',minimum:0,maximum:2147483647}}},variants:{type:'array',maxItems:3,items:{$ref:'#/components/schemas/ImageVariant'}}}},
  UploadRequest:{oneOf:[uploadVariant('cover',limits.coverBytes,coverProperties.mimeType,['expectedRevision','mimeType']),uploadVariant('zip',limits.zipBytes,{const:'application/zip'},[])]},
  TransferDescriptor:{type:'object',additionalProperties:false,required:transferRequired,properties:{...transferProperties,complete:{const:true}}},
  DownloadManifest:{type:'object',additionalProperties:false,required:['download'],properties:{download:{type:'object',additionalProperties:false,required:[...transferRequired,'contentType','status','headers'],properties:{...transferProperties,contentType:{type:'string',minLength:1},status:{type:'integer',minimum:200,maximum:599},headers:{type:'object',additionalProperties:{type:'string'}}}}}},
  Edit:{oneOf:[
    variant('delete',{targetId:target.targetId,type:{enum:Object.keys(FIELDS)},path:{type:'string',minLength:1}},['targetId','type','path']),
    variant('fill-metadata',{targetId:target.targetId,proposal:{...metadataProposal,properties:{...metadataProposal.properties,fields:fieldSubset(METADATA_FILL_FIELDS)}}},['targetId','proposal']),
    variant('fill-description',{targetId:target.targetId,description:{type:'string',minLength:1,maxLength:100000}},['targetId','description']),
    variant('fill-cover',{targetId:target.targetId,bytesBase64:coverProperties.bytesBase64,mimeType:coverProperties.mimeType,fileName:coverProperties.fileName},['targetId','mimeType','bytesBase64']),
    variant('create',{type:{enum:['Timeline','MediaItem','BookMediaItem']},fields:fieldChoice},['type','fields']),
    variant('create',{type:{const:'TimelineEntry'},parentId:target.targetId,fields:fieldChoice},['type','parentId','fields']),
    variant('update',{targetId:target.targetId,fields:fieldChoice},['targetId','fields']),
    variant('update',{...target,fields:fieldSubset(REVIEWED_ENTRY_FIELDS)},['targetId','fields','expectedRevision']),
    variant('cover',{targetId:target.targetId,bytesBase64:coverProperties.bytesBase64,mimeType:coverProperties.mimeType,fileName:coverProperties.fileName},['targetId','mimeType','bytesBase64']),
    variant('order',{timelineId:target.targetId,ids:{type:'array',minItems:1,maxItems:5000,uniqueItems:true,items:target.targetId}},['timelineId','ids']),
  ]},
  Command:{oneOf:[
    variant('create',{type:{enum:Object.keys(FIELDS)},parentId:{type:'integer',minimum:1},fields:fieldChoice},['type','fields']),
    variant('update',{...target,fields:fieldChoice},['targetId','expectedRevision','fields']),
    variant('delete',target,['targetId','expectedRevision']),
    {...variant('cover',{...target,...coverProperties},['targetId','expectedRevision','mimeType']),...byteSources},
    variant('cover-presentation',{...target,setId:{type:['integer','null'],minimum:1}},['targetId','expectedRevision','setId']),
    variant('order',{timelineId:{type:'integer',minimum:1},entries:{type:'array',minItems:1,maxItems:5000,items:{type:'object',additionalProperties:false,required:['id','revision'],properties:{id:{type:'integer',minimum:1},revision:{type:'string',pattern:'^sha256:[0-9a-f]{64}$'}}}}},['timelineId','entries']),
    variant('metadata',{...target,overwrite:{type:'boolean',default:false},cover:{$ref:'#/components/schemas/CoverSource'},proposal:metadataProposal},['targetId','expectedRevision','proposal']),
  ]}}}};
}
function fieldSchema(name) {
  if (CHOICES[name]) return name==='Genre'?{oneOf:[{enum:CHOICES[name]},{type:'array',items:{enum:CHOICES[name]}}]}:{oneOf:[{enum:[...CHOICES[name],'']},{type:'array',maxItems:1,items:{enum:[...CHOICES[name],'']}}]};
  if (['IsVisible','IsOptional'].includes(name)) return {type:'boolean'};
  if (['MediaItem','Position','ReleaseOrderPosition','Year','Duration','Rating','PublicationYear','BookSeriesNumber'].includes(name)) return {type:'integer',minimum:['MediaItem','BookSeriesNumber'].includes(name)?1:0};
  if (['ReleaseDate','ChronologicalDate'].includes(name)) return {type:['string','null'],description:'ISO 8601 date or null.'};
  return {type:'string'};
}
