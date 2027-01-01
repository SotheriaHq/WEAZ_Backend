// Isolated actual PostgreSQL Runway anchor/session proof. No provider or live data.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {Client}=require('pg');
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
require('ts-node/register/transpile-only'); require('tsconfig-paths/register');
const {RunwayFeedService}=require('../src/collections/runway-feed.service');
const {CollectionsService}=require('../src/collections/collections.service');
const {ownerInGoodStandingWhere}=require('../src/brands/permissions/owner-standing');
let proofPhase='runner-guards';
async function main(){
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.env.RUNNER_OS,'Linux');
  assert.equal(process.env.RUNWAY_RESUME_DISPOSABLE_TEST,'1');
  assert.equal(process.env.THREADLY_PRISMA_SKIP_SEED,'true');
  assert.equal(process.env.DATABASE_URL,'postgresql://postgres:ci-disposable-only@localhost:5432/postgres');
  const url=new URL(process.env.DATABASE_URL);
  const db='wiez_runway_resume_'+randomUUID().replaceAll('-','');
  const admin=new Client({connectionString:url.toString()});
  let created=false,prisma,clean=false;
  try{
    proofPhase='database-bootstrap';
    await admin.connect();
    const check=await admin.query('SELECT current_database() AS db,current_user AS username,host(inet_server_addr()) AS addr');
    assert.equal(check.rows[0].db,'postgres'); assert.equal(check.rows[0].username,'postgres');
    assert(['127.0.0.1','::1'].includes(check.rows[0].addr));
    await admin.query('CREATE DATABASE "'+db+'"'); created=true;url.pathname='/'+db;
    const exit=await new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,['node_modules/prisma/build/index.js','migrate','deploy'],
        {cwd:path.resolve(__dirname,'..'),stdio:'ignore',env:{...process.env,DATABASE_URL:url.toString(),THREADLY_PRISMA_SKIP_SEED:'true'}});
      child.once('error',reject);child.once('close',resolve);
    });
    assert.equal(exit,0);
    prisma=new PrismaClient({adapter:new PrismaPg({connectionString:url.toString()})});
    const identity=await prisma.$queryRawUnsafe('SELECT current_database() AS db,host(inet_server_addr()) AS addr');
    assert.equal(identity[0].db,db);assert(['127.0.0.1','::1'].includes(identity[0].addr));
    proofPhase='synthetic-fixtures';
    const user=async()=>{const id=randomUUID();return prisma.user.create({data:{id,username:id,email:id+'@example.invalid'}})};
    const owner=await user(),viewer=await user(),other=await user(),suspendedViewer=await user(),brandHiddenViewer=await user(),categoryHiddenViewer=await user();
    const brand=await prisma.brand.create({data:{id:randomUUID(),ownerId:owner.id,name:'Synthetic runway fixture',country:'Nigeria'}});
    const fileId=randomUUID();
    await prisma.fileUpload.create({data:{id:fileId,userId:owner.id,originalName:'fixture.jpg',fileName:'fixture.jpg',s3Key:'fixture/'+fileId,s3Url:'https://example.invalid/'+fileId,fileType:'POST_IMAGE',mimeType:'image/jpeg',size:100,processingStatus:'READY'}});
    const anchorFile=randomUUID();
    await prisma.fileUpload.create({data:{id:anchorFile,userId:owner.id,originalName:'anchor.jpg',fileName:'anchor.jpg',s3Key:'fixture/'+anchorFile,s3Url:'https://example.invalid/'+anchorFile,fileType:'POST_IMAGE',mimeType:'image/jpeg',size:100,processingStatus:'READY'}});
    const recent=Array.from({length:170},(_,i)=>({id:randomUUID(),ownerId:owner.id,domain:'DESIGN',title:'Synthetic recent '+i,status:'PUBLISHED',visibility:'PUBLIC',tags:['casual'],threadsCount:100,createdAt:new Date(Date.now()-i*1000)}));
    const categoryId=randomUUID();
    await prisma.collectionCategory.create({data:{id:categoryId,slug:'resume-fixture-'+categoryId,name:'Synthetic resume category'}});
    const old={id:randomUUID(),categoryId,ownerId:owner.id,domain:'DESIGN',title:'Synthetic old anchor',status:'PUBLISHED',visibility:'PUBLIC',tags:['casual'],threadsCount:0,createdAt:new Date(Date.now()-40*86400000)};
    await prisma.collection.createMany({data:[...recent,old]});
    await prisma.collectionMedia.createMany({data:[...recent,old].map(c=>({id:randomUUID(),collectionId:c.id,fileUploadId:c.id===old.id?anchorFile:fileId,mediaType:'POST_IMAGE'}))});
    const where={domain:'DESIGN',status:'PUBLISHED',visibility:'PUBLIC',deletedAt:null,owner:ownerInGoodStandingWhere(),medias:{some:{file:{processingStatus:'READY',originalDeletedAt:null,s3Url:{not:''}}}}};
    proofPhase='deep-anchor-fixture';
    const popularity=await prisma.$queryRawUnsafe('SELECT "likesCount" AS likes FROM "Collection" WHERE "_id"=$1::uuid',old.id);
    assert.equal(popularity[0].likes,0);
    assert.equal((await prisma.$queryRawUnsafe('SELECT count(*)::int AS count FROM "Collection" WHERE "likesCount"=100'))[0].count,170);
    const service=new RunwayFeedService(prisma);
    // Real CollectionsService hydration; only media transport is a deterministic synthetic URL port.
    let duringHydration=false;
    const upload={getPublicDisplayUrl:file=>duringHydration&&file.id===anchorFile?null:file.s3Url,
      getTemporarySignedDisplayUrl:async file=>{if(duringHydration&&file.id===anchorFile){duringHydration=false;await prisma.collection.update({where:{id:old.id},data:{visibility:'PRIVATE'}});}return 'https://example.invalid/fresh/'+file.id;}};
    const collections=new CollectionsService(prisma,{},{},upload,{});collections.runwayFeed=service;
    const rendered=(userId,lane='discover')=>collections.getMarketFeed({limit:20,feedKey:lane,requesterId:userId,resumeAnchorId:old.id,countsPolicy:'combined'});
    const expectUnavailable=async(userId,lane='discover')=>{const result=await rendered(userId,lane);assert.equal(result.resumeStatus,'UNAVAILABLE');assert(!result.items.some(x=>x.collectionId===old.id));return result;};
    assert(!(await service.candidateIds(where,160)).some(x=>x.id===old.id));
    assert(!(await service.candidateIds(where,80,true)).some(x=>x.id===old.id));
    proofPhase='regular-versus-resume';
    const normal=await service.page(where,undefined,'discover',undefined,20);
    assert.equal(normal.ids.length,20); assert(!normal.ids.includes(old.id));
    const resume=await service.page(where,undefined,'discover',undefined,20,old.id);
    assert.equal(resume.ids[0],old.id);assert.equal(resume.ids.length,20);assert.equal(new Set(resume.ids).size,20);
    const current=await rendered(undefined);
    assert.equal(current.resumeStatus,'RESTORED');assert.equal(current.items[0].collectionId,old.id);assert.equal(current.items[0].primaryMedia.status,'READY');
    assert.equal(current.items[0].primaryMedia.displayUrl,'https://example.invalid/'+anchorFile);
    proofPhase='continuation-and-cross-scope';
    const actualNext=await collections.getMarketFeed({limit:20,feedKey:'discover',cursor:current.nextCursor});
    assert(!actualNext.items.some(x=>x.collectionId===old.id));assert(!Object.prototype.hasOwnProperty.call(actualNext,'resumeStatus'));
    const next=await service.page(where,undefined,'discover',resume.nextCursor,20);
    assert(!next.ids.includes(old.id));assert(!next.ids.some(id=>resume.ids.includes(id)));
    assert.equal((await service.page(where,viewer.id,'discover',resume.nextCursor,20)).ids.length,0);
    assert.equal((await service.page(where,undefined,'explore',resume.nextCursor,20)).ids.length,0);
    await assert.rejects(service.page(where,undefined,'discover',resume.nextCursor,20,old.id),/Invalid Runway resume request/);
    proofPhase='lane-taxonomy';
    assert.equal(await service.resumeAnchorEligible(where,undefined,'african-casual',old.id),true);
    await prisma.collection.update({where:{id:old.id},data:{tags:['formal']}});
    assert.equal(await service.resumeAnchorEligible(where,undefined,'african-casual',old.id),false);await expectUnavailable(undefined,'african-casual');
    await prisma.collection.update({where:{id:old.id},data:{tags:['casual']}});
    proofPhase='item-suppression';
    await prisma.userContentSuppression.create({data:{userId:viewer.id,targetType:'DESIGN',targetId:old.id,suppressionType:'HIDE_ITEM'}});
    assert.equal(await service.resumeAnchorEligible(where,viewer.id,'discover',old.id),false);
    assert.equal(await service.resumeAnchorEligible(where,other.id,'discover',old.id),true);
    const hidden=await service.page(where,viewer.id,'discover',undefined,20,old.id);
    assert(!hidden.ids.includes(old.id));await expectUnavailable(viewer.id);
    assert.equal((await rendered(other.id)).resumeStatus,'RESTORED');
    proofPhase='not-interested';
    await prisma.userFeedSignal.create({data:{userId:other.id,targetType:'DESIGN',targetId:old.id,signalType:'NOT_INTERESTED'}});
    assert.equal(await service.resumeAnchorEligible(where,other.id,'discover',old.id),false);await expectUnavailable(other.id);
    // Each independent deny is compared against that same clean actor's preceding eligible response.
    proofPhase='viewer-suspension';
    assert.equal((await rendered(suspendedViewer.id)).resumeStatus,'RESTORED');
    assert.equal(await prisma.userFeedSignal.count({where:{userId:suspendedViewer.id}}),0);
    assert.equal(await prisma.userContentSuppression.count({where:{userId:suspendedViewer.id}}),0);
    await prisma.user.update({where:{id:suspendedViewer.id},data:{status:'SUSPENDED'}});
    assert.equal(await service.resumeAnchorEligible(where,suspendedViewer.id,'discover',old.id),false);await expectUnavailable(suspendedViewer.id);
    proofPhase='brand-suppression';
    assert.equal((await rendered(brandHiddenViewer.id)).resumeStatus,'RESTORED');
    await prisma.userContentSuppression.create({data:{userId:brandHiddenViewer.id,targetType:'BRAND',targetId:brand.id,brandId:brand.id,suppressionType:'HIDE_BRAND'}});
    assert.equal(await service.resumeAnchorEligible(where,brandHiddenViewer.id,'discover',old.id),false);await expectUnavailable(brandHiddenViewer.id);
    proofPhase='category-suppression';
    assert.equal((await rendered(categoryHiddenViewer.id)).resumeStatus,'RESTORED');
    await prisma.userContentSuppression.create({data:{userId:categoryHiddenViewer.id,targetType:'CATEGORY',targetId:categoryId,categoryId,suppressionType:'HIDE_CATEGORY'}});
    assert.equal(await service.resumeAnchorEligible(where,categoryHiddenViewer.id,'discover',old.id),false);await expectUnavailable(categoryHiddenViewer.id);
    proofPhase='guest-isolation';
    assert.equal((await rendered(undefined)).resumeStatus,'RESTORED');
    proofPhase='current-visibility-and-moderation';
    for(const data of [{visibility:'PRIVATE'},{status:'DRAFT'},{deletedAt:new Date()},{isFeaturedBlocked:true}]){
      await prisma.collection.update({where:{id:old.id},data});
      assert.equal(await service.resumeAnchorEligible(where,undefined,'discover',old.id),false);await expectUnavailable(undefined);
      await prisma.collection.update({where:{id:old.id},data:{visibility:'PUBLIC',status:'PUBLISHED',deletedAt:null,isFeaturedBlocked:false}});
    }
    proofPhase='brand-feature-block';
    await prisma.brand.update({where:{id:brand.id},data:{isFeaturedBlocked:true}});
    assert.equal(await service.resumeAnchorEligible(where,undefined,'discover',old.id),false);await expectUnavailable(undefined);
    await prisma.brand.update({where:{id:brand.id},data:{isFeaturedBlocked:false}});
    proofPhase='owner-suspension';
    await prisma.user.update({where:{id:owner.id},data:{status:'SUSPENDED'}});
    assert.equal(await service.resumeAnchorEligible(where,undefined,'discover',old.id),false);await expectUnavailable(undefined);
    await prisma.user.update({where:{id:owner.id},data:{status:'ACTIVE'}});
    // Final recheck sees the formerly eligible design lose its current ready media.
    proofPhase='late-hydration-race';
    const ready=await service.page(where,undefined,'discover',undefined,20,old.id);assert.equal(ready.ids[0],old.id);
    duringHydration=true;
    await expectUnavailable(undefined);assert.equal(duringHydration,false,'actual hydration race executed');
    await prisma.collection.update({where:{id:old.id},data:{visibility:'PUBLIC'}});
    // Stock filtering must select/count the same owner rows in real PostgreSQL before pagination.
    proofPhase='studio-stock-pagination';
    const {StoreService}=require('../src/store/store.service');
    const stockOwner=await user(),foreignOwner=await user();
    const stockBrand=await prisma.brand.create({data:{id:randomUUID(),ownerId:stockOwner.id,name:'Stock fixture',country:'Nigeria',isStoreOpen:true}});
    const foreignBrand=await prisma.brand.create({data:{id:randomUUID(),ownerId:foreignOwner.id,name:'Foreign stock fixture',country:'Nigeria',isStoreOpen:true}});
    const stocks=[0,6,5,7,3,4,1,2];
    const stockProducts=stocks.map((totalStock,i)=>({id:randomUUID(),brandId:stockBrand.id,name:'Stock fixture '+i,price:100,totalStock,trackInventory:i!==2,lowStockThreshold:i===1?10:1,createdAt:new Date(Date.now()-i*1000)}));
    await prisma.product.createMany({data:[...stockProducts,{id:randomUUID(),brandId:foreignBrand.id,name:'Foreign low stock',price:100,totalStock:2},{id:randomUUID(),brandId:stockBrand.id,name:'Deleted low stock',price:100,totalStock:2,deletedAt:new Date()}]});
    const stockService=new StoreService(prisma,{},{},{});
    const low1=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id,stock:'low_stock',limit:2,page:1});
    const low2=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id,stock:'low_stock',limit:2,page:2,cursor:low1.nextCursor});
    const low3=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id,stock:'low_stock',limit:2,page:3,cursor:low2.nextCursor});
    for(const result of [low1,low2,low3]){assert.equal(result.total,5);assert.equal(result.totalPages,3);}
    assert.deepEqual([...low1.items,...low2.items,...low3.items].map(p=>p.id),[2,4,5,6,7].map(i=>stockProducts[i].id));
    assert.equal(low1.hasNextPage,true);assert.equal(low3.hasNextPage,false);
    const out=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id,stock:'out_of_stock'});
    assert.equal(out.total,1);assert.deepEqual(out.items.map(p=>p.id),[stockProducts[0].id]);
    const inStock=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id,stock:'in_stock'});
    assert.equal(inStock.total,7);
    const all=await stockService.getBrandProducts(stockBrand.id,{requesterId:stockOwner.id});
    assert.equal(all.total,8);
    const nonOwner=await stockService.getBrandProducts(stockBrand.id,{requesterId:foreignOwner.id,stock:'low_stock'});
    assert.equal(nonOwner.total,0);assert.equal(nonOwner.items.length,0);
    console.log('STUDIO_STOCK_FILTER_DISPOSABLE: owner predicate, count, cursor, boundaries and role separation passed.');
    proofPhase='media-readiness';
    await prisma.fileUpload.update({where:{id:anchorFile},data:{processingStatus:'PENDING'}});
    assert.equal(await service.resumeAnchorEligible(where,undefined,'discover',old.id),false);await expectUnavailable(undefined);
  } finally {
    try { if(prisma) await prisma.$disconnect(); }
    finally {try {if(created){await admin.query('DROP DATABASE "'+db+'" WITH (FORCE)');const result=await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[db]);clean=result.rowCount===0;}}finally{await admin.end();}}
  }
  proofPhase='cleanup';
  assert.equal(clean,true);
  console.log(JSON.stringify({proof:'RUNWAY_RESUME_CURRENT_ANCHOR_DISPOSABLE',passed:true,cleanupPassed:true,deepOutsideCandidatePool:true,freshContinuationDedup:true,crossActorLaneDenied:true,currentVisibilitySuppressionRecheck:true,actualCollectionsHydrationAndLateVisibilityRecheck:true,independentCleanViewerSuspension:true,independentBrandAndCategorySuppression:true,providerActions:0}));
}
main().catch(error=>{
  const line=typeof error?.stack==='string'?error.stack.match(/verify-runway-resume-db\.cjs:(\d+):\d+/)?.[1]:undefined;
  const code=error?.code==='ERR_ASSERTION'?'ERR_ASSERTION':typeof error?.code==='string'&&/^P\d{4}$/.test(error.code)?error.code:'OTHER';
  console.error('[RUNWAY_RESUME_CURRENT_ANCHOR_DISPOSABLE] FAILED '+JSON.stringify({phase:proofPhase,code,line:line?Number(line):null}));
  process.exitCode=1;
});
