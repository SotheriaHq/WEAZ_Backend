const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { Client, Pool } = require('pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { PrismaClient, Prisma, Role } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { ReconciliationService } = require('../src/finance/reconciliation.service');
const { LedgerService } = require('../src/finance/ledger.service');

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Requires a local database connection');
  const database = 'aru_pay_final_test_' + randomUUID().replaceAll('-', '');
  assert(/^aru_pay_final_test_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source); adminUrl.pathname = '/postgres';
  const testUrl = new URL(source); testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  let created = false;
  let prisma;
  try {
    await admin.query('CREATE DATABASE "' + database + '"'); created = true;
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: testUrl.toString(), THREADLY_PRISMA_SKIP_SEED: 'true' },
      stdio: ['ignore', 'ignore', 'inherit'],
      shell: true,
    });
    console.log('PASS every migration including pay_final_hardening applies to an empty database');

    prisma = new PrismaClient({ adapter: new PrismaPg(new Pool({ connectionString: testUrl.toString(), max: 6 }), { disposeExternalPool: true }) });
    const service = new ReconciliationService(prisma);

    const adminA = randomUUID();
    const adminB = randomUUID();
    for (const [id, name] of [[adminA, 'recon_a'], [adminB, 'recon_b']]) {
      await prisma.$executeRaw`INSERT INTO "User" ("_id", username, email, "updatedAt") VALUES (${id}::uuid, ${name}, ${name + '@example.test'}, NOW())`;
    }

    const attempts = 450;
    const rows = Array.from({ length: attempts }, (_, index) => ({
      provider: 'PAYSTACK',
      providerMode: 'test',
      paymentMethod: 'PAYSTACK',
      status: 'PAID',
      reference: 'PFR-' + String(index).padStart(4, '0'),
      amount: new Prisma.Decimal('1000.00'),
      currency: 'NGN',
      subjectType: 'STANDARD_ORDER',
      orderIds: [],
    }));
    await prisma.paymentAttempt.createMany({ data: rows });

    const pageSizedFixtures = 205;
    const fixtureId = (kind, number) => kind + '-0000-4000-8000-' + String(number).padStart(12, '0');
    const captureId = (index) => fixtureId('30000000', index);
    const ledgerId = (index) => fixtureId('10000000', index);
    const brandId = (index) => fixtureId('20000000', index);
    const ownerId = (index) => fixtureId('40000000', index);
    const fixtureDate = new Date(0);
    const firstPayment = await prisma.paymentAttempt.findUniqueOrThrow({ where: { reference: rows[0].reference } });
    await prisma.paymentCaptureEvidence.createMany({
      data: Array.from({ length: pageSizedFixtures }, (_, index) => ({
        id: captureId(index),
        paymentAttemptId: firstPayment.id,
        provider: 'PAYSTACK',
        environment: 'test',
        providerTransactionId: 'PFR-EXCESS-' + index,
        reference: firstPayment.reference,
        currency: 'NGN',
        amountMinor: 1000n,
        disposition: 'EXCESS_REVIEW',
        discoverySource: 'SYNTHETIC',
        createdAt: fixtureDate,
      })),
    });

    const run = await service.createRun({ scope: 'PAYMENTS', actorId: adminA });
    assert.equal(run.status, 'COMPLETED');
    assert.equal(run.coverage.complete, true);
    assert.equal(run.coverage.consistency, 'ROLLING_PAGE_SNAPSHOTS');
    assert.equal(run.coverage.pointInTime, false);
    assert.equal(run.coverage.observationWindowsTrackedForAllPages, true);
    assert.equal(run.coverage.scanned.ADDITIONAL_CAPTURES, pageSizedFixtures);
    assert(run.coverage.observations.ADDITIONAL_CAPTURES.pages > 1);
    const lateExcess = await prisma.reconciliationItem.findFirst({
      where: { runId: run.id, referenceType: 'PaymentCaptureEvidence', referenceId: captureId(pageSizedFixtures - 1) },
    });
    assert.equal(lateExcess?.status, 'DISCREPANCY', 'second-page capture without posting is reported');
    const stored = await prisma.reconciliationRun.findUnique({ where: { id: run.id } });
    assert.equal(stored.summaryJson.coverage.scanned.PAYMENT_ATTEMPTS, attempts);
    assert(stored.summaryJson.coverage.pages >= 3, 'payment attempts span several pages');
    const itemCount = await prisma.reconciliationItem.count({ where: { runId: run.id, referenceType: 'PaymentAttempt' } });
    assert.equal(itemCount, attempts);
    assert.equal(stored.leaseToken, null);
    console.log('PASS a 450-attempt payment run pages to completion with one item per attempt and full coverage');

    await prisma.reconciliationRun.update({
      where: { id: run.id },
      data: {
        status: 'RUNNING',
        leaseToken: null,
        completedAt: null,
        progressJson: { version: 2, stageIndex: 0, cursor: null, pages: 0, scanned: {}, complete: false },
      },
    });
    const [first, second] = await Promise.all([service.processDueRuns(60_000), service.processDueRuns(60_000)]);
    assert.equal(first.claimed + second.claimed, 1, 'exactly one worker claims a resumable run');
    const replayed = await prisma.reconciliationItem.count({ where: { runId: run.id, referenceType: 'PaymentAttempt' } });
    assert.equal(replayed, attempts, 'replaying pages never duplicates items');
    assert.equal((await prisma.reconciliationRun.findUnique({ where: { id: run.id } })).status, 'COMPLETED');
    console.log('PASS concurrent workers claim a resumable run once and replay is idempotent');

    const legacy = await prisma.reconciliationRun.create({
      data: { scope: 'PAYMENTS', status: 'RUNNING', startedAt: new Date(Date.now() - 10 * 60_000) },
    });
    await service.processDueRuns(1);
    const legacyAfter = await prisma.reconciliationRun.findUnique({ where: { id: legacy.id } });
    assert.equal(legacyAfter.status, 'FAILED');
    assert.equal(legacyAfter.errorMessage, 'LEGACY_RUN_INCOMPLETE');
    await assert.rejects(service.resumeRun(legacy.id), /RECONCILIATION_RUN_PREDATES_RESUMABLE_COVERAGE/);
    console.log('PASS a pre-coverage run is closed as incomplete and cannot be resumed as complete');

    const cash = await prisma.ledgerAccount.create({ data: { code: 'CASH', name: 'Cash', type: 'ASSET', subType: 'CASH', currency: 'NGN' } });
    const revenue = await prisma.ledgerAccount.create({ data: { code: 'REV', name: 'Revenue', type: 'REVENUE', subType: 'REVENUE', currency: 'NGN' } });
    const journal = async (key, debit, credit) => {
      const tx = await prisma.ledgerTransaction.create({ data: {
        idempotencyKey: key, type: 'REVERSAL', description: key, totalAmount: new Prisma.Decimal(debit),
        currency: 'NGN', baseCurrency: 'NGN', baseCurrencyAmount: new Prisma.Decimal(debit),
      } });
      await prisma.ledgerEntry.createMany({ data: [
        { transactionId: tx.id, accountId: cash.id, direction: 'DEBIT', amount: new Prisma.Decimal(debit), balanceAfter: new Prisma.Decimal(debit) },
        { transactionId: tx.id, accountId: revenue.id, direction: 'CREDIT', amount: new Prisma.Decimal(credit), balanceAfter: new Prisma.Decimal(credit) },
      ] });
      return tx.id;
    };
    await journal('pf-balanced', '50.00', '50.00');
    await prisma.$executeRawUnsafe('ALTER TABLE "LedgerEntry" DISABLE TRIGGER USER');
    await prisma.$executeRawUnsafe('ALTER TABLE "LedgerTransaction" DISABLE TRIGGER USER');
    const broken = await journal('pf-unbalanced', '50.00', '49.99');
    await prisma.$executeRawUnsafe('ALTER TABLE "LedgerEntry" ENABLE TRIGGER USER');
    await prisma.$executeRawUnsafe('ALTER TABLE "LedgerTransaction" ENABLE TRIGGER USER');
    const ledgerAccount = (index, createdAt = fixtureDate) => ({
      id: ledgerId(index), code: 'PFR-ASSET-' + index, name: 'PFR Asset ' + index, type: 'ASSET',
      subType: 'CASH', currency: 'NGN', currentBalance: index === pageSizedFixtures - 1 ? '1.00' : '0.00', createdAt,
    });
    const brand = (index, createdAt = fixtureDate) => ({
      id: brandId(index), ownerId: ownerId(index), name: 'PFR Brand ' + index, createdAt,
    });
    const fixtureOwner = (index) => ({ id: ownerId(index), username: 'pfr_brand_' + index, email: 'pfr_brand_' + index + '@example.test' });
    const wallet = (index, createdAt = fixtureDate) => ({
      code: 'BRAND_WALLET:' + brandId(index), name: 'PFR Wallet ' + index, type: 'LIABILITY', subType: 'BRAND_WALLET',
      currency: 'NGN', createdAt,
    });
    const indices = Array.from({ length: pageSizedFixtures }, (_, index) => index);
    await prisma.ledgerAccount.createMany({ data: indices.map((index) => ledgerAccount(index)) });
    await prisma.user.createMany({ data: indices.map(fixtureOwner) });
    await prisma.brand.createMany({ data: indices.map((index) => brand(index)) });
    await prisma.ledgerAccount.createMany({ data: indices.map((index) => wallet(index)) });

    // Interrupt after the real first page commits, then resume from its stored cursor.
    const commitPage = service.commitPage.bind(service);
    service.commitPage = async (...args) => {
      await commitPage(...args);
      throw new Error('PFR_SYNTHETIC_PAGE_INTERRUPTION');
    };
    try {
      await assert.rejects(
        service.createRun({ scope: 'LEDGER_INTEGRITY', actorId: adminA }),
        /PFR_SYNTHETIC_PAGE_INTERRUPTION/,
      );
    } finally {
      service.commitPage = commitPage;
    }
    const interrupted = await prisma.reconciliationRun.findFirstOrThrow({
      where: { scope: 'LEDGER_INTEGRITY', status: 'FAILED' }, orderBy: { startedAt: 'desc' },
    });
    const partial = await service.getRun(interrupted.id);
    assert.equal(partial.coverage.complete, false);
    assert.equal(partial.coverage.scanned.LEDGER_ACCOUNTS, 200);
    const eligibleAccounts = { createdAt: { lte: interrupted.cutoffAt } };
    const firstAccountPage = await prisma.ledgerAccount.findMany({
      where: eligibleAccounts, orderBy: { id: 'asc' }, take: 200, select: { id: true },
    });
    assert.equal(interrupted.progressJson.cursor.i, firstAccountPage.at(-1).id);
    const expectedAccountCount = await prisma.ledgerAccount.count({ where: eligibleAccounts });
    const cutoffAfter = new Date(interrupted.cutoffAt.getTime() + 1);
    await prisma.ledgerAccount.create({ data: ledgerAccount(pageSizedFixtures, cutoffAfter) });
    await prisma.user.create({ data: fixtureOwner(pageSizedFixtures) });
    await prisma.brand.create({ data: brand(pageSizedFixtures, cutoffAfter) });
    await prisma.ledgerAccount.create({ data: wallet(pageSizedFixtures, cutoffAfter) });

    // The edited wallet was eligible at creation cutoff; its live balance is observed after resume.
    await prisma.ledgerAccount.update({
      where: { code_currency: { code: 'BRAND_WALLET:' + brandId(pageSizedFixtures - 1), currency: 'NGN' } },
      data: { currentBalance: '1.00' },
    });
    const ledgerRun = await service.resumeRun(interrupted.id);
    assert.equal(ledgerRun.coverage.pointInTime, false);
    assert.equal(ledgerRun.coverage.observationWindowsTrackedForAllPages, true);
    assert(ledgerRun.coverage.observations.LEDGER_ACCOUNTS.pages > 1);
    assert(ledgerRun.coverage.observations.BRAND_POSITIONS.pages > 1);
    assert.equal(ledgerRun.coverage.scanned.BRAND_POSITIONS, pageSizedFixtures);
    assert.equal(ledgerRun.coverage.scanned.LEDGER_ACCOUNTS, expectedAccountCount);
    for (const [referenceType, referenceId] of [
      ['LedgerAccount', ledgerId(pageSizedFixtures - 1)],
      ['BrandPosition', brandId(pageSizedFixtures - 1)],
    ]) {
      const found = await prisma.reconciliationItem.findMany({ where: { runId: ledgerRun.id, referenceType, referenceId } });
      assert.equal(found.length, 1, 'second-page item committed exactly once');
      assert.equal(found[0].status, 'DISCREPANCY');
    }
    assert.equal(await prisma.reconciliationItem.count({
      where: { runId: ledgerRun.id, referenceId: { in: [ledgerId(pageSizedFixtures), brandId(pageSizedFixtures)] } },
    }), 0, 'rows created after the cutoff are not admitted after resume');
    assert.equal(ledgerRun.status, 'COMPLETED');
    const flagged = await prisma.reconciliationItem.findMany({ where: { runId: ledgerRun.id, referenceId: broken } });
    assert(flagged.some((item) => item.status === 'DISCREPANCY'), 'unbalanced journal is a discrepancy');
    // FIN02: synthetic payout rows only in this disposable DB. Never contact a provider.
    const operators = await Promise.all(['payout_a','payout_b'].map(name=>prisma.user.create({
      data:{id:randomUUID(),username:'pfr_'+name,email:name+'@example.test',role:Role.Admin},
      select:{id:true,role:true},
    })));
    const payoutFixtureOwner=await prisma.user.create({data:{id:randomUUID(),username:'pfr_payout_owner',email:'payout_owner@example.test'},select:{id:true}});
    const payoutFixtureBrand=await prisma.brand.create({data:{id:randomUUID(),ownerId:payoutFixtureOwner.id,name:'Synthetic payout reconciliation'},select:{id:true}});
    const payoutCases = {};
    for (const [key,status] of [['matched','PAID'],['missing','PAID'],['processing','PROCESSING'],['failed','FAILED']]) {
      const id = randomUUID();
      payoutCases[key] = await prisma.payout.create({data:{
        id,brandId:payoutFixtureBrand.id,amount:'20000.00',currency:'NGN',status,
        provider:'PAYSTACK',paystackEnvironment:'test',paystackMerchantId:'synthetic-reconciliation',
        providerTransferReference:'synthetic-reconciliation-'+id,
        ...(status==='PAID'?{paidAt:new Date(),providerTransferStatus:'SUCCESS'}:{}),
      }});
    }
    const ledger = new LedgerService(prisma);
    await prisma.$transaction(tx=>ledger.postPayoutDisbursed(tx,payoutCases.matched));
    const payoutRun = await service.createRun({scope:'PAYOUTS',actorId:operators[0].id});
    assert.equal(payoutRun.status,'COMPLETED');
    assert.equal(payoutRun.coverage.complete,true);
    assert.equal(payoutRun.coverage.scanned.PAYOUTS,4);
    const readPayoutItems=()=>prisma.reconciliationItem.findMany({where:{runId:payoutRun.id,referenceType:'Payout'},orderBy:{referenceId:'asc'}});
    const payoutItems=await readPayoutItems();
    assert.equal(payoutItems.length,2);
    const matched=payoutItems.find(item=>item.referenceId===payoutCases.matched.id);
    const missing=payoutItems.find(item=>item.referenceId===payoutCases.missing.id);
    assert(matched&&missing);
    assert.equal(matched.status,'MATCHED');
    assert.equal(matched.expectedAmount.toFixed(2),'20000.00');
    assert.equal(matched.actualAmount.toFixed(2),'20000.00');
    assert.equal(matched.currency,'NGN');
    const payoutJournal=await prisma.ledgerTransaction.findFirstOrThrow({where:{referenceType:'Payout',referenceId:payoutCases.matched.id,type:'PAYOUT_DISBURSED'}});
    assert.deepEqual(matched.detailsJson.ledgerTransactionIds,[payoutJournal.id]);
    assert.equal(missing.status,'UNMATCHED_INTERNAL');
    assert.equal(missing.expectedAmount.toFixed(2),'20000.00');
    assert.equal(missing.actualAmount.toFixed(2),'0.00');
    assert.deepEqual(missing.detailsJson.ledgerTransactionIds,[]);
    // Replay the same persisted run through the existing worker lease path.
    await prisma.reconciliationRun.update({where:{id:payoutRun.id},data:{
      status:'RUNNING',leaseToken:null,completedAt:null,
      progressJson:{version:2,stageIndex:0,cursor:null,pages:0,scanned:{},complete:false},
    }});
    const payoutReplay=await Promise.all([service.processDueRuns(60_000),service.processDueRuns(60_000)]);
    assert.equal(payoutReplay[0].claimed+payoutReplay[1].claimed,1);
    assert.equal((await prisma.reconciliationRun.findUniqueOrThrow({where:{id:payoutRun.id}})).status,'COMPLETED');
    assert.deepEqual((await readPayoutItems()).map(item=>[item.id,item.referenceId,item.status]),payoutItems.map(item=>[item.id,item.referenceId,item.status]));
    // Actual synthetic Admin roles; no SuperAdmin bypass. Only the owner resolves.
    const payoutClaims=await Promise.allSettled(operators.map(actor=>service.claimItem(missing.id,actor.id,actor.role)));
    assert.equal(payoutClaims.filter(result=>result.status==='fulfilled').length,1);
    assert.match(String(payoutClaims.find(result=>result.status==='rejected').reason.message),/already assigned/);
    const claimed=await prisma.reconciliationItem.findUniqueOrThrow({where:{id:missing.id}});
    const payoutOwner=operators.find(actor=>actor.id===claimed.assignedAdminId);
    const payoutOther=operators.find(actor=>actor.id!==claimed.assignedAdminId);
    assert(payoutOwner&&payoutOther);
    await assert.rejects(service.resolveItem(missing.id,payoutOther.id,payoutOther.role,'not my exception'));
    const resolution='Synthetic payout ledger exception verified; no transfer or repair requested';
    const payoutSnapshot=await prisma.payout.findMany({where:{id:{in:Object.values(payoutCases).map(row=>row.id)}},orderBy:{id:'asc'}});
    await service.resolveItem(missing.id,payoutOwner.id,payoutOwner.role,resolution);
    const resolvedPayoutItem=await prisma.reconciliationItem.findUniqueOrThrow({where:{id:missing.id}});
    assert.equal(resolvedPayoutItem.resolvedById,payoutOwner.id);
    assert.equal(resolvedPayoutItem.resolutionNote,resolution);
    assert(resolvedPayoutItem.resolvedAt);
    await assert.rejects(service.resolveItem(missing.id,payoutOwner.id,payoutOwner.role,resolution));
    const payoutAudits=await prisma.adminAuditLog.findMany({where:{targetId:missing.id,action:{in:['ADMIN_FINANCE_RECONCILIATION_CLAIM','ADMIN_FINANCE_RECONCILIATION_RESOLVE']}}});
    assert.equal(payoutAudits.length,2);
    assert(payoutAudits.every(row=>row.actorUserId===payoutOwner.id));
    assert.deepEqual(await prisma.payout.findMany({where:{id:{in:Object.values(payoutCases).map(row=>row.id)}},orderBy:{id:'asc'}}),payoutSnapshot);
    assert.deepEqual(payoutAudits.map(row=>row.action).sort(),['ADMIN_FINANCE_RECONCILIATION_CLAIM','ADMIN_FINANCE_RECONCILIATION_RESOLVE']);
    assert.equal(await prisma.ledgerTransaction.count({where:{referenceType:'Payout',referenceId:{in:Object.values(payoutCases).map(row=>row.id)}}}),1);
    console.log('PASS FIN02 persisted payout reconciliation: exact matched journal, missing internal journal exception, no pending/failed phantom movement, replay idempotence and two scoped operator audits without transfer or repair');
    console.log('PASS resumed rolling ledger and brand scans preserve cutoff eligibility and report second-page drift; unbalanced journal flagged and payout scan completes');

    const target = await prisma.reconciliationItem.findFirst({ where: { runId: run.id, status: { not: 'MATCHED' } } });
    assert(target, 'an open item exists');
    const results = await Promise.allSettled([
      service.claimItem(target.id, adminA, Role.Admin),
      service.claimItem(target.id, adminB, Role.Admin),
    ]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.match(String(results.find((result) => result.status === 'rejected').reason.message), /already assigned/);
    const claimAudits = await prisma.adminAuditLog.count({ where: { targetId: target.id, action: 'ADMIN_FINANCE_RECONCILIATION_CLAIM' } });
    assert.equal(claimAudits, 1);
    const owner = (await prisma.reconciliationItem.findUnique({ where: { id: target.id } })).assignedAdminId;
    const other = owner === adminA ? adminB : adminA;
    const resolutions = await Promise.allSettled([
      service.resolveItem(target.id, owner, Role.Admin, 'checked against statement'),
      service.resolveItem(target.id, owner, Role.Admin, 'checked against statement'),
      service.resolveItem(target.id, other, Role.Admin, 'not mine'),
    ]);
    assert.equal(resolutions.filter((result) => result.status === 'fulfilled').length, 1);
    const resolveAudits = await prisma.adminAuditLog.count({ where: { targetId: target.id, action: 'ADMIN_FINANCE_RECONCILIATION_RESOLVE' } });
    assert.equal(resolveAudits, 1);
    console.log('PASS simultaneous claims and resolutions commit once with exactly one matching audit row');

    const firstPage = await service.listItems({ runId: run.id, take: 100, paged: true });
    assert.equal(firstPage.items.length, 100);
    const seen = new Set(firstPage.items.map((item) => item.id));
    let cursor = firstPage.nextCursor;
    while (cursor) {
      const page = await service.listItems({ runId: run.id, take: 100, cursor });
      for (const item of page.items) { assert(!seen.has(item.id), 'keyset pages never repeat'); seen.add(item.id); }
      cursor = page.nextCursor;
    }
    assert.equal(seen.size, attempts + pageSizedFixtures);
    await assert.rejects(service.listItems({ runId: run.id, cursor: 'not-a-cursor' }));
    console.log('PASS keyset item pages cover every item exactly once and reject malformed cursors');
  } finally {
    if (prisma) await prisma.$disconnect();
    if (created) await admin.query('DROP DATABASE IF EXISTS "' + database + '" WITH (FORCE)');
    await admin.end();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
