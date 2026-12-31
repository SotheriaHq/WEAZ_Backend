const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {CollectionsService}=require('../src/collections/collections.service');
const {DESIGN_MAX_MEDIA_COUNT}=require('../src/collections/dto/create-collection.dto');

module.exports=async({prisma,integrity,owner,admin,brandId})=>{
  const [{name}]=await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_checkout_media_[a-f0-9]{32}$/.test(name));
  assert.equal(DESIGN_MAX_MEDIA_COUNT,6);
  const slots=['FRONT','BACK','LEFT_SIDE','RIGHT_SIDE','DETAIL','ON_MODEL'];
  const id=randomUUID(),token=randomUUID();
  const makeFile=()=>{const fileId=randomUUID(),key='POST_IMAGE/'+owner+'/final/'+fileId+'/fixture.jpg';return {id:fileId,userId:owner,
    originalName:'fixture.jpg',fileName:'fixture.jpg',s3Key:key,s3Url:'https://example.invalid/'+key,fileType:'POST_IMAGE',mimeType:'image/jpeg',size:100,processingStatus:'READY'};};
  const originals=slots.map(()=>makeFile());
  await prisma.fileUpload.createMany({data:originals});
  await prisma.collection.create({data:{id,ownerId:owner,domain:'DESIGN',title:'Atomic design original',status:'DRAFT',draftVersion:0}});
  const rows=originals.map((file,i)=>({id:randomUUID(),collectionId:id,fileUploadId:file.id,viewSlot:slots[i],orderIndex:i,mediaType:'POST_IMAGE',
    reviewStatus:'APPROVED',createdById:owner,brandId}));
  await prisma.collectionMedia.createMany({data:rows});
  await prisma.collection.update({where:{id},data:{coverMediaId:rows[0].id}});
  await prisma.collectionDraftSession.create({data:{id:randomUUID(),collectionId:id,ownerId:owner,sessionToken:token,isActive:true,lastHeartbeatAt:new Date(),expiresAt:new Date(Date.now()+600000)}});
  // A historical snapshot references one old file, while another is truly detached after replacement.
  await prisma.contentSubmission.create({data:{id:randomUUID(),entityType:'DESIGN',legacyCollectionId:id,brandId,submittedById:owner,status:'SUPERSEDED',
    contentSnapshot:{fixtureFile:originals[0].id,fixtureKey:originals[0].s3Key}}});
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
  const base=rows.map(row=>row.id);
  const edit={baseMediaIds:base,retainedMediaIds:base.slice(2),draftVersion:0,draftSessionToken:token};
  const specs=slots.slice(0,2).map(viewSlot=>({name:'fixture.jpg',type:'image/jpeg',size:100,fileType:'POST_IMAGE',viewSlot}));
  const before=async()=>({collection:await prisma.collection.findUniqueOrThrow({where:{id}}),media:await prisma.collectionMedia.findMany({where:{collectionId:id},orderBy:[{orderIndex:'asc'},{id:'asc'}]})});
  const baseline=await before();
  // Real transaction authorization: CATALOG_WRITE-only delegate cannot remove old media.
  const {assertDesignManifestAuthority}=require('../src/collections/design-media-manifest');
  const {lockContentReviewTarget}=require('../src/content-integrity/content-review-lock');
  const {BRAND_PERMISSIONS}=require('../src/brands/permissions/brand-permissions');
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
    collectionMetadata:{title:'Atomic design replacement'}};
  const run=(body=dto,actor=owner)=>service.finalizeCollection(id,actor,body,'design');
  await assert.rejects(run({...dto,mediaManifest:{...dto.mediaManifest,baseMediaIds:[...base].reverse()}}),/Design media changed/);
  await assert.rejects(run({...dto,coverIndex:6}),/Invalid design media manifest/);
  await assert.rejects(run({...dto,draftVersion:1}),/Design media changed/);
  await assert.rejects(run({...dto,draftSessionToken:randomUUID()}),/Design media changed/);
  await assert.rejects(run({...dto,mediaManifest:{...dto.mediaManifest,items:[items[0],{...items[1],viewSlot:items[0].viewSlot},...items.slice(2)]}}),/Invalid design media manifest/);
  await assert.rejects(run(dto,admin));
  assert.equal(uploadCalls,0);assert.deepEqual(await before(),baseline);
  await prisma.collection.update({where:{id},data:{status:'IN_REVIEW'}});
  await assert.rejects(run(),/Withdraw this design from review/);
  await prisma.collection.update({where:{id},data:{status:'PUBLISHED'}});
  await assert.rejects(run(),/Current media was kept/);
  await prisma.collection.update({where:{id},data:{status:'DRAFT'}});
  const moderationId=randomUUID();
  await prisma.adminAuditLog.create({data:{id:moderationId,actorUserId:admin,action:'ADMIN_COLLECTION_MODERATE',targetType:'Collection',targetId:id,newState:{action:'UNPUBLISH',status:'ARCHIVED'}}});
  await assert.rejects(run(),/unpublished by admin/);
  await prisma.adminAuditLog.delete({where:{id:moderationId}});
  const stable=await before();
  failTransfer=true;try{await assert.rejects(run(),/Synthetic transfer validation failed/);}finally{failTransfer=false;}
  assert.deepEqual(await before(),stable);
  await assert.rejects(run({...dto,completions:[{...completions[0],actualSize:99},completions[1]]}),/Invalid design media manifest/);
  assert.deepEqual(await before(),stable);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Collection" ADD CONSTRAINT design_manifest_rollback_fixture CHECK ("_id"<>'${id}'::uuid OR title<>'Atomic design replacement')`);
  try{await assert.rejects(run());}finally{await prisma.$executeRawUnsafe('ALTER TABLE "Collection" DROP CONSTRAINT design_manifest_rollback_fixture');}
  assert.deepEqual(await before(),stable);
  assert.equal(await prisma.fileUpload.count({where:{id:{in:originals.map(file=>file.id)}}}),6);
  const concurrent=await Promise.allSettled([run(),run()]);
  assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);
  const final=await before();
  assert.equal(final.collection.title,'Atomic design replacement');assert.equal(final.collection.status,'DRAFT');assert.equal(final.collection.draftVersion,1);
  assert.equal(final.media.length,6);assert.deepEqual(final.media.map(row=>row.viewSlot),slots);
  assert.deepEqual(final.media.map(row=>row.orderIndex),[0,1,2,3,4,5]);
  assert.deepEqual(final.media.map(row=>row.fileUploadId),[...newFiles.map(f=>f.id),...originals.slice(2).map(f=>f.id)]);
  assert.equal(final.collection.coverMediaId,final.media[1].id);
  assert.equal(await prisma.fileUpload.count({where:{id:originals[0].id}}),1,'Historical submission reference protects original upload');
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:originals[0].s3Key}}),0);
  assert.equal(await prisma.fileUpload.count({where:{id:originals[1].id}}),0,'Only now-detached idle file removed');
  assert.equal(await prisma.storageObjectDeletion.count({where:{s3Key:originals[1].s3Key}}),1);
  await assert.rejects(run(),/Design media changed/);
  assert.deepEqual(await before(),final);
  assert.equal(await prisma.contentSubmission.count({where:{legacyCollectionId:id}}),1,'No duplicate review submissions created');
  assert.equal(providerCalls,0);
  return 'atomic at-cap Design replacement: exact session/version/cover/order, rollback, replay/concurrency, moderation and historical reference protection; zero provider calls';
};