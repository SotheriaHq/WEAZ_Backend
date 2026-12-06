const fs=require('fs'),{Client}=require('pg'),{randomUUID}=require('crypto'),assert=require('node:assert/strict');
const {recordIdentityEvent}=require('../src/brand-verification/identity-inbox');
const {reconcileIdentity}=require('../src/brand-verification/identity-reconciliation');
const {readPersonalIdentityResult}=require('../src/brand-verification/identity-result');
const {guardIdentityApproval}=require('../src/brand-verification/identity-approval');
const {startIdentityCheck}=require('../src/brand-verification/identity-submission');
const {BrandIdentityController}=require('../src/brand-verification/brand-identity.controller');
const {BrandVerificationCronService}=require('../src/brand-verification/brand-verification-cron.service');
const {identityStatus}=require('../src/brand-verification/identity-status');
const {identityHistory}=require('../src/brand-verification/identity-review');
async function main(){
 const url=new URL(process.env.IDENTITY_REHEARSAL_URL);assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname));
 const client=new Client({connectionString:url.href,connectionTimeoutMillis:3000});await client.connect();
 const sql=(parts,args)=>client.query(parts.reduce((s,v,i)=>s+(i?'$'+i:'')+v,''),args);
 const tx={$queryRaw:async(parts,...args)=>(await sql(parts,args)).rows,$executeRaw:async(parts,...args)=>(await sql(parts,args)).rowCount,
 $transaction:async fn=>fn(tx)};
 Object.assign(process.env,{PAYSTACK_DEPLOYMENT:'test',PAYSTACK_MERCHANT_ID:'fixture',PAYSTACK_SECRET_KEY:'sk_test_'+'a'.repeat(40),
 KYC_COLLECTION_ENABLED:'true',KYC_PROVIDER_ENABLED:'true',KYC_ENFORCEMENT_ENABLED:'true',KYC_APPROVED_DISCLOSURE:'fixture',
 KYC_SUBJECT_HOURLY_LIMIT:'5',KYC_BRAND_HOURLY_LIMIT:'5',KYC_MERCHANT_HOURLY_ATTEMPTS:'5',KYC_PENDING_MINUTES:'5',
 KYC_CONSENT_VERSION:'fixture',KYC_POLICY_VERSION:'fixture',KYC_PROCESSING_APPROVAL:'fixture',KYC_RESULT_VALID_HOURS:'1',
 KYC_RETENTION_HOURS:'2',KYC_ACTIVE_KEY_ID:'fixture',KYC_HMAC_KEY_fixture:'a'.repeat(64)});
 const [person,brand,application,customer,attempt]=Array.from({length:5},()=>randomUUID());
 const schema='kyc_'+randomUUID().replaceAll('-','');
 let committed=false;
 try{
 await client.query('BEGIN');await client.query('CREATE SCHEMA '+schema);
 await client.query('SET LOCAL search_path TO '+schema+',pg_catalog');
 await client.query(`CREATE TABLE "User"("_id" uuid PRIMARY KEY,status text);
 CREATE TABLE "Brand"("_id" uuid PRIMARY KEY,"ownerId" uuid,"verificationAttemptNumber" int,"verificationReviewedById" uuid);
 CREATE TABLE "BrandVerificationAttempt" (LIKE public."BrandVerificationAttempt" INCLUDING ALL)`);
 for(const m of ['20261203112000_brand_identity','20261203113000_invalidate_brand_identity','20261206110000_preserve_identity_on_review_claim']){
 const file=fs.readFileSync('prisma/migrations/'+m+'/migration.sql','utf8');await client.query(file.replace(/^BEGIN;/,'').replace(/COMMIT;\s*$/,''));
 }
 await client.query('INSERT INTO "User" VALUES ($1,\'ACTIVE\')',[person]);
 await client.query('INSERT INTO "Brand" VALUES($1,$2,1,$2)',[brand,person]);
 await client.query(`INSERT INTO "BrandVerificationAttempt"("_id","brandId","attemptNumber",status,"authorityType","legalEntityType","cacCertificateKey","ownerLegalFirstName","ownerLegalLastName","updatedAt") VALUES($1,$2,1,'PENDING','LEGAL_OWNER','SOLE_PROPRIETORSHIP','fixture','Ada','Eze',now())`,[application,brand]);
 await client.query(`INSERT INTO "BrandIdentityApplicant"("applicationId",subject,"nominatedBy",capacity) VALUES($1,$2,$2,'LEGAL_OWNER')`,[application,person]);
 await client.query(`INSERT INTO "IdentityCustomer" VALUES($1,$2,'PAYSTACK','fixture','test','CUS_fixture','1')`,[customer,person]);
 await client.query(`INSERT INTO "BrandIdentityCheck"(id,"brandId","applicationId","customerId",capacity,revision,policy,purpose,"consentVersion",deadline,"deleteAfter",state,"inputKey")
 VALUES($1,$2,$3,$4,'LEGAL_OWNER','1','fixture','brand-kyc','fixture',now()+interval '1 minute',now()+interval '2 hours','PENDING','fixture')`,[attempt,brand,application,customer]);
 const event={event:'customeridentification.success',data:{customer_code:'CUS_fixture',customer_id:'1'}};
 await recordIdentityEvent(tx,'fixture',event);await recordIdentityEvent(tx,'fixture',event);
 assert.equal((await client.query('SELECT count(*) n FROM "IdentityEventReceipt"')).rows[0].n,'1');
 assert.equal((await identityStatus(tx,brand,person)).state,'PENDING');
 await assert.rejects(identityStatus(tx,brand,randomUUID()),/unavailable/);
 await assert.rejects(guardIdentityApproval(tx,brand,application),/incomplete/);
 Object.assign(process.env,{KYC_PREVIOUS_KEY_IDS:'fixture',KYC_ACTIVE_KEY_ID:'rotated',KYC_HMAC_KEY_rotated:'b'.repeat(64)});
 await recordIdentityEvent(tx,'fixture',event);
 assert.equal((await client.query('SELECT count(*) n FROM "IdentityEventReceipt"')).rows[0].n,'1');
 await recordIdentityEvent(tx,'wrong',event);
 await recordIdentityEvent(tx,'fixture',{...event,event:'customeridentification.failed'});
 const history=await identityHistory(tx,brand,person);assert.equal(history.length,1);
 const provider={profile:async()=>({firstName:'Ada',lastName:'Eze'})};
 await reconcileIdentity(tx,provider);assert.equal((await identityStatus(tx,brand,person)).state,'PENDING');
 // Fixture-only attribution establishes a positive evidence case unreachable from Paystack's documented callback.
 await client.query(`UPDATE "IdentityEventReceipt" SET "attemptId"=$1,disposition='CORRELATED'
 WHERE merchant='fixture' AND outcome='customeridentification.success'`,[attempt]);
 await reconcileIdentity(tx,provider);await guardIdentityApproval(tx,brand,application);
 await client.query('UPDATE "BrandVerificationAttempt" SET "reviewStartedAt"=now() WHERE "_id"=$1',[application]);
 await guardIdentityApproval(tx,brand,application);
 await client.query('UPDATE "BrandVerificationAttempt" SET "reviewStartedAt"=NULL WHERE "_id"=$1',[application]);
 await guardIdentityApproval(tx,brand,application);
 // Publish only the generated fixture schema so a second PostgreSQL session can contend for its rows.
 await client.query('COMMIT');committed=true;
 await client.query('BEGIN');await client.query('SET LOCAL search_path TO '+schema+',pg_catalog');
 await guardIdentityApproval(tx,brand,application);
 const rival=new Client({connectionString:url.href,connectionTimeoutMillis:3000});
 await rival.connect();
 try {
   await rival.query('BEGIN');await rival.query('SET LOCAL search_path TO '+schema+',pg_catalog');
   await rival.query("SET LOCAL lock_timeout='250ms'");
   const competitor={$queryRaw:async(parts,...args)=>(await rival.query(parts.reduce((q,part,i)=>q+(i?'$'+i:'')+part,''),args)).rows};
   // Both administrative approval entry points call this guard inside their decision transaction.
   await assert.rejects(guardIdentityApproval(competitor,brand,application),error=>error.code==='55P03');
 } finally {await rival.query('ROLLBACK');await rival.end();}
 const binding={subject:person,brandId:brand,applicationId:application,attemptId:attempt,revision:'1',merchant:'fixture',environment:'test',policy:'fixture',purpose:'brand-kyc'};
 assert.equal((await readPersonalIdentityResult(tx,person,binding)).payoutDestinationOwnership,'UNAVAILABLE');
 await client.query(`UPDATE "BrandVerificationAttempt" SET "ownerLegalFirstName"='Changed' WHERE "_id"=$1`,[application]);
 assert.equal(await readPersonalIdentityResult(tx,person,binding),null);
 // Exercise real admission SQL and an overlapping retry while the synthetic provider has yet to respond.
 tx.brand={findUnique:async()=>({ownerId:person,verificationAttemptNumber:1,verificationStatus:'IN_REVIEW'})};
 tx.brandVerificationAttempt={findFirst:async()=>(await client.query('SELECT *, "_id" AS id FROM "BrandVerificationAttempt" WHERE "_id"=$1',[application])).rows[0]};
 tx.user={findFirst:async()=>({email:'fixture@example.invalid'})};
 const body={applicationId:application,bvn:'0'.repeat(11),accountNumber:'0'.repeat(10),bankCode:'000',consent:true,consentVersion:'fixture'};
 const controller=new BrandIdentityController(tx), actor={user:{id:person}};
 await assert.rejects(startIdentityCheck(tx,brand,randomUUID(),body,{}),/unavailable/);
 let dispatches=0;
 const delayed={identify:async()=>{
   dispatches++;
   const duplicate=await startIdentityCheck(tx,brand,person,body,delayed);
   assert.equal(duplicate.state,'PENDING');
   await assert.rejects(startIdentityCheck(tx,brand,person,{...body,bankCode:'001'},delayed),/withdraw/);
   await recordIdentityEvent(tx,'fixture',event);
 }};
 const pending=await startIdentityCheck(tx,brand,person,body,delayed);
 assert.equal(pending.state,'PENDING');assert.equal(dispatches,1);
 const cron=new BrandVerificationCronService(tx,null,null);
 await client.query(`UPDATE "BrandIdentityCheck" SET deadline=now() WHERE id=$1`,[pending.id]);await cron.expireIdentityEvidence();
 assert.equal((await identityStatus(tx,brand,person)).state,'UNKNOWN');
 await controller.withdraw(brand,actor);
 const cleared=(await client.query('SELECT * FROM "BrandIdentityCheck" WHERE id=$1',[pending.id])).rows[0];
 assert.deepEqual(cleared.attributes,{});assert.equal(cleared.inputKey,'');assert.ok(cleared.withdrawnAt);
 await assert.rejects(guardIdentityApproval(tx,brand,application),/incomplete/);
 process.env.KYC_SUBJECT_HOURLY_LIMIT='1';
 await assert.rejects(startIdentityCheck(tx,brand,person,body,delayed),/retry later/);
 await client.query('UPDATE "BrandIdentityCheck" SET "deleteAfter"=now()');
 await client.query('UPDATE "IdentityEventReceipt" SET "deleteAfter"=now()');await cron.expireIdentityEvidence();
 for(const table of ['BrandIdentityCheck','IdentityEventReceipt','IdentityCustomer'])
   assert.equal((await client.query('SELECT count(*) n FROM "'+table+'"')).rows[0].n,'0');
 console.log('PASS: PG signed-handler downstream isolation, scoped dedup, pending quarantine, guarded synthetic success, contracted reuse and material edit invalidation');
 }finally{
 await client.query('ROLLBACK');
 if(committed && /^kyc_[0-9a-f]{32}$/.test(schema)) await client.query('DROP SCHEMA '+schema+' CASCADE');
 await client.end();
 }
}
main().catch(e=>{console.error(e.code??e.name, e.message.includes('authentication')?'connection rejected':e.message.slice(0,180));process.exitCode=1;});
