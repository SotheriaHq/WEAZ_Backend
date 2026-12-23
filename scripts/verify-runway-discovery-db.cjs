require('dotenv').config({quiet:true});
process.env.TS_NODE_TRANSPILE_ONLY='true';
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const {Client}=require('pg');
const {randomUUID}=require('crypto');
const assert=require('assert/strict');
const {RunwayDiscoveryService,parseDiscoveryRequest}=require('../src/collections/runway-discovery.service');
const url=new URL(process.env.DATABASE_URL);
if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw new Error('Local disposable PostgreSQL required');
const client=new Client({connectionString:url.toString()});
async function main(){
  await client.connect();
  await client.query('BEGIN');
  await client.query(`CREATE TEMP TABLE "User" ("_id" uuid PRIMARY KEY,status text,"adminSuspendedReason" text,"deactivatedAt" timestamp,username text);
    CREATE TEMP TABLE "Brand" ("_id" uuid,"ownerId" uuid,name text,"isFeaturedBlocked" bool);
    CREATE TEMP TABLE "Collection" ("_id" uuid PRIMARY KEY,"ownerId" uuid,domain text,status text,visibility text,"deletedAt" timestamp,"isFeaturedBlocked" bool,tags text[],"categoryId" uuid,"createdAt" timestamp,title text,description text);
    CREATE TEMP TABLE "ContentSubmission" ("designId" uuid,"legacyCollectionId" uuid,"entityType" text,status text,"targetStatus" text,"previousStatus" text,"submittedAt" timestamp,"reviewedAt" timestamp);
    CREATE TEMP TABLE "FileUpload" ("_id" uuid PRIMARY KEY,"processingStatus" text,"originalDeletedAt" timestamp,"s3Url" text);
    CREATE TEMP TABLE "CollectionMedia" ("collectionId" uuid,"fileUploadId" uuid);
    CREATE TEMP TABLE "CollectionCategory" ("_id" uuid,slug text,name text,"isActive" bool);
    CREATE TEMP TABLE "Tag" ("normalizedName" text,"displayName" text,status text,"isBanned" bool,"aliasOfTagId" uuid);
    CREATE TEMP TABLE "EntityFilter" ("entityId" uuid,"entityType" text,"filterValueId" uuid);
    CREATE TEMP TABLE "FilterValue" ("_id" uuid,slug text,name text,"isActive" bool,"dimensionId" uuid);
    CREATE TEMP TABLE "FilterDimension" ("_id" uuid,"isActive" bool);
    CREATE TEMP TABLE user_content_suppressions ("userId" uuid,"expiresAt" timestamp,"suppressionType" text,"targetType" text,"targetId" text,"brandId" uuid,"categoryId" uuid);
    CREATE TEMP TABLE user_feed_signals ("userId" uuid,"targetType" text,"targetId" text,"signalType" text,"createdAt" timestamp);
    CREATE TEMP TABLE personalization_resets ("userId" uuid,"resetType" text,"resetAt" timestamp);
    CREATE TEMP TABLE market_signal_aggregate_daily ("targetId" text,"targetType" text,surface text,"bucketDate" timestamp,"userId" uuid,"anonymousSessionId" text,"itemImpressions" int,"itemOpens" int,clicks int);`);
  const owners=Array.from({length:7},()=>randomUUID()),viewer=randomUUID(),otherViewer=randomUUID();
  for(const [i,owner] of [...owners,viewer,otherViewer].entries()){
    await client.query(`INSERT INTO "User" VALUES($1,$2,NULL,NULL,$3)`,[owner,i===6?'SUSPENDED':'ACTIVE','designer'+i]);
    if(i<7)await client.query(`INSERT INTO "Brand" VALUES($1,$2,$3,false)`,[randomUUID(),owner,'Brand '+i]);
  }
  const file=randomUUID(),notReady=randomUUID(),category=randomUUID(),otherCategory=randomUUID(),dimension=randomUUID(),feature=randomUUID();
  await client.query(`INSERT INTO "FileUpload" VALUES($1,'READY',NULL,'ready'),($2,'PROCESSING',NULL,'pending')`,[file,notReady]);
  await client.query(`INSERT INTO "CollectionCategory" VALUES($1,'formal','Formal',true),($2,'casual','Casual',true)`,[category,otherCategory]);
  await client.query(`INSERT INTO "Tag" VALUES('adire','Adire','APPROVED',false,NULL),('banned','Banned','APPROVED',true,NULL)`);
  await client.query(`INSERT INTO "FilterDimension" VALUES($1,true)`,[dimension]);
  await client.query(`INSERT INTO "FilterValue" VALUES($1,'aso-oke','Aso Oke',true,$2)`,[feature,dimension]);
  const ownerById=new Map(),creation=new Map(),all=[];
  async function design(owner,title,{age=0,tags=['adire'],cat=category,visibility='PUBLIC',status='PUBLISHED',blocked=false,ready=true,related=true}={}){
    const id=randomUUID(),date=new Date(Date.now()-age*1000);
    await client.query(`INSERT INTO "Collection" VALUES($1,$2,'DESIGN',$3,$4,NULL,$5,$6,$7,$8,$9,NULL)`,[id,owner,status,visibility,blocked,tags,cat,date,title]);
    await client.query(`INSERT INTO "CollectionMedia" VALUES($1,$2)`,[id,ready?file:notReady]);
    if(related)await client.query(`INSERT INTO "EntityFilter" VALUES($1,'DESIGN',$2)`,[id,feature]);
    ownerById.set(id,owner);creation.set(id,date);all.push(id);return id;
  }
  const anchor=await design(owners[0],'Anchor');
  const sameOwner=[];
  for(let i=0;i<4;i++)sameOwner.push(await design(owners[0],'Wave '+i,{age:i+60}));
  const others=[];
  for(let i=1;i<=5;i++)others.push(await design(owners[i],'Wave '+i,{age:100+i}));
  const newlyPublished=await design(owners[4],'Wave old draft new approval',{age:30*86400});
  const legacyRepublished=await design(owners[5],'Wave already published review',{age:40*86400});
  const originalApproval=new Date(creation.get(sameOwner[3]).getTime()+10);
  // First approval, later republish review; only the first approval counts.
  await client.query(`INSERT INTO "ContentSubmission" VALUES
    (NULL,$1,'DESIGN','APPROVED','PUBLISHED','DRAFT',$2,$2),
    ($1,NULL,'DESIGN','APPROVED','PUBLISHED','PUBLISHED',NOW(),NOW()),
    (NULL,$3,'DESIGN','APPROVED','PUBLISHED','DRAFT',NOW(),NOW()),
    (NULL,$4,'DESIGN','APPROVED','PUBLISHED','PUBLISHED',NOW(),NOW())`,
    [sameOwner[3],originalApproval,newlyPublished,legacyRepublished]);
  const hidden=await design(owners[1],'Wave hidden',{age:140});
  const negative=await design(owners[2],'Wave negative',{age:141});
  const excluded=[
    await design(owners[3],'Wave private',{visibility:'PRIVATE'}),
    await design(owners[4],'Wave draft',{status:'DRAFT'}),
    await design(owners[5],'Wave blocked',{blocked:true}),
    await design(owners[6],'Wave suspended'),
    await design(owners[3],'Wave processing',{ready:false}),
    await design(owners[4],'Wave banned',{tags:['banned']}),
    await design(owners[5],'Wave casual',{cat:otherCategory}),
  ];
  await client.query(`INSERT INTO user_content_suppressions VALUES($1,NULL,'HIDE_ITEM','DESIGN',$2,NULL,NULL)`,[viewer,hidden]);
  await client.query(`INSERT INTO user_feed_signals VALUES($1,'DESIGN',$2,'NOT_INTERESTED',NOW())`,[viewer,negative]);
  await client.query(`INSERT INTO market_signal_aggregate_daily VALUES($1,'DESIGN','DESIGN_FEED',NOW(),NULL,NULL,100,20,2),($2,'DESIGN','DESIGN_FEED',NOW(),NULL,NULL,10,4,1)`,[sameOwner[0],others[0]]);
  const sessions=new Map(),rawQueries=[];
  const prisma={
    $queryRaw: q=>{rawQueries.push(q);return client.query(q.text,q.values).then(res=>res.rows)},
    user:{findUnique:({where})=>client.query(`SELECT status,"deactivatedAt" FROM "User" WHERE "_id"=$1`,[where.id]).then(r=>r.rows[0])},
    entityFilter:{findMany:({where})=>client.query(`SELECT "entityId","filterValueId" FROM "EntityFilter" WHERE "entityId"=ANY($1::uuid[])`,[where.entityId.in]).then(r=>r.rows)},
    tag:{findMany:({where})=>client.query(`SELECT "normalizedName" FROM "Tag" WHERE "normalizedName"=ANY($1::text[]) AND status='APPROVED' AND NOT "isBanned"`,[where.normalizedName.in]).then(r=>r.rows)},
    marketSignalAggregateDaily:{groupBy:({where})=>client.query(`SELECT "targetId",sum("itemImpressions")::int AS impressions,sum("itemOpens")::int AS opens,sum(clicks)::int AS clicks FROM market_signal_aggregate_daily WHERE "targetId"=ANY($1::text[]) GROUP BY "targetId"`,[where.targetId.in]).then(r=>r.rows.map(row=>({targetId:row.targetId,_sum:{itemImpressions:row.impressions,itemOpens:row.opens,clicks:row.clicks}})))},
    runwayFeedSession:{create:async({data})=>{sessions.set(data.id,{...data,createdAt:new Date()})},findFirst:async({where})=>{const row=sessions.get(where.id);return row?.userId===where.userId&&row.categoryKey===where.categoryKey&&row.expiresAt>where.expiresAt.gt?row:null}},
    personalizationReset:{findFirst:async()=>null},
  };
  const service=new RunwayDiscoveryService(prisma);
  const req=extra=>parseDiscoveryRequest({anchorDesignId:anchor,query:'Wave',tag:'adire',category:'formal',requesterId:viewer,...extra});
  const first=await service.page(req({sort:'recommended'}));
  assert.equal(first.ids.length,6);assert.ok(new Set(first.ids.map(id=>ownerById.get(id))).size>=4);
  for(let i=1;i<first.ids.length;i++)assert.notEqual(ownerById.get(first.ids[i]),ownerById.get(first.ids[i-1]));
  const next=await service.page(req({sort:'recommended',cursor:first.nextCursor}));
  assert.equal(next.ids.length,5);assert.equal(new Set([...first.ids,...next.ids]).size,11);
  assert.ok([...first.ids,...next.ids].every(id=>!excluded.includes(id)&&![anchor,hidden,negative].includes(id)));
  assert.deepEqual((await service.page(req({sort:'recommended',cursor:first.nextCursor,requesterId:otherViewer}))).ids,[]);
  const newest=await service.page(req({sort:'newest',limit:'3'}));
  assert.deepEqual(newest.ids,[newlyPublished,...sameOwner.slice(0,2)]);
  const rest=await service.page(req({sort:'newest',limit:'24',cursor:newest.nextCursor}));
  const sorted=[newlyPublished,...[...sameOwner,...others,legacyRepublished].sort((a,b)=>creation.get(b)-creation.get(a)||a.localeCompare(b))];
  assert.deepEqual([...newest.ids,...rest.ids],sorted);
  assert.ok((await service.page(req({sort:'newest',query:"' OR TRUE --"}))).ids.length===0);
  const random=await service.page(req({sort:'random',limit:'3'}));
  const secondRandom=await service.page(req({sort:'random',limit:'24',cursor:random.nextCursor}));
  assert.equal(new Set([...random.ids,...secondRandom.ids]).size,11);
  await assert.rejects(()=>service.page(req({sort:'random',cursor:random.nextCursor,query:'else'})),/Invalid discovery cursor/);
  assert.equal((await service.page(req({sort:'newest',requesterId:undefined,limit:'24'}))).ids.length,13);
  // Removals between pages are checked against live eligibility.
  await client.query(`UPDATE "Collection" SET visibility='PRIVATE' WHERE "_id"=$1`,[first.ids[0]]);
  assert.equal((await service.revalidate(req({}),first.ids)).has(first.ids[0]),false);
  // Representative indexed local data; no claim about production throughput.
  await client.query(`CREATE INDEX ON "Collection" (status,visibility,"createdAt");
    CREATE INDEX ON "Collection" ("ownerId",domain,status,"createdAt");
    CREATE INDEX ON "ContentSubmission" ("designId",status);
    CREATE INDEX ON "ContentSubmission" ("legacyCollectionId",status);
    CREATE INDEX ON "CollectionMedia" ("collectionId");
    CREATE INDEX ON market_signal_aggregate_daily ("targetType","targetId","bucketDate");
    INSERT INTO "User" SELECT gen_random_uuid(),'ACTIVE',NULL,NULL,'scale-designer-'||i FROM generate_series(1,100) i;
    INSERT INTO "Brand" SELECT gen_random_uuid(),"_id",'Scale Brand',false FROM "User" WHERE username LIKE 'scale-designer-%';`);
  await client.query(`INSERT INTO "Collection" SELECT gen_random_uuid(),u."_id",'DESIGN','PUBLISHED','PUBLIC',NULL,false,ARRAY['adire']::text[],$1,
    NOW()-interval '7 days'-(i*interval '1 second'),'Scale garment '||i,NULL
    FROM "User" u CROSS JOIN generate_series(1,20) i WHERE u.username LIKE 'scale-designer-%'`,[category]);
  await client.query(`INSERT INTO "CollectionMedia" SELECT "_id",$1 FROM "Collection" WHERE title LIKE 'Scale garment %'`,[file]);
  await client.query(`INSERT INTO "ContentSubmission" SELECT NULL,"_id",'DESIGN','APPROVED','PUBLISHED','DRAFT',"createdAt","createdAt"+interval '1 day'
    FROM "Collection" WHERE title LIKE 'Scale garment %';
    ANALYZE "User"; ANALYZE "Collection"; ANALYZE "CollectionMedia"; ANALYZE "ContentSubmission"; ANALYZE "Brand";`);
  rawQueries.length=0;
  const scaled=await service.page(req({query:'Scale garment',sort:'recommended'}));
  assert.equal(scaled.ids.length,6);assert.ok(scaled.hasNextPage);
  await service.page(req({query:'Scale garment',sort:'newest'}));
  await service.page(req({query:'Scale garment',sort:'random'}));
  const representative=rawQueries.filter(q=>q.text.includes('ORDER BY')&&q.text.includes('LIMIT')&&(q.text.includes('publication.')||q.text.includes('md5(')));
  assert.ok(representative.length>=5);
  const plans=[];
  for(const q of representative){
    const plan=(await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+q.text,q.values)).rows[0]['QUERY PLAN'][0];
    assert.ok(plan.Plan && Number.isFinite(plan['Execution Time']));
    plans.push({rows:plan.Plan['Actual Rows'],executionMs:Math.round(plan['Execution Time']*100)/100});
  }
  console.log('Discovery representative local EXPLAIN: 2,000 designs / 100 owners; bounded plans',JSON.stringify(plans));
  console.log('Discovery SQL passed: exact tag/category/text, privacy/status/media/suspension and negative exclusions, six-card diversity, stable recommended/random/newest pagination, viewer scope, no duplicate or active card, revalidation.');
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(async()=>{await client.query('ROLLBACK').catch(()=>{});await client.end()});
