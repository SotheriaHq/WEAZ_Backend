const fs = require('node:fs');
const {Client} = require('pg');
const {randomUUID} = require('node:crypto');
const assert = require('node:assert/strict');

async function rehearse() {
  const url = new URL(process.env.IDENTITY_REHEARSAL_URL);
  assert.ok(['localhost','127.0.0.1','[::1]'].includes(url.hostname));
  const client = new Client({connectionString:url.href,connectionTimeoutMillis:3000});
  await client.connect();
  try {
    await client.query('BEGIN');
    const schema = 'kyc_' + randomUUID().replaceAll('-','');
    await client.query('CREATE SCHEMA ' + schema);
    await client.query('SET LOCAL search_path TO '+schema+',pg_catalog');
    await client.query(`CREATE TYPE "AdminAuditAction" AS ENUM ('ADMIN_VERIFICATION_CLAIM');
      CREATE TABLE "User"("_id" uuid PRIMARY KEY);
      CREATE TABLE "Brand"("_id" uuid PRIMARY KEY);
      CREATE TABLE "BrandVerificationAttempt" (LIKE public."BrandVerificationAttempt" INCLUDING ALL);
    `);
    for (const migration of ['20261202190000_verification_reveal','20261202200000_brand_identity','20261202203000_invalidate_brand_identity']) {
      const sql = fs.readFileSync('prisma/migrations/'+migration+'/migration.sql','utf8');
      await client.query(sql.replace(/^BEGIN;/,'').replace(/COMMIT;\s*$/,''));
    }
    const [person,brand,application,customer] = Array.from({length:4},() => randomUUID());
    await client.query('INSERT INTO "User" VALUES ($1)',[person]);
    await client.query('INSERT INTO "Brand" VALUES ($1)',[brand]);
    await client.query('INSERT INTO "BrandVerificationAttempt"("_id","brandId","attemptNumber",status,"updatedAt") VALUES ($1,$2,1,\'PENDING\',now())',[application,brand]);
    assert.equal((await client.query('SELECT count(*) n FROM "BrandIdentityCheck"')).rows[0].n,'0');
    await client.query(`INSERT INTO "IdentityCustomer"(id,subject,provider,merchant,environment)
      VALUES($1,$2,'PAYSTACK','fixture','test')`,[customer,person]);
    const submit = () => client.query(`INSERT INTO "BrandIdentityCheck"(id,"brandId","applicationId","customerId",capacity,revision,policy,purpose,"consentVersion",deadline,"deleteAfter",state,"inputKey")
      VALUES($1,$2,$3,$4,'LEGAL_OWNER','fixture','v1','brand-kyc','fixture',now(),now(),'CREATED','fixture')`,[randomUUID(),brand,application,customer]);
    const otherBrand = randomUUID();
    await client.query('INSERT INTO "Brand" VALUES ($1)',[otherBrand]);
    await client.query('INSERT INTO "BrandIdentityApplicant"("applicationId",subject,"nominatedBy",capacity) VALUES($1,$2,$2,$3)',[application,person,'DIRECTOR']);
    await submit();
    await client.query('SAVEPOINT wrong_brand');
    await assert.rejects(client.query('UPDATE "BrandIdentityCheck" SET "brandId"=$1',[otherBrand]),e=>e.code==='23503');
    await client.query('ROLLBACK TO SAVEPOINT wrong_brand');
    await client.query('SAVEPOINT duplicate');
    await assert.rejects(submit(),e=>e.code==='23505');
    await client.query('ROLLBACK TO SAVEPOINT duplicate');
    await client.query(`UPDATE "BrandIdentityCheck" SET state='SUPERSEDED'`);
    await submit();
    await client.query('INSERT INTO "BrandVerificationAttempt"("_id","brandId","attemptNumber",status,"updatedAt") VALUES ($1,$2,2,\'PENDING\',now())',[randomUUID(),brand]);
    assert.equal((await client.query(`SELECT count(*) n FROM "BrandIdentityCheck" WHERE state<>'SUPERSEDED'`)).rows[0].n,'0');
    console.log('PASS: migration chain, historical application, duplicate guard and superseding');
  } finally { await client.query('ROLLBACK'); await client.end(); }
}
rehearse().catch(e=>{console.error(e.code || e.name);process.exitCode=1;});
