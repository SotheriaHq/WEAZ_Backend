const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {CollectionsService}=require('../src/collections/collections.service');
const {DESIGN_MAX_MEDIA_COUNT}=require('../src/collections/dto/create-collection.dto');
const {TagIndexService}=require('../src/tags/tag-index.service');
const {CategoriesService}=require('../src/categories/categories.service');
const {LegacyCollectionDesignAdapter}=require('../src/designs/adapters/legacy-collection-design.adapter');
const {FinalizeDesignUploadDto}=require('../src/designs/dto/finalize-design-upload.dto');
const {plainToInstance}=require('class-transformer');
const {validateSync}=require('class-validator');

module.exports=async({prisma,integrity,owner,admin,brandId,markStage=()=>{}})=>{
  markStage('manifest:setup');
  const [{name}]=await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_checkout_media_[a-f0-9]{32}$/.test(name));
  assert.equal(DESIGN_MAX_MEDIA_COUNT,6);
  const slots=['FRONT','BACK','LEFT_SIDE','RIGHT_SIDE','DETAIL','ON_MODEL'];
  const id=randomUUID(),token=randomUUID();
  const makeFile=()=>{const fileId=randomUUID(),key='POST_IMAGE/'+owner+'/final/'+fileId+'/fixture.jpg';return {id:fileId,userId:owner,
    originalName:'fixture.jpg',fileName:'fixture.jpg',s3Key:key,s3Url:'https://example.invalid/'+key,fileType:'POST_IMAGE',mimeType:'image/jpeg',size:100,processingStatus:'READY'};};
  markStage('manifest:original-media-and-cover');
  const originals=slots.map(()=>makeFile());
  await prisma.fileUpload.createMany({data:originals});
  await prisma.collection.create({data:{id,ownerId:owner,domain:'DESIGN',title:'Atomic design original',status:'DRAFT',draftVersion:0,minPrice:100,maxPrice:300}});
  const rows=originals.map((file,i)=>({id:randomUUID(),collectionId:id,fileUploadId:file.id,viewSlot:slots[i],orderIndex:i,mediaType:'POST_IMAGE',
    reviewStatus:'APPROVED',createdById:owner,brandId}));
  await prisma.collectionMedia.createMany({data:rows});
  await prisma.collection.update({where:{id},data:{coverMediaId:rows[0].id}});
  await prisma.collectionDraftSession.create({data:{id:randomUUID(),collectionId:id,ownerId:owner,sessionToken:token,isActive:true,lastHeartbeatAt:new Date(),expiresAt:new Date(Date.now()+600000)}});
  // A historical snapshot references one old file, while another is truly detached after replacement.
  await prisma.contentSubmission.create({data:{id:randomUUID(),entityType:'DESIGN',legacyCollectionId:id,brandId,submittedById:owner,status:'SUPERSEDED',
    contentSnapshot:{fixtureFile:originals[0].id,fixtureKey:originals[0].s3Key}}});
  markStage('manifest:staged-upload-setup');
  const newFiles=[makeFile(),makeFile()];
  await prisma.fileUpload.createMany({data:newFiles});
  const sourceKeys=newFiles.map(file=>'POST_IMAGE/'+owner+'/input/'+file.id+'/fixture.jpg');
  await prisma.presignedUpload.createMany({data:newFiles.map((file,i)=>({id:file.id,userId:owner,collectionId:id,originalName:'fixture.jpg',
    contentType:'image/jpeg',fileType:'POST_IMAGE',s3Key:sourceKeys[i],status:'USED',viewSlot:slots[i],expiresAt:new Date(Date.now()+600000),finalizedAt:new Date()}))});
  let uploadCalls=0,presignCalls=0,providerCalls=0,failTransfer=false;
  const storage={
    createPresignedUploads:async(actor,requests)=>{presignCalls++;assert.equal(actor,owner);assert.equal(requests.length,2);
      return requests.map((r,i)=>({fileId:newFiles[i].id,key:sourceKeys[i],url:'https://example.invalid/upload',expiresIn:600}));},
    createFileRecordFromPresign:async(fileId,actor,key,mime,size)=>{uploadCalls++;assert.equal(actor,owner);
      if(failTransfer)throw Error('Synthetic transfer validation failed');
      const i=newFiles.findIndex(file=>file.id===fileId);assert(i>=0);assert.equal(key,sourceKeys[i]);
      return prisma.fileUpload.findUniqueOrThrow({where:{id:fileId}});},
    deleteS3ObjectByKey:async()=>{providerCalls++;throw Error('No provider operation permitted');},
    deleteS3ObjectsByKeys:async()=>{providerCalls++;throw Error('No provider operation permitted');},
  };
  const helpers={validateFileSpec:async()=>{},determineFileType:()=> 'POST_IMAGE'};
  const service=new CollectionsService(prisma,helpers,{},storage,{});
  service.contentIntegrity=integrity;
  service.tagIndex=new TagIndexService(prisma);
  service.categoriesService=new CategoriesService(prisma,{});
  const base=rows.map(row=>row.id);
  const edit={baseMediaIds:base,retainedMediaIds:base.slice(2),draftVersion:0,draftSessionToken:token};
  const specs=slots.slice(0,2).map(viewSlot=>({name:'fixture.jpg',type:'image/jpeg',size:100,fileType:'POST_IMAGE',viewSlot}));
  const before=async()=>({collection:await prisma.collection.findUniqueOrThrow({where:{id}}),media:await prisma.collectionMedia.findMany({where:{collectionId:id},orderBy:[{orderIndex:'asc'},{id:'asc'}]})});
  const baseline=await before();
  // Real transaction authorization: CATALOG_WRITE-only delegate cannot remove old media.
  const {assertDesignManifestAuthority}=require('../src/collections/design-media-manifest');
  const {lockContentReviewTarget}=require('../src/content-integrity/content-review-lock');
  const {BRAND_PERMISSIONS}=require('../src/brands/permissions/brand-permissions');
  markStage('manifest:session-and-delegate-authority');
  const member=await prisma.brandMember.create({data:{id:randomUUID(),brandId,userId:admin,role:'VIEWER',status:'ACTIVE'}});
  await prisma.brandPermissionGrant.create({data:{id:randomUUID(),brandMemberId:member.id,permissionCode:BRAND_PERMISSIONS.CATALOG_WRITE}});
  const delegateToken=randomUUID(),delegateSession=randomUUID();
  await prisma.collectionDraftSession.create({data:{id:delegateSession,collectionId:id,ownerId:admin,sessionToken:delegateToken,isActive:true,lastHeartbeatAt:new Date(),expiresAt:new Date(Date.now()+600000)}});
  const authority=(actor,session,removes)=>prisma.$transaction(async tx=>{
    await lockContentReviewTarget(tx,{legacyCollectionId:id});
    return assertDesignManifestAuthority(tx,await tx.collection.findUniqueOrThrow({where:{id}}),actor,0,session,removes);
  });
  await assert.rejects(authority(owner,token,false),/Design media changed/);
  await prisma.collectionDraftSession.updateMany({where:{sessionToken:token},data:{isActive:false}});
  await assert.rejects(authority(admin,token,false),/Design media changed/);
  assert.equal(await authority(admin,delegateToken,false),brandId);
  await assert.rejects(authority(admin,delegateToken,true),error=>error.getStatus()===403);
  await prisma.collectionDraftSession.delete({where:{id:delegateSession}});
  await prisma.brandMember.delete({where:{id:member.id}});
  await prisma.collectionDraftSession.updateMany({where:{sessionToken:token},data:{isActive:true}});
  assert.deepEqual(await before(),baseline);
  markStage('manifest:initialization');
  await assert.rejects(service.initializeCollectionMediaUploads(id,owner,specs,'design'),/exceed/);
  await assert.rejects(service.initializeCollectionMediaUploads(id,owner,specs,'design',{...edit,retainedMediaIds:base}),/Invalid design media manifest/);
  await assert.rejects(service.initializeCollectionMediaUploads(id,owner,specs,'design',{...edit,draftSessionToken:randomUUID()}),/Design media changed/);
  await assert.rejects(service.initializeCollectionMediaUploads(id,admin,specs,'design',edit));
  assert.equal(presignCalls,0);
  await service.initializeCollectionMediaUploads(id,owner,specs,'design',edit);
  assert.equal(presignCalls,1);assert.deepEqual(await before(),baseline);
  const items=[...newFiles.map((f,i)=>({uploadId:f.id,viewSlot:slots[i]})),...rows.slice(2).map(row=>({mediaId:row.id,viewSlot:row.viewSlot}))];
  const completions=newFiles.map((f,i)=>({fileId:f.id,s3Key:sourceKeys[i],actualMimeType:'image/jpeg',actualSize:100,viewSlot:slots[i]}));
  const dto={action:'draft',draftVersion:0,draftSessionToken:token,coverIndex:1,mediaManifest:{baseMediaIds:base,items},completions,
    collectionMetadata:{title:'Atomic design replacement',minPrice:150}};
  const run=(body=dto,actor=owner)=>service.finalizeCollection(id,actor,body,'design');
  const adapter=new LegacyCollectionDesignAdapter();
  const runDesign=(body=dto)=>{
    const {collectionMetadata,...rest}=body;
    const incoming=plainToInstance(FinalizeDesignUploadDto,{...rest,designMetadata:collectionMetadata});
    assert.deepEqual(validateSync(incoming,{whitelist:true,forbidNonWhitelisted:true}),[],'Actual Design DTO must validate');
    return run(adapter.toLegacyFinalizePayload(incoming));
  };
  const invalidPrice=error=>error?.getStatus?.()===400&&error?.getResponse?.().code==='PRICE_RANGE_INVALID';
  markStage('manifest:finalization-preflight');
  await assert.rejects(run({...dto,mediaManifest:{...dto.mediaManifest,baseMediaIds:[...base].reverse()}}),/Design media changed/);
  await assert.rejects(run({...dto,coverIndex:6}),/Invalid design media manifest/);
  await assert.rejects(run({...dto,draftVersion:1}),/Design media changed/);
  await assert.rejects(run({...dto,draftSessionToken:randomUUID()}),/Design media changed/);
  await assert.rejects(run({...dto,mediaManifest:{...dto.mediaManifest,items:[items[0],{...items[1],viewSlot:items[0].viewSlot},...items.slice(2)]}}),/Invalid design media manifest/);
  await assert.rejects(run(dto,admin));
  // One-sided price updates must be validated against the locked persisted counterpart.
  await assert.rejects(runDesign({...dto,collectionMetadata:{minPrice:301}}),invalidPrice);
  await assert.rejects(runDesign({...dto,collectionMetadata:{maxPrice:99}}),invalidPrice);
  await assert.rejects(runDesign({...dto,collectionMetadata:{minPrice:250,maxPrice:100}}),invalidPrice);
  await assert.rejects(run({...dto,collectionMetadata:{minPrice:-1}}),invalidPrice);
  await assert.rejects(run({...dto,collectionMetadata:{minPrice:Infinity}}),invalidPrice);
  assert.equal(uploadCalls,0);assert.deepEqual(await before(),baseline);
  markStage('manifest:status-session-moderation');
  await prisma.collection.update({where:{id},data:{status:'IN_REVIEW'}});
  await assert.rejects(run(),/Withdraw this design from review/);
  await prisma.collection.update({where:{id},data:{status:'PUBLISHED'}});
  await assert.rejects(run(),/Current media was kept/);
  await prisma.collection.update({where:{id},data:{status:'DRAFT'}});
  for(const status of ['CHANGES_REQUESTED','REJECTED','FAILED']){
    await prisma.collection.update({where:{id},data:{status}});
    await assert.rejects(run({...dto,draftSessionToken:undefined}),/Design media changed/);
    await assert.rejects(service.checkDraftConflict(id,owner,'fixture',false,token),/not a draft/);
    await prisma.collectionDraftSession.updateMany({where:{sessionToken:token},data:{isActive:false}});
    const session=await service.checkDraftConflict(id,owner,'fixture',false,undefined,true);
    assert.notEqual(session.sessionToken,token);assert.equal(session.hasConflict,false);
    assert.equal(await authority(owner,session.sessionToken,false),brandId);
    await prisma.collectionDraftSession.updateMany({where:{sessionToken:session.sessionToken},data:{isActive:false}});
    await prisma.collectionDraftSession.updateMany({where:{sessionToken:token},data:{isActive:true,lastHeartbeatAt:new Date()}});
  }
  await prisma.collection.update({where:{id},data:{status:'DRAFT'}});
  // The audit table is append-only: keep a separate permanently blocked
  // synthetic design so the main eligible manifest need not fake a release.
  const moderationId=randomUUID(),blockedId=randomUUID(),blockedToken=randomUUID(),blockedMediaId=randomUUID();
  const blockedFile=makeFile(),blockedUpload=makeFile();
  const blockedKey='POST_IMAGE/'+owner+'/input/'+blockedUpload.id+'/fixture.jpg';
  await prisma.fileUpload.createMany({data:[blockedFile,blockedUpload]});
  await prisma.collection.create({data:{id:blockedId,ownerId:owner,domain:'DESIGN',title:'Moderation locked manifest fixture',status:'DRAFT',draftVersion:0}});
  await prisma.collectionMedia.create({data:{id:blockedMediaId,collectionId:blockedId,fileUploadId:blockedFile.id,viewSlot:'FRONT',orderIndex:0,mediaType:'POST_IMAGE',reviewStatus:'APPROVED',createdById:owner,brandId}});
  await prisma.collection.update({where:{id:blockedId},data:{coverMediaId:blockedMediaId}});
  await prisma.collectionDraftSession.create({data:{id:randomUUID(),collectionId:blockedId,ownerId:owner,sessionToken:blockedToken,isActive:true,lastHeartbeatAt:new Date(),expiresAt:new Date(Date.now()+600000)}});
  await prisma.presignedUpload.create({data:{id:blockedUpload.id,userId:owner,collectionId:blockedId,originalName:'fixture.jpg',contentType:'image/jpeg',fileType:'POST_IMAGE',s3Key:blockedKey,status:'USED',viewSlot:'FRONT',expiresAt:new Date(Date.now()+600000),finalizedAt:new Date()}});
  const audit=await prisma.adminAuditLog.create({data:{id:moderationId,actorUserId:admin,action:'ADMIN_COLLECTION_MODERATE',targetType:'Collection',targetId:blockedId,newState:{action:'UNPUBLISH',status:'ARCHIVED'}}});
  const blockedSnapshot=async()=>({collection:await prisma.collection.findUniqueOrThrow({where:{id:blockedId}}),media:await prisma.collectionMedia.findMany({where:{collectionId:blockedId},orderBy:[{orderIndex:'asc'},{id:'asc'}]})});
  const blockedBefore=await blockedSnapshot();
  await assert.rejects(service.finalizeCollection(blockedId,owner,{action:'draft',draftVersion:0,draftSessionToken:blockedToken,coverIndex:0,
    mediaManifest:{baseMediaIds:[blockedMediaId],items:[{uploadId:blockedUpload.id,viewSlot:'FRONT'}]},
    completions:[{fileId:blockedUpload.id,s3Key:blockedKey,actualMimeType:'image/jpeg',actualSize:100,viewSlot:'FRONT'}]},'design'),/unpublished by admin/);
  assert.equal(uploadCalls,0,'Moderation rejection precedes file transfer');
  assert.deepEqual(await blockedSnapshot(),blockedBefore);
  assert.deepEqual(await prisma.adminAuditLog.findUniqueOrThrow({where:{id:moderationId}}),audit,'Immutable moderation denial remains in fixture history');
  const stable=await before();
  const rollbackTag='fixtureatomic'+randomUUID().replaceAll('-','').slice(0,10);
  const taggedFailure={...dto,collectionMetadata:{title:'Atomic design replacement',tags:[rollbackTag],minPrice:180,maxPrice:400}};
  markStage('manifest:transfer-and-transaction-rollback');
  failTransfer=true;try{await assert.rejects(run(taggedFailure),/Synthetic transfer validation failed/);}finally{failTransfer=false;}
  assert.equal(await prisma.tag.count({where:{normalizedName:rollbackTag}}),0);
  assert.deepEqual(await before(),stable);
  await assert.rejects(run({...dto,completions:[{...completions[0],actualSize:99},completions[1]]}),/Invalid design media manifest/);
  assert.deepEqual(await before(),stable);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Collection" ADD CONSTRAINT design_manifest_rollback_fixture CHECK ("_id"<>'${id}'::uuid OR title<>'Atomic design replacement')`);
  try{await assert.rejects(run(taggedFailure));}finally{await prisma.$executeRawUnsafe('ALTER TABLE "Collection" DROP CONSTRAINT design_manifest_rollback_fixture');}
  assert.equal(await prisma.tag.count({where:{normalizedName:rollbackTag}}),0,'Failed transaction cannot register pending tags');
  assert.deepEqual(await before(),stable);
  assert.equal(await prisma.fileUpload.count({where:{id:{in:originals.map(file=>file.id)}}}),6);
  markStage('manifest:concurrent-replacement');
  const concurrent=await Promise.allSettled([runDesign(),runDesign()]);
  assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);
  const final=await before();
  assert.equal(final.collection.title,'Atomic design replacement');assert.equal(final.collection.status,'DRAFT');assert.equal(final.collection.draftVersion,1);
  assert.equal(final.collection.minPrice,150);assert.equal(final.collection.maxPrice,300,'Omitted maximum retained through actual Design upload DTO/adapter');
  assert.equal(final.media.length,6);assert.deepEqual(final.media.map(row=>row.viewSlot),slots);
  assert.deepEqual(final.media.map(row=>row.orderIndex),[0,1,2,3,4,5]);
  assert.deepEqual(final.media.map(row=>row.fileUploadId),[...newFiles.map(f=>f.id),...originals.slice(2).map(f=>f.id)]);
  assert.equal(final.collection.coverMediaId,final.media[1].id);
  markStage('manifest:detached-history-cleanup');
  assert.equal(await prisma.fileUpload.count({where:{id:originals[0].id}}),1,'Historical submission reference protects original upload');
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:originals[0].s3Key}}),0);
  assert.equal(await prisma.fileUpload.count({where:{id:originals[1].id}}),0,'Only now-detached idle file removed');
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:originals[1].s3Key}}),1);
  await assert.rejects(run(),/Design media changed/);
  assert.deepEqual(await before(),final);
  assert.equal(await prisma.contentSubmission.count({where:{legacyCollectionId:id}}),1,'No duplicate review submissions created');
  // Retain-only reorder/cover branch: same six files, exact new order, no upload or old-file mutation.
  markStage('manifest:retained-only-reorder');
  const reorderRows=[final.media[2],final.media[0],final.media[1],...final.media.slice(3)];
  const beforeReorderCalls=uploadCalls;
  const reorder={action:'draft',draftVersion:1,draftSessionToken:token,coverIndex:2,
    mediaManifest:{baseMediaIds:final.media.map(row=>row.id),items:reorderRows.map(row=>({mediaId:row.id,viewSlot:row.viewSlot}))},
    collectionMetadata:{minPrice:null,maxPrice:0}};
  await assert.rejects(runDesign({...reorder,collectionMetadata:{minPrice:301}}),invalidPrice);
  await assert.rejects(runDesign({...reorder,collectionMetadata:{maxPrice:149}}),invalidPrice);
  await assert.rejects(runDesign({...reorder,draftSessionToken:randomUUID()}),/Design media changed/);
  assert.deepEqual(await before(),final);assert.equal(uploadCalls,beforeReorderCalls);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Collection" ADD CONSTRAINT design_manifest_price_rollback_fixture CHECK ("_id"<>'${id}'::uuid OR "maxPrice"<>0)`);
  try{await assert.rejects(runDesign(reorder));}finally{await prisma.$executeRawUnsafe('ALTER TABLE "Collection" DROP CONSTRAINT design_manifest_price_rollback_fixture');}
  assert.deepEqual(await before(),final);assert.equal(uploadCalls,beforeReorderCalls);
  await runDesign(reorder); const reordered=await before();
  assert.equal(uploadCalls,beforeReorderCalls);
  assert.deepEqual(reordered.media.map(row=>row.id),reorderRows.map(row=>row.id));
  assert.equal(reordered.collection.coverMediaId,reorderRows[2].id);assert.equal(reordered.collection.draftVersion,2);
  assert.equal(reordered.collection.minPrice,null,'Explicit minimum null clears through actual Design DTO/adapter');
  assert.equal(reordered.collection.maxPrice,0,'Explicit zero maximum is not discarded');
  await assert.rejects(run(reorder),/Design media changed/);assert.deepEqual(await before(),reordered);

  // Actual pre-review manifest publish: valid synthetic category/type/filter, active custom configuration and approved store capability.
  markStage('manifest:publish-fixture-setup');
  const category=randomUUID(),categoryType=randomUUID(),dimension=randomUUID(),filter=randomUUID(),basis=randomUUID();
  await prisma.collectionCategory.create({data:{id:category,slug:'fixture-'+category,name:'Synthetic garment category'}});
  await prisma.collectionCategoryType.create({data:{id:categoryType,categoryId:category,slug:'fixture-'+categoryType,name:'Synthetic garment type'}});
  await prisma.filterDimension.create({data:{id:dimension,slug:'fixture-'+dimension,name:'Synthetic style',appliesTo:['COLLECTION']}});
  await prisma.filterValue.create({data:{id:filter,dimensionId:dimension,slug:'fixture-'+filter,name:'Synthetic style value'}});
  // Actual metadata-only mode for an existing truly empty DRAFT; never a deletion path.
  markStage('manifest:empty-draft-metadata');
  const emptyId=randomUUID(),emptyToken=randomUUID(),emptySessionId=randomUUID();
  await prisma.collection.create({data:{id:emptyId,ownerId:owner,domain:'DESIGN',title:'Empty draft original',status:'DRAFT',draftVersion:0,minPrice:100,maxPrice:300}});
  await prisma.collectionDraftSession.create({data:{id:emptySessionId,collectionId:emptyId,ownerId:owner,sessionToken:emptyToken,isActive:true,lastHeartbeatAt:new Date(),expiresAt:new Date(Date.now()+600000)}});
  const emptyManifest={mode:'EMPTY_DRAFT_METADATA_ONLY',baseMediaIds:[],items:[]};
  const emptyTag='fixtureempty'+randomUUID().replaceAll('-','').slice(0,10);
  const emptyDto={action:'draft',shouldPublish:false,draftVersion:0,draftSessionToken:emptyToken,mediaManifest:emptyManifest,completions:[],
    collectionMetadata:{title:'Empty draft metadata saved',description:'Synthetic metadata only',categoryId:category,categoryTypeId:categoryType,tags:[emptyTag],filterValueIds:[filter],minPrice:150}};
  const emptyRun=(body=emptyDto,actor=owner,target=emptyId)=>service.finalizeCollection(target,actor,body,'design');
  const emptyMapped=(body=emptyDto)=>{
    const {collectionMetadata,...rest}=body;
    const incoming=plainToInstance(FinalizeDesignUploadDto,{...rest,designMetadata:collectionMetadata});
    assert.deepEqual(validateSync(incoming,{whitelist:true,forbidNonWhitelisted:true}),[],'Actual explicit empty metadata DTO validates');
    return emptyRun(adapter.toLegacyFinalizePayload(incoming));
  };
  const emptyState=async()=>({collection:await prisma.collection.findUniqueOrThrow({where:{id:emptyId}}),
    media:await prisma.collectionMedia.findMany({where:{collectionId:emptyId}}),
    filters:await prisma.entityFilter.findMany({where:{entityType:'COLLECTION',entityId:emptyId},orderBy:{id:'asc'}}),
    tagCount:await prisma.tag.count({where:{normalizedName:emptyTag}}),
    submissions:await prisma.contentSubmission.count({where:{legacyCollectionId:emptyId}}),
    presigns:await prisma.presignedUpload.count({where:{collectionId:emptyId}})});
  const emptyBefore=await emptyState(),emptyUploadCalls=uploadCalls,emptyPresignCalls=presignCalls,emptyProviderCalls=providerCalls;
  for(const body of [
    {...emptyDto,mediaManifest:{baseMediaIds:[],items:[]}},
    {...emptyDto,mediaManifest:{...emptyManifest,baseMediaIds:[base[0]]}},
    {...emptyDto,mediaManifest:{...emptyManifest,items:[{mediaId:base[0],viewSlot:'FRONT'}]}},
    {...emptyDto,action:'publish'}, {...emptyDto,action:undefined}, {...emptyDto,shouldPublish:true},
    {...emptyDto,coverIndex:0},{...emptyDto,coverIndex:null},{...emptyDto,coverMediaId:base[0]},
    {...emptyDto,coverMediaId:null},{...emptyDto,collectionMetadata:{...emptyDto.collectionMetadata,coverMediaId:null}},
    {...emptyDto,completions}, {...emptyDto,completions:null}, {...emptyDto,collectionMetadata:undefined},
    {...emptyDto,draftVersion:1},{...emptyDto,draftVersion:undefined},{...emptyDto,draftSessionToken:randomUUID()},
    {...emptyDto,draftSessionToken:undefined},
  ])await assert.rejects(emptyRun(body));
  await assert.rejects(emptyRun(emptyDto,admin));
  await assert.rejects(emptyMapped({...emptyDto,collectionMetadata:{minPrice:301}}),invalidPrice);
  await assert.rejects(emptyMapped({...emptyDto,collectionMetadata:{maxPrice:99}}),invalidPrice);
  await assert.rejects(emptyRun({...emptyDto,collectionMetadata:{minPrice:-1}}),invalidPrice);
  assert.deepEqual(await emptyState(),emptyBefore);
  // An actual nonempty target, exact version and exact live session still may not use this mode.
  await assert.rejects(emptyRun({...emptyDto,draftVersion:2,draftSessionToken:token},owner,id),/Design media changed/);
  assert.deepEqual(await before(),reordered);
  await prisma.collectionDraftSession.update({where:{id:emptySessionId},data:{expiresAt:new Date(Date.now()-1000)}});
  await assert.rejects(emptyRun(),/Design media changed/);
  await prisma.collectionDraftSession.update({where:{id:emptySessionId},data:{expiresAt:new Date(Date.now()+600000),lastHeartbeatAt:new Date()}});
  await prisma.collection.update({where:{id:emptyId},data:{status:'CHANGES_REQUESTED'}});
  await assert.rejects(emptyRun(),/existing empty draft/);
  await prisma.collection.update({where:{id:emptyId},data:{status:'DRAFT'}});
  const emptyPreRollback=await emptyState();
  assert.equal(emptyPreRollback.tagCount,0);assert.deepEqual(emptyPreRollback.filters,[]);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Collection" ADD CONSTRAINT design_empty_metadata_rollback_fixture CHECK ("_id"<>'${emptyId}'::uuid OR title<>'Empty draft metadata saved')`);
  try{await assert.rejects(emptyMapped());}finally{await prisma.$executeRawUnsafe('ALTER TABLE "Collection" DROP CONSTRAINT design_empty_metadata_rollback_fixture');}
  assert.deepEqual(await emptyState(),emptyPreRollback,'Failed metadata transaction leaves prices/tag/filter/media/version unchanged');
  const emptyConcurrent=await Promise.allSettled([emptyMapped(),emptyMapped()]);
  assert.equal(emptyConcurrent.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(emptyConcurrent.filter(result=>result.status==='rejected').length,1);
  const emptySaved=await emptyState();
  assert.equal(emptySaved.collection.status,'DRAFT');assert.equal(emptySaved.collection.draftVersion,1);
  assert.equal(emptySaved.collection.title,'Empty draft metadata saved');assert.equal(emptySaved.collection.description,'Synthetic metadata only');
  assert.equal(emptySaved.collection.categoryId,category);assert.equal(emptySaved.collection.categoryTypeId,categoryType);
  assert.equal(emptySaved.collection.minPrice,150);assert.equal(emptySaved.collection.maxPrice,300);
  assert.equal(emptySaved.collection.coverMediaId,null);assert.deepEqual(emptySaved.media,[]);
  assert.equal(emptySaved.tagCount,1);assert.deepEqual(emptySaved.filters.map(row=>row.filterValueId),[filter]);
  assert.equal(emptySaved.submissions,0);assert.equal(emptySaved.presigns,0);
  await assert.rejects(emptyMapped());assert.deepEqual(await emptyState(),emptySaved,'Stale replay has no metadata/taxonomy side effects');
  await emptyMapped({...emptyDto,draftVersion:1,collectionMetadata:{minPrice:null,maxPrice:0}});
  const emptyCleared=await emptyState();
  assert.equal(emptyCleared.collection.minPrice,null);assert.equal(emptyCleared.collection.maxPrice,0);
  assert.equal(emptyCleared.collection.draftVersion,2);assert.equal(emptyCleared.collection.coverMediaId,null);
  assert.deepEqual(emptyCleared.media,[]);assert.deepEqual(emptyCleared.filters,emptySaved.filters);
  assert.equal(emptyCleared.submissions,0);assert.equal(emptyCleared.presigns,0);
  assert.equal(uploadCalls,emptyUploadCalls);assert.equal(presignCalls,emptyPresignCalls);assert.equal(providerCalls,emptyProviderCalls);

  await prisma.customFabricRuleBasis.create({data:{id:basis,label:'Synthetic measurement basis',brandId}});
  await prisma.customOrderConfiguration.create({data:{id:randomUUID(),brandId,sourceType:'DESIGN',sourceId:id,isActive:true,title:'Synthetic configuration',
    fabricRuleBasisId:basis,baseProductionCharge:1000,fabricCostPerYard:500,productionLeadDays:3,deliveryMinDays:4,deliveryMaxDays:5,
    deliveryScope:'Synthetic',revisionPolicy:'Synthetic revision',returnPolicy:'Synthetic return',defectPolicy:'Synthetic defect',fabricSourcingMode:'BRAND_SOURCED'}});
  await prisma.storePolicy.upsert({where:{brandId},create:{id:randomUUID(),brandId,shippingRules:{customOrderSettings:{customOrdersEnabled:true}}},
    update:{shippingRules:{customOrderSettings:{customOrdersEnabled:true}}}});
  await prisma.brand.update({where:{id:brandId},data:{contentReviewModeOverride:'PRE_REVIEW_REQUIRED'}});
  const publishFile=makeFile();newFiles.push(publishFile);
  const publishKey='POST_IMAGE/'+owner+'/input/'+publishFile.id+'/fixture.jpg';sourceKeys.push(publishKey);
  await prisma.fileUpload.create({data:publishFile});
  const replacedRow=reordered.media[0];
  await prisma.presignedUpload.create({data:{id:publishFile.id,userId:owner,collectionId:id,originalName:'fixture.jpg',contentType:'image/jpeg',
    fileType:'POST_IMAGE',s3Key:publishKey,status:'USED',viewSlot:replacedRow.viewSlot,expiresAt:new Date(Date.now()+600000),finalizedAt:new Date()}});
  const publishTag='fixturepublish'+randomUUID().replaceAll('-','').slice(0,10);
  const trustEvents=()=>prisma.brandTrustEvent.findMany({where:{brandId},orderBy:{id:'asc'},select:{id:true,eventType:true,actorUserId:true,reviewMode:true,metadata:true}});
  const trustBefore=await trustEvents();
  const publish={action:'publish',draftVersion:2,draftSessionToken:token,coverIndex:0,
    mediaManifest:{baseMediaIds:reordered.media.map(row=>row.id),items:[{uploadId:publishFile.id,viewSlot:replacedRow.viewSlot},...reordered.media.slice(1).map(row=>({mediaId:row.id,viewSlot:row.viewSlot}))]},
    completions:[{fileId:publishFile.id,s3Key:publishKey,actualSize:100,actualMimeType:'image/jpeg',viewSlot:replacedRow.viewSlot}],
    collectionMetadata:{title:'Atomic design submitted',type:'EVERYBODY',categoryId:category,categoryTypeId:categoryType,tags:[publishTag],filterValueIds:[filter]}};
  markStage('manifest:pre-review-publication');
  await run(publish);
  const submitted=await before();assert.equal(submitted.collection.status,'IN_REVIEW');assert.equal(submitted.collection.draftVersion,3);
  assert.equal(submitted.collection.minPrice,null);assert.equal(submitted.collection.maxPrice,0,'Omitted publish prices preserve current locked draft values');
  assert.equal(submitted.collection.coverMediaId,submitted.media[0].id);assert.equal(submitted.media[0].fileUploadId,publishFile.id);
  const submission=await prisma.contentSubmission.findFirstOrThrow({where:{legacyCollectionId:id,status:'IN_REVIEW'}});
  assert.equal(await prisma.contentSubmission.count({where:{legacyCollectionId:id,status:'IN_REVIEW'}}),1);
  const notice=await prisma.notification.findFirstOrThrow({where:{payload:{path:['submissionId'],equals:submission.id}}});
  assert.equal(await prisma.notification.count({where:{payload:{path:['submissionId'],equals:submission.id}}}),1);
  assert.equal(await prisma.notificationChannelOutbox.count({where:{id:notice.id}}),1);
  const trustAfter=await trustEvents();
  const priorTrustIds=new Set(trustBefore.map(event=>event.id));
  assert.deepEqual(trustAfter.filter(event=>priorTrustIds.has(event.id)),trustBefore,'Existing brand trust evidence remains unchanged');
  const addedTrust=trustAfter.filter(event=>!priorTrustIds.has(event.id));
  assert.deepEqual(addedTrust.map(event=>event.eventType).sort(),['CONTENT_SUBMITTED','TRUST_EVALUATED'],'Exactly one submission event and one policy evaluation, no duplicate event');
  const evaluation=addedTrust.find(event=>event.eventType==='TRUST_EVALUATED');
  assert.equal(evaluation.reviewMode,'PRE_REVIEW_REQUIRED');assert.equal(evaluation.actorUserId,null);
  const submittedTrust=addedTrust.find(event=>event.eventType==='CONTENT_SUBMITTED');
  assert.notEqual(evaluation.id,submittedTrust.id);
  assert.equal(submittedTrust.actorUserId,owner);
  assert.equal(submittedTrust.metadata.submissionId,submission.id);
  assert.equal(submittedTrust.metadata.entityType,'DESIGN');
  assert.equal(submittedTrust.metadata.legacyCollectionId,id);
  assert.equal(await prisma.tag.count({where:{normalizedName:publishTag}}),1);
  assert.equal(await prisma.entityFilter.count({where:{entityType:'COLLECTION',entityId:id,filterValueId:filter}}),1);
  markStage('manifest:publication-replay');
  const staleCalls=uploadCalls;
  await assert.rejects(run(publish));assert.equal(uploadCalls,staleCalls);assert.deepEqual(await before(),submitted);
  assert.equal(await prisma.contentSubmission.count({where:{legacyCollectionId:id,status:'IN_REVIEW'}}),1);
  assert.equal(await prisma.notification.count({where:{payload:{path:['submissionId'],equals:submission.id}}}),1);
  assert.equal(await prisma.notificationChannelOutbox.count({where:{id:notice.id}}),1);
  assert.deepEqual(await trustEvents(),trustAfter,'Stale replay cannot add or change trust evaluation or exact submission event');
  // Explicit publication uses the content lock then the exact current Brand policy row lock.
  // An actual admin override update must wait while that verified decision can still commit.
  let ready,release;
  const readyPromise=new Promise(resolve=>{ready=resolve;}),releasePromise=new Promise(resolve=>{release=resolve;});
  markStage('manifest:policy-lock-acquisition');
  const pendingPolicy=prisma.$transaction(async tx=>{
    await lockContentReviewTarget(tx,{legacyCollectionId:id});
    const lockedBrand=await service.lockManifestBrand(tx,owner);
    assert.equal(lockedBrand.id,brandId);
    const decision=await integrity.resolvePublicationDecision(lockedBrand.id,tx);
    assert.equal(decision.requiresPreReview,true);assert.equal(decision.publicationStatus,'IN_REVIEW');
    ready();await releasePromise;
    assert.equal((await tx.brand.findUniqueOrThrow({where:{id:brandId}})).contentReviewModeOverride,'PRE_REVIEW_REQUIRED');
  },{timeout:15000});
  pendingPolicy.catch(()=>{});
  await Promise.race([readyPromise,pendingPolicy]);
  markStage('manifest:policy-override-wait');
  const changing=integrity.setBrandTrustOverride({brandId,adminUserId:admin,reviewMode:'PUBLISH_DISABLED',reason:'Synthetic policy ordering'});
  changing.catch(()=>{});
  try{
    const deadline=Date.now()+5000;let waiting=false;
    while(Date.now()<deadline){
      const blocked=await prisma.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%UPDATE%' AND query LIKE '%Brand%' AND query LIKE '%contentReviewModeOverride%'`;
      if(blocked.length){waiting=true;break;}
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    assert(waiting,'Actual policy override must wait on the manifest Brand lock');
  }finally{release();}
  markStage('manifest:policy-lock-release');
  await pendingPolicy;await changing;
  assert.equal((await prisma.brand.findUniqueOrThrow({where:{id:brandId}})).contentReviewModeOverride,'PUBLISH_DISABLED');
  await assert.rejects(prisma.$transaction(tx=>integrity.resolvePublicationDecision(brandId,tx)),/Publishing is disabled/);
  markStage('manifest:complete');
  assert.equal(providerCalls,0);
  return 'atomic at-cap Design replacement: exact session/version/cover/order, rollback, replay/concurrency, atomic validated min/max price parity, moderation and historical reference protection; zero provider calls';
};