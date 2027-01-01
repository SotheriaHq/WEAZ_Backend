// Isolated actual PostgreSQL Admin Audit title search proof. No provider or live data.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {Client}=require('pg');
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
require('ts-node/register/transpile-only'); require('tsconfig-paths/register');
const {AdminAuditService}=require('../src/admin/services/admin-audit.service');
let proofPhase='runner-guards';
async function main(){
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');
  assert.equal(process.env.RUNNER_OS,'Linux');
  assert.equal(process.env.AUDIT_TITLE_DISPOSABLE_TEST,'1');
  assert.equal(process.env.THREADLY_PRISMA_SKIP_SEED,'true');
  assert.equal(process.env.DATABASE_URL,'postgresql://postgres:ci-disposable-only@localhost:5432/postgres');
  const url=new URL(process.env.DATABASE_URL);
  const db='wiez_audit_title_'+randomUUID().replaceAll('-','');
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
    const owner=await user(), actor=await user(), other=await user();
    await prisma.userProfile.create({data:{userId:actor.id,firstName:'HiddenActorNeedle',lastName:'Fixture'}});
    const brand=await prisma.brand.create({data:{id:randomUUID(),ownerId:owner.id,name:'Fixture Brand Needle'}});
    const design=await prisma.collection.create({data:{id:randomUUID(),ownerId:owner.id,title:'SIT QA - Plum Copper Loom Set'}});
    const store=await prisma.storeCollection.create({data:{id:randomUUID(),ownerId:owner.id,title:'Fixture Store Needle'}});
    const product=await prisma.product.create({data:{id:randomUUID(),brandId:brand.id,name:'Fixture Product Needle',price:100}});
    const literal=await prisma.collection.create({data:{id:randomUUID(),ownerId:owner.id,title:'Literal 50%_\\ needle'}});
    const decoy=await prisma.collection.create({data:{id:randomUUID(),ownerId:owner.id,title:'Literal 50XX needle'}});
    const event=(targetType,targetId,opts={})=>({id:randomUUID(),actorUserId:actor.id,action:'ADMIN_CONTENT_REVIEW_ACTION',targetType,targetId,createdAt:new Date('2026-01-01T00:00:00Z'),...opts});
    const matches=[event('DESIGN',design.id),event(' collection ',design.id),event('de_sign',design.id),event('De-sign',design.id)];
    const named=[event('brand',brand.id),event('product',product.id),event('Store_collection',store.id),event('collection',literal.id),event('collection',decoy.id)];
    const wrong=[event('user',design.id),event('product',design.id),event('design',design.id.toUpperCase()),event('design','not-a-uuid'),event('design',design.id+'\n'),event('DESİGN',design.id),event('design','ａ'+design.id.slice(1)),event('design','١'+design.id.slice(1))];
    const noise=Array.from({length:40},(_,i)=>event('other','noise-'+i,{createdAt:new Date('2026-01-02T00:00:00Z')}));
    const privateRow=event('other','private-only',{metadata:{note:'PrivateMetadataNeedle'},previousState:{note:'PrivatePreviousNeedle'},newState:{note:'PrivateStateNeedle'}});
    const foreign=event('design',design.id,{actorUserId:other.id,action:'ADMIN_COLLECTION_MODERATE'});
    await prisma.adminAuditLog.createMany({data:[...noise,...matches,...named,...wrong,privateRow,foreign]});
    const service=new AdminAuditService(prisma);
    const read=params=>service.findMany(params);
    const q='SIT QA - Plum Copper Loom Set';
    const ids=result=>result.items.map(x=>x.id);
    proofPhase='deep-title-search-and-keyset';
    const baseline=await read({limit:30});
    assert.equal(baseline.items.length,30);
    assert(!baseline.items.some(x=>x.targetLabel===q));
    const first=await read({q,limit:2});
    const second=await read({q,limit:2,cursor:first.nextCursor});
    const third=await read({q,limit:2,cursor:second.nextCursor});
    const full=await read({q,limit:100});
    const expected=[...matches,foreign].map(x=>x.id).sort().reverse();
    assert.deepEqual(ids(full),expected);
    assert.deepEqual([...ids(first),...ids(second),...ids(third)],expected);
    assert.equal(third.nextCursor,undefined);
    assert(full.items.every(x=>x.targetLabel===q));
    assert.equal((await read({q,cursor:randomUUID()})).items.length,0);
    proofPhase='kind-fencing-literals-and-filters';
    assert.deepEqual(ids(await read({q:'fixture brand needle'})),[named[0].id]);
    assert.deepEqual(ids(await read({q:'fixture product needle'})),[named[1].id]);
    assert.deepEqual(ids(await read({q:'fixture store needle'})),[named[2].id]);
    assert.deepEqual(ids(await read({q:'50%_\\'})),[named[3].id]);
    for (const hidden of ['HiddenActorNeedle','PrivateMetadataNeedle','PrivatePreviousNeedle','PrivateStateNeedle',"%' OR true --"])
      assert.equal((await read({q:hidden})).items.length,0);
    assert.deepEqual(ids(await read({q,actorUserId:other.id})),[foreign.id]);
    assert.deepEqual(ids(await read({q,action:'ADMIN_COLLECTION_MODERATE'})),[foreign.id]);
    assert.deepEqual(ids(await read({q,targetType:'DESIGN',targetId:design.id})),[matches[0].id]);
    assert(ids(await read({q:'Content Review Action',limit:100})).includes(matches[0].id));
    assert(ids(await read({q:design.id,limit:100})).includes(matches[0].id));
    assert(ids(await read({q:'not-a-uuid'})).includes(wrong[3].id));
    assert.deepEqual(ids(await read({q:'   ',limit:30})),ids(baseline));
    const updated='Fixture Updated Title';
    await prisma.collection.update({where:{id:design.id},data:{title:updated}});
    assert.equal((await read({q})).items.length,0);
    assert.deepEqual(ids(await read({q:updated,limit:100})),expected);
  } finally {
    try { if(prisma) await prisma.$disconnect(); }
    finally {try {if(created){await admin.query('DROP DATABASE "'+db+'" WITH (FORCE)');const result=await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[db]);clean=result.rowCount===0;}}finally{await admin.end();}}
  }
  proofPhase='cleanup';
  assert.equal(clean,true);
  console.log(JSON.stringify({proof:'ADMIN_AUDIT_TITLE_SEARCH_DISPOSABLE',passed:true,cleanupPassed:true,deepTitleMatch:true,stableTiesAndContinuation:true,kindAndMalformedIdFencing:true,literalSearch:true,privateFieldsExcluded:true,typedFiltersAndAliasPreserved:true,providerActions:0}));
}
main().catch(error=>{
  const line=typeof error?.stack==='string'?error.stack.match(/verify-admin-audit-title-db\.cjs:(\d+):\d+/)?.[1]:undefined;
  const code=error?.code==='ERR_ASSERTION'?'ERR_ASSERTION':typeof error?.code==='string'&&/^P\d{4}$/.test(error.code)?error.code:'OTHER';
  console.error('[ADMIN_AUDIT_TITLE_SEARCH_DISPOSABLE] FAILED '+JSON.stringify({phase:proofPhase,code,line:line?Number(line):null}));
  process.exitCode=1;
});
