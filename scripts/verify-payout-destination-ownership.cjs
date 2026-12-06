#!/usr/bin/env node
/**
 * PAY-P03 destination ownership on real PostgreSQL: revision races, the payout
 * admission fence, the transfer share lock, stale and duplicate reviewer
 * decisions, read-time expiry, database CHECKs, bounded review-queue queries
 * and the read-only historical inventory. Disposable database, dropped after.
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const {
  openDestinationRevision,
  evaluateDestinationOwnership,
  assertDestinationEligible,
  assignDestinationReviewer,
  decideDestinationOwnership,
  listDestinationReviews,
  readDestinationState,
} = require('../src/payout/destination-ownership/destination-ownership.store');
const { inventory } = require('./inventory-payout-destinations.cjs');

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const code = (error) => error?.response?.code ?? error?.getResponse?.()?.code;

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  const database = `wiez_destination_race_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const savedEnv = { ...process.env };
  for (const key of ['PAYSTACK_SECRET', 'PAYSTACK_SECRET_API', 'PAYSTACK_TEST_SECRET_API', 'PAYSTACK_HISTORICAL_MERCHANT_ID', 'PAYSTACK_HISTORICAL_SECRET_KEY', 'PAYOUT_DESTINATION_OWNERSHIP_ENFORCED', 'BRAND_IDENTITY_EXECUTION_ENABLED'])
    delete process.env[key];
  Object.assign(process.env, { PAYSTACK_DEPLOYMENT: 'test', PAYSTACK_MERCHANT_ID: 'fixture', PAYSTACK_SECRET_KEY: `sk_test_${'a'.repeat(40)}` });
  let created = false, prisma;
  const evidence = { checkedAt: new Date().toISOString(), passed: false, cleanupPassed: false, cases: [] };
  const waitForBlocked = async () => {
    for (let i = 0; i < 500; i++) {
      const result = await admin.query(`SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [database]);
      if (result.rowCount) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw Error('Expected the competing transaction to wait for the lock');
  };
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    const exit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, DATABASE_URL: testUrl.toString(), THREADLY_PRISMA_SKIP_SEED: 'true' },
        windowsHide: true,
        stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(exit, 0, 'Disposable migrations must succeed');
    const queries = [];
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testUrl.toString(), max: 10 }),
      log: [{ emit: 'event', level: 'query' }],
    });
    prisma.$on('query', (event) => queries.push(event.query));

    const makeUser = async () => {
      const id = randomUUID();
      await prisma.user.create({ data: { id, username: `dest-${id}`, email: `${id}@example.invalid`, status: 'ACTIVE' } });
      return id;
    };
    const claim = async (brandId) => {
      const fingerprint = `fp-${randomUUID()}`;
      await prisma.storePayoutBankClaim.create({ data: { fingerprint, keyId: 'fixture-key', brandId } });
      return fingerprint;
    };
    const makeBrand = async ({ account = true } = {}) => {
      const ownerId = await makeUser();
      const brandId = randomUUID();
      await prisma.brand.create({ data: { id: brandId, ownerId, name: `Destination ${brandId.slice(0, 8)}`, verificationStatus: 'APPROVED' } });
      let fingerprint = null;
      if (account) {
        fingerprint = await claim(brandId);
        await prisma.storePaymentAccount.create({
          data: { brandId, status: 'ACTIVE', paystackMerchantId: 'fixture', paystackEnvironment: 'test', bankCode: '058', accountName: 'OKAFOR ADA', bankClaimFingerprint: fingerprint },
        });
      }
      return { ownerId, brandId, fingerprint };
    };
    /** The sync finalize's revision step, in its lock order: brand, then account. */
    const finalize = (brandId, fingerprint, hold) =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brandId}::uuid FOR UPDATE`;
        const account = await tx.storePaymentAccount.findUnique({ where: { brandId } });
        const revision = await openDestinationRevision(tx, {
          brandId,
          bankFingerprint: fingerprint,
          current: account ? { destinationRevision: account.destinationRevision, bankClaimFingerprint: account.bankClaimFingerprint } : null,
          now: new Date(),
        });
        if (hold) { hold.ready.resolve(); await hold.release.promise; }
        await tx.storePaymentAccount.update({ where: { brandId }, data: { destinationRevision: revision, bankClaimFingerprint: fingerprint } });
        return revision;
      }, { timeout: 20000 });
    const rowsFor = (brandId) => prisma.payoutDestinationOwnership.findMany({ where: { brandId }, orderBy: { destinationRevision: 'asc' } });
    const reviewer = await makeUser();
    const secondReviewer = await makeUser();
    const decide = (brandId, destinationRevision, overrides = {}) =>
      prisma.$transaction((tx) => decideDestinationOwnership(tx, {
        reviewerId: reviewer, brandId, destinationRevision, decision: 'APPROVE', subjectKind: 'PERSON',
        reason: 'Reviewed bank statement against the owner identity.', ...overrides,
      }), { timeout: 20000 });

    // 1. Concurrent changes to two different accounts serialize on the brand lock.
    {
      const brand = await makeBrand();
      assert.equal(await finalize(brand.brandId, brand.fingerprint), 1);
      const [b, c] = [await claim(brand.brandId), await claim(brand.brandId)];
      const revisions = await Promise.all([finalize(brand.brandId, b), finalize(brand.brandId, c)]);
      assert.deepEqual([...revisions].sort(), [2, 3]);
      const rows = await rowsFor(brand.brandId);
      assert.deepEqual(rows.map((row) => [row.destinationRevision, row.status]), [[1, 'SUPERSEDED'], [2, 'SUPERSEDED'], [3, 'PENDING']]);
      assert(rows.slice(0, 2).every((row) => row.reasonCode === 'DESTINATION_CHANGED' && row.supersededAt));
      assert.equal((await prisma.storePaymentAccount.findUniqueOrThrow({ where: { brandId: brand.brandId } })).destinationRevision, 3);
      evidence.cases.push('two concurrent account changes serialize on the brand lock: revisions 2 and 3 open once each, older proofs are superseded with history kept, and exactly one current row remains');
    }

    // 2. Re-saving the same account (five concurrent retries) never opens a revision.
    {
      const brand = await makeBrand();
      const revisions = await Promise.all(Array.from({ length: 5 }, () => finalize(brand.brandId, brand.fingerprint)));
      assert.deepEqual(revisions, [1, 1, 1, 1, 1]);
      assert.equal((await rowsFor(brand.brandId)).length, 1);
      evidence.cases.push('five concurrent re-saves of an unchanged account keep revision 1 with a single PENDING row (full unique index plus skipDuplicates)');
    }

    // 3. Payout admission authorised for revision 1 waits for, then refuses, a concurrent account change.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      const changed = await claim(brand.brandId);
      const hold = { ready: deferred(), release: deferred() };
      const change = finalize(brand.brandId, changed, hold);
      await hold.ready.promise;
      const admission = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id"=${brand.brandId}::uuid FOR UPDATE`;
        return assertDestinationEligible(tx, brand.brandId, 1);
      }, { timeout: 20000 });
      const admissionOutcome = admission.then(() => null, (error) => error);
      await waitForBlocked();
      hold.release.resolve();
      assert.equal(await change, 2);
      assert.equal(code(await admissionOutcome), 'PAYOUT_DESTINATION_CHANGED');
      // Enforcement off (the SIT default): the current revision is still admitted.
      assert.deepEqual(
        await prisma.$transaction((tx) => assertDestinationEligible(tx, brand.brandId, 2)),
        { revision: 2, ownershipId: (await rowsFor(brand.brandId))[1].id },
      );
      evidence.cases.push('a payout authorised for revision 1 waits on the brand lock while the account changes, then is refused PAYOUT_DESTINATION_CHANGED; with enforcement off the current revision is admitted unchanged');
    }

    // 4. Enforcement on: only an unexpired verification on the current revision is eligible.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      process.env.PAYOUT_DESTINATION_OWNERSHIP_ENFORCED = 'true';
      try {
        const blocked = await prisma.$transaction((tx) => assertDestinationEligible(tx, brand.brandId, 1)).catch((error) => error);
        assert.equal(code(blocked), 'PAYOUT_DESTINATION_NOT_VERIFIED');
        const decided = await decide(brand.brandId, 1);
        assert.equal(decided.status, 'VERIFIED');
        const admitted = await prisma.$transaction((tx) => assertDestinationEligible(tx, brand.brandId, 1));
        assert.deepEqual(admitted, { revision: 1, ownershipId: decided.id });
        await prisma.payoutDestinationOwnership.update({ where: { id: decided.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        const state = await readDestinationState(prisma, brand.brandId, 1, new Date());
        assert.deepEqual(state.eligibility, { status: 'BLOCKED', reasonCode: 'DESTINATION_OWNERSHIP_EXPIRED' });
        const expired = await prisma.$transaction((tx) => assertDestinationEligible(tx, brand.brandId, 1)).catch((error) => error);
        assert.equal(code(expired), 'PAYOUT_DESTINATION_NOT_VERIFIED');
        const missing = await makeBrand({ account: false });
        const noAccount = await prisma.$transaction((tx) => assertDestinationEligible(tx, missing.brandId, null)).catch((error) => error);
        assert.equal(code(noAccount), 'PAYOUT_ACCOUNT_MISSING');
      } finally {
        delete process.env.PAYOUT_DESTINATION_OWNERSHIP_ENFORCED;
      }
      evidence.cases.push('with enforcement on, PENDING is refused, a reviewer approval admits only its revision, and a verification past expiresAt reads EXPIRED and is refused with no background job');
    }

    // 5. A decision racing an account change: either order leaves no verified stale destination.
    {
      const first = await makeBrand();
      await finalize(first.brandId, first.fingerprint);
      await finalize(first.brandId, await claim(first.brandId));
      assert.equal(code(await decide(first.brandId, 1).catch((error) => error)), 'STALE_DESTINATION_DECISION');

      const second = await makeBrand();
      await finalize(second.brandId, second.fingerprint);
      const hold = { ready: deferred(), release: deferred() };
      const change = finalize(second.brandId, await claim(second.brandId), hold);
      await hold.ready.promise;
      const late = decide(second.brandId, 1).then(() => null, (error) => error);
      await waitForBlocked();
      hold.release.resolve();
      await change;
      assert.equal(code(await late), 'STALE_DESTINATION_DECISION');

      const third = await makeBrand();
      await finalize(third.brandId, third.fingerprint);
      await decide(third.brandId, 1);
      await finalize(third.brandId, await claim(third.brandId));
      const rows = await rowsFor(third.brandId);
      assert.deepEqual(rows.map((row) => [row.destinationRevision, row.status]), [[1, 'SUPERSEDED'], [2, 'PENDING']]);
      assert.equal(rows[0].decidedById, reviewer);
      evidence.cases.push('a decision for a replaced revision is refused STALE_DESTINATION_DECISION whether the change committed first or while the decision waited; an approval made before a change is superseded, never carried to the new account');
    }

    // 6. Two reviewers deciding the same revision at once: exactly one decision lands.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      const outcomes = await Promise.allSettled([
        decide(brand.brandId, 1),
        decide(brand.brandId, 1, { reviewerId: secondReviewer, decision: 'REJECT', reason: 'Holder name does not match the owner.' }),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      assert.equal(code(outcomes.find((outcome) => outcome.status === 'rejected').reason), 'DESTINATION_ALREADY_DECIDED');
      assert.equal(await prisma.adminAuditLog.count({ where: { action: 'ADMIN_PAYOUT_DESTINATION_DECISION', targetId: (await rowsFor(brand.brandId))[0].id } }), 1);
      evidence.cases.push('two concurrent reviewer decisions on one revision produce exactly one decision and one audit row; the other is refused DESTINATION_ALREADY_DECIDED');
    }

    // Reviewer approval lasts exactly 24 hours and can be renewed after expiry.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      const now = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const approved = await decide(brand.brandId, 1, { now });
      assert.equal(approved.expiresAt.getTime(), now.getTime() + 86400000);
      const before = await readDestinationState(prisma, brand.brandId, 1, new Date(now.getTime() + 86399999));
      const after = await readDestinationState(prisma, brand.brandId, 1, new Date(now.getTime() + 86400000));
      assert.equal(before.effectiveStatus, 'VERIFIED');
      assert.equal(after.effectiveStatus, 'EXPIRED');
      const queue = await listDestinationReviews(prisma, { take: 50 });
      assert(queue.items.some((item) => item.id === approved.id && item.status === 'EXPIRED'));
      await assert.rejects(decide(brand.brandId, 1, { now: new Date(now.getTime() + 86399999) }), /already decided/);
      const renewed = await decide(brand.brandId, 1, { now: new Date(now.getTime() + 86400000) });
      assert.equal(renewed.expiresAt.getTime(), now.getTime() + 2 * 86400000);
      assert.equal(await prisma.adminAuditLog.count({ where: { action: 'ADMIN_PAYOUT_DESTINATION_DECISION', targetId: approved.id } }), 2);
      evidence.cases.push('reviewer approval expires at 24 hours and an expired decision can be reviewed again with both decisions audited');
    }

    // 7. Separation of duties and assignment.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      await assert.rejects(decide(brand.brandId, 1, { reviewerId: brand.ownerId }), /belong to/);
      const member = await makeUser();
      await prisma.brandMember.create({ data: { brandId: brand.brandId, userId: member, role: 'VIEWER' } });
      await assert.rejects(decide(brand.brandId, 1, { reviewerId: member }), /belong to/);
      const assignee = await makeUser();
      await prisma.$transaction((tx) => assignDestinationReviewer(tx, { actorId: reviewer, brandId: brand.brandId, destinationRevision: 1, reviewerId: assignee }));
      await assert.rejects(decide(brand.brandId, 1), /assigned to another reviewer/);
      assert.equal((await decide(brand.brandId, 1, { reviewerId: assignee, decision: 'REJECT' })).status, 'FAILED');
      await assert.rejects(decide(brand.brandId, 1, { subjectKind: 'LEGAL_ENTITY', reviewedLegalName: null }), /legal name/);
      evidence.cases.push('owners and brand members can never decide their own payout account, an assigned review accepts only its assignee, and a company approval needs a reviewed legal name');
    }

    // 8. A late automatic evaluation never overwrites a newer revision.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      let transactions = 0;
      const racing = {
        $queryRaw: (...args) => prisma.$queryRaw(...args),
        $transaction: async (fn) => {
          transactions += 1;
          if (transactions === 2) await finalize(brand.brandId, await claim(brand.brandId));
          return prisma.$transaction(fn);
        },
      };
      await evaluateDestinationOwnership(racing, { brandId: brand.brandId, actorId: brand.ownerId, synthetic: false });
      const rows = await rowsFor(brand.brandId);
      assert.deepEqual(rows.map((row) => [row.destinationRevision, row.status, row.reasonCode]), [
        [1, 'SUPERSEDED', 'DESTINATION_CHANGED'],
        [2, 'PENDING', 'EVALUATION_PENDING'],
      ]);
      const settled = await makeBrand();
      await finalize(settled.brandId, settled.fingerprint);
      await evaluateDestinationOwnership(prisma, { brandId: settled.brandId, actorId: settled.ownerId, synthetic: false });
      const [evaluated] = await rowsFor(settled.brandId);
      assert.deepEqual([evaluated.status, evaluated.reasonCode], ['UNVERIFIED', 'IDENTITY_EVIDENCE_UNAVAILABLE']);
      evidence.cases.push('an evaluation whose destination changed before its write leaves the new revision untouched; with identity execution off (SIT) evaluation records UNVERIFIED IDENTITY_EVIDENCE_UNAVAILABLE, never VERIFIED');
    }

    // 9. The transfer's share lock holds back an account change until the transfer commits.
    {
      const brand = await makeBrand();
      await finalize(brand.brandId, brand.fingerprint);
      const transferHeld = deferred(), transferRelease = deferred();
      const transfer = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "StorePaymentAccount" WHERE "brandId"=${brand.brandId}::uuid FOR SHARE`;
        const account = await tx.storePaymentAccount.findUniqueOrThrow({ where: { brandId: brand.brandId } });
        transferHeld.resolve();
        await transferRelease.promise;
        return account.destinationRevision;
      }, { timeout: 20000 });
      await transferHeld.promise;
      const change = finalize(brand.brandId, await claim(brand.brandId));
      await waitForBlocked();
      transferRelease.resolve();
      assert.equal(await transfer, 1);
      assert.equal(await change, 2);
      evidence.cases.push('an account change waits on the transfer admission FOR SHARE lock, so a transfer never sends to an account replaced mid-admission');
    }

    // 10. Database CHECKs refuse impossible rows.
    {
      const brand = await makeBrand();
      const base = { brandId: brand.brandId, bankFingerprint: 'fp-check', paystackMerchantId: 'fixture', policyVersion: 'check' };
      await assert.rejects(prisma.payoutDestinationOwnership.create({ data: { ...base, destinationRevision: 1, paystackEnvironment: 'live', status: 'PENDING', reasonCode: 'X' } }));
      await assert.rejects(prisma.payoutDestinationOwnership.create({ data: { ...base, destinationRevision: 0, paystackEnvironment: 'test', status: 'PENDING', reasonCode: 'X' } }));
      await assert.rejects(prisma.payoutDestinationOwnership.create({ data: { ...base, destinationRevision: 2, paystackEnvironment: 'test', status: 'VERIFIED', reasonCode: 'X' } }));
      evidence.cases.push('database CHECKs refuse a live environment, a non-positive revision and a VERIFIED row without provenance and subject');
    }

    // 11. The review queue costs the same queries for 5 rows as for 25.
    {
      for (let i = 0; i < 30; i++) {
        const brand = await makeBrand();
        await finalize(brand.brandId, brand.fingerprint);
        await prisma.payoutDestinationOwnership.updateMany({ where: { brandId: brand.brandId }, data: { status: 'REVIEW_REQUIRED', reasonCode: 'BANK_LINKAGE_UNAVAILABLE' } });
      }
      const measure = async (take) => {
        queries.length = 0;
        const page = await listDestinationReviews(prisma, { take });
        return { count: page.items.length, queries: queries.filter((query) => /^\s*SELECT/i.test(query)).length, page };
      };
      const small = await measure(5), large = await measure(25);
      assert.equal(small.count, 5); assert.equal(large.count, 25);
      assert(large.queries <= 2, `review page used ${large.queries} queries`);
      assert.equal(small.queries, large.queries);
      assert(large.page.items.every((item) => item.brandName && !('bankFingerprint' in item)));
      const next = await listDestinationReviews(prisma, { take: 25, cursor: large.page.nextCursor });
      assert(next.items.length >= 5 && next.items.every((item) => !large.page.items.some((seen) => seen.id === item.id)));
      evidence.reviewQueueQueries = { take5: small.queries, take25: large.queries };
      evidence.cases.push(`review queue uses ${large.queries} queries for 5 and 25 rows alike, pages by cursor without repeats and returns no bank fingerprint`);
    }

    // 12. The historical inventory reads in aggregate and cannot write.
    {
      const client = new Client({ connectionString: testUrl.toString() });
      await client.connect();
      try {
        const report = await inventory(client);
        assert.equal(report.readOnly, true);
        assert.equal(report.migrationApplied, true);
        const accounts = await prisma.storePaymentAccount.count();
        assert.equal(report.accounts.reduce((sum, row) => sum + row.count, 0), accounts);
        assert(report.currentOwnership.length > 0);
        assert(!JSON.stringify(report).includes('OKAFOR'));
        await client.query('BEGIN TRANSACTION READ ONLY');
        await assert.rejects(client.query(`UPDATE "StorePaymentAccount" SET status = status`), /read-only/);
        await client.query('ROLLBACK');
        evidence.inventory = report.enforcementWouldBlock;
      } finally {
        await client.end();
      }
      evidence.cases.push('historical inventory reports aggregate counts only (no holder names), matches the account total and runs in a READ ONLY transaction');
    }

    evidence.passed = true;
  } finally {
    process.env = savedEnv;
    if (prisma) await prisma.$disconnect();
    if (created) {
      assert(/^wiez_destination_race_[a-f0-9]{32}$/.test(database));
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()', [database]);
      await admin.query(`DROP DATABASE "${database}"`);
      evidence.cleanupPassed = true;
    }
    await admin.end();
    console.log(JSON.stringify(evidence, null, 2));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
