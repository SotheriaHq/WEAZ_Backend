const fs = require('node:fs');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

async function main() {
  const url = new URL(process.env.P01_REHEARSAL_DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  const baseline = fs.readFileSync(process.argv[2], 'utf8');
  const migration = fs.readFileSync('prisma/migrations/20261203110000_paystack_origin/migration.sql','utf8');
  const inventory = fs.readFileSync('docs/operations/paystack-reconciliation.sql','utf8');
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query("SET LOCAL lock_timeout='250ms'");
    const schema = 'p01_' + randomUUID().replaceAll('-','');
    await client.query('CREATE SCHEMA ' + schema);
    await client.query('SET LOCAL search_path TO ' + schema + ',pg_catalog');
    const models = ['PaymentAttempt','SavedPaymentMethod','BrandSubscription','BrandSubscriptionInvoice','BrandSubscriptionPaymentCapture',
      'StorePaymentAccount','StorePayoutBankClaim','StorePaymentAccountSync','StorePayoutRecipientRetirement',
      'Payout','StandardOrderRefund','CustomOrderQueueRefund','ProviderRefundIdentity'];
    for (const statement of baseline.match(/CREATE (?:TYPE|TABLE|UNIQUE INDEX)[^;]+;/gs) ?? []) {
      if (statement.startsWith('CREATE TYPE') || models.some(model => statement.startsWith('CREATE TABLE "' + model + '"') ||
        statement.includes(' ON "' + model + '"'))) await client.query(statement);
    }
    const refundBaseline = fs.readFileSync('prisma/migrations/20261028093000_provider_refund_identity/migration.sql','utf8');
    const registryTriggers = refundBaseline.slice(refundBaseline.indexOf('CREATE FUNCTION wiez_register_provider_refund_identity'), refundBaseline.indexOf('CREATE FUNCTION wiez_refund_settlement_requires_owner'));
    assert.ok(registryTriggers.includes('ProviderRefundIdentity_immutable'));
    await client.query(registryTriggers);
    const lateMigration = fs.readFileSync('prisma/migrations/20261203100000_late_capture_recovery/migration.sql','utf8');
    await client.query(lateMigration);
    const insert = 'INSERT INTO "StorePayoutRecipientRetirement" ("recipientCode","brandId","replacementCode","updatedAt") VALUES ($1,$2,$3,now())';
    const brand = randomUUID();
    await client.query(insert,['legacy-recipient',brand,'legacy-replacement']);
    const accountId = randomUUID(), payoutId = randomUUID();
    await client.query(`INSERT INTO "StorePaymentAccount" ("_id","brandId",status,"transferRecipientCode","transferRecipientActive","updatedAt") VALUES ($1,$2,'ACTIVE','legacy-active-recipient',true,now())`, [accountId,brand]);
    await client.query(`INSERT INTO "Payout" ("_id","brandId",amount,status,"providerRecipientCode","providerTransferReference","providerTransferStatus","updatedAt") VALUES ($1,$2,100,'PROCESSING','legacy-active-recipient','legacy-pending-transfer','PENDING',now())`, [payoutId,brand]);
    await client.query(migration.trim().replace(/^BEGIN;/,'').replace(/COMMIT;$/,''));
    const account = await client.query('SELECT status,"transferRecipientCode","transferRecipientActive","paystackMerchantId","paystackEnvironment" FROM "StorePaymentAccount" WHERE "_id"=$1',[accountId]);
    assert.deepEqual(account.rows,[{status:'ACTIVE',transferRecipientCode:'legacy-active-recipient',transferRecipientActive:true,paystackMerchantId:null,paystackEnvironment:null}]);
    const payout = await client.query('SELECT status,"providerRecipientCode","providerTransferReference","providerTransferStatus","paystackMerchantId","paystackEnvironment" FROM "Payout" WHERE "_id"=$1',[payoutId]);
    assert.deepEqual(payout.rows,[{status:'PROCESSING',providerRecipientCode:'legacy-active-recipient',providerTransferReference:'legacy-pending-transfer',providerTransferStatus:'PENDING',paystackMerchantId:null,paystackEnvironment:null}]);
    const legacy = await client.query('SELECT "paystackMerchantId","replacementCode" FROM "StorePayoutRecipientRetirement"');
    assert.deepEqual(legacy.rows,[{paystackMerchantId:null,replacementCode:'legacy-replacement'}]);
    for (const merchant of ['personal','business']) {
      await client.query('INSERT INTO "StorePayoutRecipientRetirement" ("recipientCode","brandId","replacementCode","updatedAt","paystackMerchantId","paystackEnvironment") VALUES ($1,$2,$3,now(),$4,$5)',
        ['same',brand,'replacement',merchant,'test']);
    }
    await client.query('SAVEPOINT duplicate');
    await assert.rejects(client.query('INSERT INTO "StorePayoutRecipientRetirement" ("recipientCode","brandId","replacementCode","updatedAt","paystackMerchantId","paystackEnvironment") VALUES ($1,$2,$3,now(),$4,$5)',
      ['same',brand,'different','business','test']),
      error => error.code === '23505');
    await client.query('ROLLBACK TO SAVEPOINT duplicate');
    await client.query('SAVEPOINT immutable');
    await assert.rejects(client.query('UPDATE "StorePayoutRecipientRetirement" SET "paystackMerchantId"=$1 WHERE "paystackMerchantId"=$2',
      ['business','personal']), error => error.message === 'PAYSTACK_ORIGIN_IMMUTABLE');
    await client.query('ROLLBACK TO SAVEPOINT immutable');
    const { assess } = require('./paystack-origin-dry-run.cjs');
    const id = randomUUID();
    await client.query(`INSERT INTO "PaymentAttempt"(id,provider,"providerMode","paymentMethod",status,reference,amount,"updatedAt")
      VALUES ($1,'PAYSTACK','live','PAYSTACK','PENDING','fixture-ref',1,now())`,[id]);
    const input = [{id,resource:'PaymentAttempt',reference:'fixture-ref',merchantId:'personal',environment:'test',evidence:'sandbox export fixture'}];
    const approved = new Set(['personal','business']);
    const first = await assess(client,input,approved);
    assert.equal(first.counts.eligible,1);
    assert.deepEqual(await assess(client,input,approved),first);
    assert.equal((await assess(client,[{...input[0],reference:'different'}],approved)).counts.conflict,1);
    assert.equal((await assess(client,[{...input[0],evidence:''}],approved)).counts.unknown,1);
    const unchanged = await client.query('SELECT "paystackMerchantId" AS origin FROM "PaymentAttempt" WHERE id=$1',[id]);
    assert.equal(unchanged.rows[0].origin,null);
    const addRefund = async attempt => {
      const refund = randomUUID();
      await client.query(`INSERT INTO "StandardOrderRefund"(id,"requestKey","orderId","paymentAttemptId","escrowHoldId",provider,trigger,reason,amount,currency,"settlementAmount","settlementCurrency","breakdownJson","providerRefundId","updatedAt")
        VALUES ($1,$2,$1,$3,$1,'PAYSTACK','fixture','fixture',1,'NGN',1,'NGN','{}','same-refund',now())`,[refund,refund,attempt]);
    };
    await addRefund(id);
    await client.query(`UPDATE "PaymentAttempt" SET "paystackMerchantId"='personal',"paystackEnvironment"='test' WHERE id=$1`,[id]);
    const secondAttempt = randomUUID();
    await client.query(`INSERT INTO "PaymentAttempt"(id,provider,"providerMode","paymentMethod",status,reference,amount,"updatedAt","paystackMerchantId","paystackEnvironment")
      VALUES ($1,'PAYSTACK','test','PAYSTACK','PENDING','second-ref',1,now(),'business','test')`,[secondAttempt]);
    await addRefund(secondAttempt);
    const scopes = await client.query(`SELECT origin FROM "ProviderRefundIdentity" WHERE "providerRefundId"='same-refund' ORDER BY origin`);
    assert.deepEqual(scopes.rows,[{origin:'test:business'},{origin:'test:personal'}]);
    await client.query('SAVEPOINT duplicate_refund');
    await assert.rejects(addRefund(secondAttempt), error => error.code === '23505');
    await client.query('ROLLBACK TO SAVEPOINT duplicate_refund');
    await client.query('SAVEPOINT reassign_refund');
    await assert.rejects(client.query(`UPDATE "ProviderRefundIdentity" SET origin='legacy'`), error => error.code==='23514');
    await client.query('ROLLBACK TO SAVEPOINT reassign_refund');
    const lateRefund = async (attempt, reference, refund) => client.query(
      `INSERT INTO "LateCaptureRecovery"(id,"paymentAttemptId","paymentReference",provider,"providerMode","captureAmount","captureCurrency",disposition,"discoverySource","providerRefundId")
      VALUES(gen_random_uuid(),$1,$2,'PAYSTACK','test',1,'NGN','fixture','fixture',$3)`, [attempt, reference, refund]);
    await client.query('SAVEPOINT overlapping_writer');
    await assert.rejects(lateRefund(id,'late-personal','same-refund'), error => error.code === '23505');
    await client.query('ROLLBACK TO SAVEPOINT overlapping_writer');
    await lateRefund(id,'late-personal','late-shared');
    await lateRefund(secondAttempt,'late-business','late-shared');
    await client.query(`UPDATE "LateCaptureRecovery" SET "providerRefundId"="providerRefundId"`);
    const lateOwners = await client.query(`SELECT origin FROM "ProviderRefundIdentity" WHERE "providerRefundId"='late-shared' AND "lateCaptureRecoveryId" IS NOT NULL ORDER BY origin`);
    assert.deepEqual(lateOwners.rows, [{origin:'test:business'},{origin:'test:personal'}]);
    const queries = inventory.slice(inventory.indexOf("SELECT 'attempt'"),inventory.lastIndexOf('COMMIT;'));
    const snapshot = async () => (await client.query(queries)).map(result => result.rows);
    assert.deepEqual(await snapshot(),await snapshot());
    console.log('PASS: migration, preserved legacy row, cross-merchant identifier reuse, duplicate rejection, immutable origin and repeatable inventory');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
}
main().catch(error => { console.error('Rehearsal failed:', error.code || error.name, error.message.replace(/postgres(?:ql)?:[^ ]+/gi,'[connection]')); process.exitCode = 1; });
