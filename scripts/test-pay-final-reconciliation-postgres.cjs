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
      env: { ...process.env, DATABASE_URL: testUrl.toString() },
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

    const run = await service.createRun({ scope: 'PAYMENTS', actorId: adminA });
    assert.equal(run.status, 'COMPLETED');
    assert.equal(run.coverage.complete, true);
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
    const ledgerRun = await service.createRun({ scope: 'LEDGER_INTEGRITY', actorId: adminA });
    assert.equal(ledgerRun.status, 'COMPLETED');
    const flagged = await prisma.reconciliationItem.findMany({ where: { runId: ledgerRun.id, referenceId: broken } });
    assert(flagged.some((item) => item.status === 'DISCREPANCY'), 'unbalanced journal is a discrepancy');
    const payoutRun = await service.createRun({ scope: 'PAYOUTS', actorId: adminA });
    assert.equal(payoutRun.status, 'COMPLETED');
    console.log('PASS ledger-integrity flags a one-kobo unbalanced journal; payout and ledger runs complete');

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
    assert.equal(seen.size, attempts);
    await assert.rejects(service.listItems({ runId: run.id, cursor: 'not-a-cursor' }));
    console.log('PASS keyset item pages cover every item exactly once and reject malformed cursors');
  } finally {
    if (prisma) await prisma.$disconnect();
    if (created) await admin.query('DROP DATABASE IF EXISTS "' + database + '" WITH (FORCE)');
    await admin.end();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
