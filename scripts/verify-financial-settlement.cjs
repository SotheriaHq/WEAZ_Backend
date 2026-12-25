const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient, Prisma } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('dotenv').config({ quiet: true });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { LedgerService } = require('../src/finance/ledger.service');
const { SettlementSnapshotService } = require('../src/finance/settlement-snapshot.service');
const { SettlementCalculatorService } = require('../src/finance/settlement-calculator.service');
const { SettlementPolicyService } = require('../src/finance/settlement-policy.service');
const { CommissionService } = require('../src/finance/commission.service');
const { StandardOrderEscrowService } = require('../src/finance/standard-order-escrow.service');
const { AdminDisputesService } = require('../src/admin/disputes/admin-disputes.service');
const { AdminFinanceService } = require('../src/admin/finance/admin-finance.service');
const { StoreService } = require('../src/store/store.service');
const { BrandBalanceService } = require('../src/finance/brand-balance.service');
const { ReconciliationService } = require('../src/finance/reconciliation.service');
const { RefundProviderClient } = require('../src/finance/refund-provider.client');
const { ExcessCaptureRefundsService } = require('../src/finance/excess-capture-refunds.service');
const { readCheckoutStockBalance } = require('../src/payment/checkout-stock-balance-query');

const ROLLBACK = Symbol('rollback');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

function sandboxEnvironment(refundEnabled) {
  for (const key of [
    'PAYSTACK_SECRET',
    'PAYSTACK_SECRET_API',
    'PAYSTACK_TEST_SECRET_API',
    'PAYSTACK_HISTORICAL_SECRET_KEY',
    'PAYSTACK_HISTORICAL_MERCHANT_ID',
    'PAYSTACK_SANDBOX_ACTOR_IDS',
  ])
    delete process.env[key];
  Object.assign(process.env, {
    PAYSTACK_DEPLOYMENT: 'sit',
    PAYSTACK_MERCHANT_ID: 'fixture-merchant',
    PAYSTACK_SECRET_KEY: ['sk', 'test', 'f'.repeat(40)].join('_'),
    PAYSTACK_EXECUTION_SUSPENDED: 'false',
    PAYSTACK_REFUND_ENABLED: refundEnabled ? 'true' : 'false',
  });
}

async function migrate(url) {
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: url, THREADLY_PRISMA_SKIP_SEED: 'true' },
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0, 'Disposable migrations must succeed');
}

async function rolledBack(prisma, work) {
  let result;
  await prisma
    .$transaction(
      async (tx) => {
        result = await work(tx);
        throw ROLLBACK;
      },
      { timeout: 30000 },
    )
    .catch((error) => {
      if (error !== ROLLBACK) throw error;
    });
  return result;
}

const STAGE_PAGES = {
  BRAND_POSITIONS: 'pageBrandPositions',
  PAYOUTS: 'pagePayouts',
  ADDITIONAL_CAPTURES: 'pageAdditionalCaptures',
};

async function stageItems(client, stage) {
  const service = new ReconciliationService(client);
  const run = { id: randomUUID(), scope: 'LEDGER_INTEGRITY', cutoffAt: new Date() };
  const items = [];
  let cursor = null;
  do {
    const page = await service[STAGE_PAGES[stage]](client, run, cursor);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function tableFingerprint(database) {
  const client = new Client({ connectionString: database });
  await client.connect();
  try {
    const tables = await client.query(
      `SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`,
    );
    const fingerprint = {};
    for (const { tablename } of tables.rows) {
      const row = await client.query(
        `SELECT count(*)::text AS n, coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '') AS h FROM "public"."${tablename}" t`,
      );
      fingerprint[tablename] = `${row.rows[0].n}:${row.rows[0].h}`;
    }
    return fingerprint;
  } finally {
    await client.end();
  }
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  const database = `aru_financial_settlement_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = { checkedAt: new Date().toISOString(), passed: false, cleanupPassed: false, cases: [] };
  let created = false;
  let prisma;
  const savedEnv = { ...process.env };
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString());
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString(), max: 10 }) });
    const ledger = new LedgerService(prisma);
    const waitForBlocked = async () => {
      for (let i = 0; i < 1000; i++) {
        const result = await admin.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`,
          [database],
        );
        if (result.rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw Error('Expected the competing transaction to wait for a row lock');
    };

    const buyerId = randomUUID();
    const ownerId = randomUUID();
    const brandIds = [randomUUID(), randomUUID(), randomUUID()];
    const brandOwners = brandIds.map((_, index) => (index === 0 ? ownerId : randomUUID()));
    await prisma.user.createMany({
      data: [buyerId, ...brandOwners].map((id) => ({ id, username: id, email: `${id}@example.invalid` })),
    });
    await prisma.brand.createMany({
      data: brandIds.map((id, index) => ({ id, ownerId: brandOwners[index], name: `Settlement proof brand ${index}` })),
    });
    const products = brandIds.map((brandId) => ({
      id: randomUUID(),
      brandId,
      name: 'Settlement proof product',
      price: new Prisma.Decimal('100.00'),
      totalStock: 10,
    }));
    await prisma.product.createMany({ data: products });
    const variantId = randomUUID();
    await prisma.productVariant.create({ data: { id: variantId, productId: products[0].id, stock: 5 } });

    const session = (tx, status) =>
      tx.checkoutSession.create({
        data: {
          id: randomUUID(),
          buyerId,
          idempotencyKey: randomUUID(),
          subtotal: 100,
          grandTotal: 100,
          expiresAt: new Date(Date.now() + 3600000),
          status,
        },
      });
    const reservation = (tx, sessionId, status, extra = {}) =>
      tx.inventoryReservation.create({
        data: {
          id: randomUUID(),
          checkoutSessionId: sessionId,
          productId: products[0].id,
          quantity: 2,
          expiresAt: new Date(Date.now() + 3600000),
          status,
          ...extra,
        },
      });
    const forced = {
      RESERVED_ON_DEAD_SESSION: async (tx) => reservation(tx, (await session(tx, 'EXPIRED')).id, 'RESERVED'),
      RESERVED_AFTER_HOLD_RELEASE: async (tx) => {
        const row = await session(tx, 'PAYMENT_PROCESSING');
        await reservation(tx, row.id, 'RESERVED');
        await tx.paymentAttempt.create({
          data: {
            buyerId,
            provider: 'PAYSTACK',
            providerMode: 'test',
            paymentMethod: 'PAYSTACK',
            status: 'FAILED',
            reference: `stock-${randomUUID()}`,
            amount: 100,
            currency: 'NGN',
            orderIds: [],
            checkoutSessionId: row.id,
            holdReleasedAt: new Date(),
          },
        });
      },
      RELEASED_ON_PAID_SESSION: async (tx) => reservation(tx, (await session(tx, 'PAID')).id, 'RELEASED'),
      UNCOMMITTED_ON_COMPLETED_SESSION: async (tx) =>
        reservation(tx, (await session(tx, 'COMPLETED')).id, 'RESERVED'),
      RESERVED_PAST_MAX_HOLD: async (tx) =>
        reservation(tx, (await session(tx, 'PENDING_PAYMENT')).id, 'RESERVED', {
          createdAt: new Date(Date.now() - 48 * 3600000),
        }),
      NEGATIVE_PRODUCT_STOCK: async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "Product" DROP CONSTRAINT "Product_totalStock_nonnegative"`);
        await tx.$executeRaw`UPDATE "Product" SET "totalStock" = -3 WHERE "_id" = ${products[1].id}::uuid`;
      },
      NEGATIVE_VARIANT_STOCK: async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "ProductVariant" DROP CONSTRAINT "ProductVariant_stock_nonnegative"`);
        await tx.$executeRaw`UPDATE "ProductVariant" SET stock = -1 WHERE "_id" = ${variantId}::uuid`;
      },
    };
    const baseline = await readCheckoutStockBalance(prisma);
    assert.equal(baseline.balanced, true);
    for (const [key, arrange] of Object.entries(forced)) {
      const report = await rolledBack(prisma, async (tx) => {
        await arrange(tx);
        return readCheckoutStockBalance(tx);
      });
      assert.equal(report.balanced, false, `${key} must unbalance the report`);
      const failing = report.checks.filter((check) => check.rows > 0).map((check) => check.key);
      assert.deepEqual(failing, [key], `${key} must be the only failing check`);
      const after = await readCheckoutStockBalance(prisma);
      assert.equal(after.balanced, true, `${key} must pass again once the defect is gone`);
    }
    evidence.cases.push('each of the seven stock-balance checks fails alone on its forced defect, then passes');

    const bounds = await rolledBack(prisma, async (tx) => {
      for (const product of products) {
        const row = await session(tx, 'CANCELLED');
        for (let i = 0; i < 9; i++)
          await tx.inventoryReservation.create({
            data: {
              id: randomUUID(),
              checkoutSessionId: row.id,
              productId: product.id,
              quantity: 1,
              expiresAt: new Date(Date.now() + 3600000),
            },
          });
      }
      return {
        standard: await readCheckoutStockBalance(tx),
        floor: await readCheckoutStockBalance(tx, new Date(), 0),
        ceiling: await readCheckoutStockBalance(tx, new Date(), 1000),
      };
    });
    const dead = (report) => report.checks.find((check) => check.key === 'RESERVED_ON_DEAD_SESSION');
    assert.equal(dead(bounds.standard).rows, 27);
    assert.equal(dead(bounds.standard).units, 27);
    assert.equal(dead(bounds.standard).sampleIds.length, 20);
    assert.equal(dead(bounds.floor).sampleIds.length, 1);
    assert.equal(dead(bounds.ceiling).sampleIds.length, 27);
    assert.equal(new Set(dead(bounds.ceiling).sampleIds).size, 27);
    evidence.cases.push('27 defects across three brands report exact totals with samples bounded to 1..100 (default 20)');

    const config = {
      getNumber: async () => {
        throw Error('Persisted fixture policy and rules must be selected');
      },
    };
    await prisma.settlementPolicy.create({
      data: {
        orderType: 'STANDARD_ORDER',
        scope: 'PLATFORM',
        currency: 'NGN',
        releaseMode: 'SPLIT_RELEASE',
        upfrontReleaseEnabled: true,
        upfrontReleasePercent: 30,
        isDefault: true,
        effectiveFrom: new Date('2000-01-01T00:00:00Z'),
      },
    });
    await prisma.commissionRule.create({
      data: {
        name: 'Settlement proof',
        scope: 'PLATFORM',
        currency: 'NGN',
        ratePercent: 10,
        isDefault: true,
        effectiveFrom: new Date('2000-01-01T00:00:00Z'),
      },
    });
    const calculator = new SettlementCalculatorService(
      new SettlementPolicyService(prisma, config),
      new CommissionService(prisma, config),
    );
    const snapshots = new SettlementSnapshotService(prisma);
    const brandBalance = new BrandBalanceService(prisma);
    const escrow = new StandardOrderEscrowService(prisma, config, ledger, calculator, snapshots, brandBalance);
    const raceBrand = brandIds[0];
    const order = () => ({
      id: randomUUID(),
      brandId: raceBrand,
      buyerId,
      customerName: 'Settlement proof',
      items: [],
      totalAmount: new Prisma.Decimal(100),
      currency: 'NGN',
      paymentStatus: 'PAID',
    });
    const releasing = order();
    const arriving = order();
    await prisma.order.createMany({ data: [releasing, arriving] });
    await prisma.$transaction((tx) => escrow.ensureHoldsForPaidOrders(tx, [releasing], 100, 'NGN'), {
      timeout: 30000,
    });
    const paused = deferred();
    const resume = deferred();
    const pausingBalance = new BrandBalanceService(prisma);
    const realLock = pausingBalance.lockBrand.bind(pausingBalance);
    pausingBalance.lockBrand = async (tx, brandId) => {
      paused.resolve();
      await resume.promise;
      return realLock(tx, brandId);
    };
    const releasingEscrow = new StandardOrderEscrowService(prisma, config, ledger, calculator, snapshots, pausingBalance);
    const release = prisma.$transaction((tx) => releasingEscrow.releaseFinalPortionNow(tx, releasing.id), {
      timeout: 30000,
    });
    await paused.promise;
    const creation = prisma.$transaction(
      (tx) => escrow.ensureHoldsForPaidOrders(tx, [arriving, releasing], 200, 'NGN'),
      { timeout: 30000 },
    );
    try {
      await waitForBlocked();
    } finally {
      resume.resolve();
    }
    await Promise.all([release, creation]);
    for (const row of [releasing, arriving]) {
      assert.equal(
        await prisma.ledgerTransaction.count({
          where: { type: 'PAYMENT_RECEIVED', referenceType: 'Order', referenceId: row.id },
        }),
        1,
        'each hold books exactly one receipt',
      );
    }
    assert.equal(
      (await prisma.escrowHold.findUniqueOrThrow({ where: { orderId: releasing.id } })).status,
      'RELEASED',
    );
    evidence.cases.push('hold creation replay and a concurrent final release on the same brand both commit without deadlock and with one receipt each');

    const [racePosition] = (await stageItems(prisma, 'BRAND_POSITIONS')).filter(
      (item) => item.detailsJson.brandId === raceBrand,
    );
    assert.equal(racePosition.status, 'MATCHED', JSON.stringify(racePosition));
    const drifted = await rolledBack(prisma, async (tx) => {
      await tx.$executeRaw`UPDATE "LedgerAccount" SET "currentBalance" = "currentBalance" + 0.01 WHERE code = ${`BRAND_WALLET:${raceBrand}`}`;
      return (await stageItems(tx, 'BRAND_POSITIONS')).find(
        (item) => item.detailsJson.brandId === raceBrand,
      );
    });
    assert.equal(drifted.status, 'DISCREPANCY');
    evidence.cases.push('brand position matches released escrow after the race and flags a one-kobo wallet drift');

    const payoutBrand = brandIds[1];
    const payout = await prisma.payout.create({
      data: {
        id: randomUUID(),
        brandId: payoutBrand,
        amount: new Prisma.Decimal('4000.00'),
        currency: 'NGN',
        status: 'PAID',
        reference: `proof-${randomUUID()}`,
      },
    });
    const walletBalance = async () =>
      (
        await prisma.ledgerAccount.findUnique({
          where: { code_currency: { code: `BRAND_WALLET:${payoutBrand}`, currency: 'NGN' } },
        })
      )?.currentBalance.toFixed(2);
    const inTx = (work) => prisma.$transaction(work, { timeout: 30000 });
    const payoutItem = async () => {
      const items = await stageItems(prisma, 'PAYOUTS');
      return items.find((item) => item.referenceId === payout.id);
    };
    await inTx((tx) => ledger.postPayoutDisbursed(tx, payout));
    await inTx((tx) => ledger.postPayoutDisbursed(tx, payout));
    assert.equal(await walletBalance(), '-4000.00');
    assert.equal((await payoutItem()).status, 'MATCHED');
    await prisma.payout.update({
      where: { id: payout.id },
      data: { status: 'RECONCILIATION_REVIEW', providerTransferReversedAt: new Date() },
    });
    await inTx((tx) => ledger.postPayoutReversed(tx, payout));
    await inTx((tx) => ledger.postPayoutReversed(tx, payout));
    assert.equal(await walletBalance(), '0.00');
    assert.equal((await payoutItem()).status, 'MATCHED');
    await prisma.payout.update({
      where: { id: payout.id },
      data: { status: 'PAID', providerTransferReversedAt: null },
    });
    await inTx((tx) => ledger.postPayoutDisbursed(tx, payout));
    assert.equal(await walletBalance(), '-4000.00');
    const repaid = await payoutItem();
    assert.equal(repaid.status, 'MATCHED');
    assert.equal(repaid.detailsJson.ledgerTransactionIds.length, 2);
    assert.equal(repaid.detailsJson.reversalTransactionIds.length, 1);
    const [payoutPosition] = (await stageItems(prisma, 'BRAND_POSITIONS')).filter(
      (item) => item.detailsJson.brandId === payoutBrand,
    );
    assert.equal(payoutPosition.status, 'MATCHED', JSON.stringify(payoutPosition));
    evidence.cases.push('payout pay, duplicate pay, reversal, duplicate reversal and re-pay net correctly in the wallet, payout netting and brand position');

    await inTx((tx) =>
      ledger.postSubscriptionCaptureReceived(tx, {
        captureId: randomUUID(),
        subscriptionId: randomUUID(),
        paymentReference: 'proof-sub-applied',
        totalAmount: new Prisma.Decimal('15000.00'),
        currency: 'NGN',
        bucket: 'REVENUE',
      }),
    );
    const compensated = { captureId: randomUUID(), subscriptionId: randomUUID(), paymentReference: 'proof-sub-unapplied', totalAmount: new Prisma.Decimal('15000.00'), currency: 'NGN' };
    await inTx((tx) => ledger.postSubscriptionCaptureReceived(tx, { ...compensated, bucket: 'UNAPPLIED' }));
    await inTx((tx) => ledger.postSubscriptionCaptureReceived(tx, { ...compensated, bucket: 'UNAPPLIED' }));
    await inTx((tx) => ledger.postSubscriptionCaptureRefunded(tx, compensated));
    await inTx((tx) => ledger.postSubscriptionCaptureRefunded(tx, compensated));
    const fee = { paymentAttemptId: randomUUID(), paymentReference: 'proof-fee', feeAmount: new Prisma.Decimal('150.50'), currency: 'NGN' };
    await inTx((tx) => ledger.postPaymentProviderFee(tx, fee));
    await inTx((tx) => ledger.postPaymentProviderFee(tx, fee));
    const balanceOf = async (code) =>
      (await prisma.ledgerAccount.findUnique({ where: { code_currency: { code, currency: 'NGN' } } }))?.currentBalance.toFixed(2);
    assert.equal(await balanceOf('SYSTEM:SUBSCRIPTION_REVENUE'), '15000.00');
    assert.equal(await balanceOf('SYSTEM:PAYMENT_PROCESSING_FEES'), '150.50');
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { idempotencyKey: { startsWith: `ledger:subscription-capture:${compensated.captureId}` } } }),
      2,
    );
    const unbalanced = await prisma.$queryRaw`
      SELECT t.id FROM "LedgerTransaction" t JOIN "LedgerEntry" e ON e."transactionId" = t.id
      GROUP BY t.id, t."totalAmount"
      HAVING SUM(CASE WHEN e.direction = 'DEBIT' THEN e.amount ELSE 0 END) <> SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount ELSE 0 END)
        OR SUM(CASE WHEN e.direction = 'DEBIT' THEN e.amount ELSE 0 END) <> t."totalAmount"`;
    assert.equal(unbalanced.length, 0, 'every posting balances');
    evidence.cases.push('subscription revenue, unapplied compensation, refund and provider fee postings balance and replay once');

    sandboxEnvironment(true);
    const captureAttempt = await prisma.paymentAttempt.create({
      data: {
        buyerId,
        provider: 'PAYSTACK',
        providerMode: 'test',
        paystackMerchantId: 'fixture-merchant',
        paystackEnvironment: 'test',
        paymentMethod: 'PAYSTACK',
        status: 'PAID',
        reference: `proof-extra-${randomUUID()}`,
        amount: 2500.5,
        currency: 'NGN',
        orderIds: [],
      },
    });
    const captureEvidence = (transactionId, amountMinor) =>
      prisma.paymentCaptureEvidence.create({
        data: {
          paymentAttemptId: captureAttempt.id,
          provider: 'PAYSTACK',
          environment: 'test',
          paystackMerchantId: 'fixture-merchant',
          providerTransactionId: transactionId,
          reference: captureAttempt.reference,
          currency: 'NGN',
          amountMinor,
          disposition: 'EXCESS_REVIEW',
          discoverySource: 'settlement-proof',
        },
      });
    const extra = await captureEvidence('7700001', 250050n);
    const provider = new RefundProviderClient();
    const providerRefund = (capture, target, state, note) => ({
      id: '880001',
      state,
      rawStatus: state.toLowerCase(),
      amount: target.amount,
      currency: target.currency,
      transactionReference: capture.reference,
      transactionId: capture.providerTransactionId,
      note: note ?? '',
    });
    let submissions = 0;
    provider.verifyCapture = async () => undefined;
    provider.submit = async (capture, target, note) => {
      submissions += 1;
      return providerRefund(capture, target, 'PENDING', note);
    };
    provider.fetch = async (capture) =>
      providerRefund(capture, { amount: new Prisma.Decimal('2500.50'), currency: 'NGN' }, 'PROCESSED');
    const refunds = new ExcessCaptureRefundsService(prisma, ledger, provider);
    await refunds.requestRefund(extra.id, ownerId);
    await refunds.requestRefund(extra.id, ownerId);
    assert.equal(submissions, 1, 'a duplicate request never submits again');
    assert.equal((await prisma.paymentCaptureRefund.findUniqueOrThrow({ where: { captureEvidenceId: extra.id } })).status, 'PROCESSING');
    const polls = await Promise.allSettled([refunds.pollRefund(extra.id, ownerId), refunds.pollRefund(extra.id, ownerId)]);
    assert.equal(polls.filter((result) => result.status === 'fulfilled').length >= 1, true);
    for (const result of polls.filter((item) => item.status === 'rejected'))
      assert.match(String(result.reason?.message), /ADDITIONAL_CAPTURE_(REFUND_IN_FLIGHT|POLL_NOT_APPLICABLE)/);
    const settled = await prisma.paymentCaptureRefund.findUniqueOrThrow({ where: { captureEvidenceId: extra.id } });
    assert.equal(settled.status, 'SETTLED');
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { idempotencyKey: `ledger:excess-capture:${extra.id}:refund_settled` } }),
      1,
    );
    assert.equal(
      await prisma.ledgerTransaction.count({ where: { idempotencyKey: `ledger:excess-capture:${extra.id}:unapplied_received` } }),
      1,
    );
    await assert.rejects(refunds.pollRefund(extra.id, ownerId), /POLL_NOT_APPLICABLE_IN_STATE_SETTLED/);
    assert.equal(await balanceOf('SYSTEM:UNAPPLIED_CUSTOMER_FUNDS'), '0.00');

    sandboxEnvironment(false);
    const suspended = await captureEvidence('7700002', 1000n);
    await refunds.requestRefund(suspended.id, ownerId);
    const parked = await prisma.paymentCaptureRefund.findUniqueOrThrow({ where: { captureEvidenceId: suspended.id } });
    assert.equal(parked.status, 'PENDING');
    assert.equal(parked.leaseToken, null);
    assert.equal(submissions, 1, 'suspended execution never reaches the provider');
    const captureItems = await stageItems(prisma, 'ADDITIONAL_CAPTURES');
    assert.equal(captureItems.find((item) => item.referenceId === extra.id).status, 'MATCHED');
    assert.equal(captureItems.find((item) => item.referenceId === suspended.id).status, 'UNMATCHED_INTERNAL');
    evidence.cases.push('additional-capture refund: duplicate request submits once, concurrent polls settle once with one clearing posting, suspended execution parks PENDING, reconciliation reports matched and open liabilities');

    const before = await tableFingerprint(testUrl.toString());
    const readOnly = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        return {
          stock: await readCheckoutStockBalance(tx),
          positions: await stageItems(tx, 'BRAND_POSITIONS'),
          captures: await stageItems(tx, 'ADDITIONAL_CAPTURES'),
        };
      },
      { timeout: 30000 },
    );
    const after = await tableFingerprint(testUrl.toString());
    assert.equal(readOnly.stock.balanced, true);
    assert(readOnly.positions.length >= 2);
    assert.deepEqual(after, before, 'read paths change no row in any table');
    evidence.cases.push(`stock report, brand positions and additional-capture reads run inside READ ONLY with ${Object.keys(before).length} table checksums unchanged`);


    // Prospective policy fixture emulates a reviewed policy effective 20 days ago
    // in this disposable DB; historical stored snapshots remain untouched.
    await prisma.brand.update({ where: { id: brandIds[2] }, data: { verificationStatus: 'APPROVED' } });
    await prisma.user.update({ where: { id: brandOwners[2] }, data: { status: 'ACTIVE' } });
    const policyStart = new Date(Date.now() - 20 * 86400000);
    await prisma.settlementPolicy.create({ data: {
      orderType: 'STANDARD_ORDER', scope: 'BRAND', brandId: brandIds[2], currency: 'NGN',
      releaseMode: 'HOLD_UNTIL_DELIVERY', upfrontReleaseEnabled: false, upfrontReleasePercent: 0,
      settlementDelayHours: 48, autoReleaseDays: 7, finalReleaseTrigger: 'BUYER_CONFIRMATION_IMMEDIATE',
      isDefault: false, isActive: true, effectiveFrom: policyStart,
    } });
    const newOrder = async (daysAgo = 1) => {
      const id = randomUUID();
      const attempt = await prisma.paymentAttempt.create({ data: {
        buyerId, provider: 'PAYSTACK', providerMode: 'test', paymentMethod: 'PAYSTACK',
        status: 'PAID', reference: 'immediate-proof-' + randomUUID(), amount: 100,
        currency: 'NGN', orderIds: [id],
      } });
      const row = await prisma.order.create({ data: {
        ...order(), id, brandId: brandIds[2], status: 'DELIVERED',
        paymentReference: attempt.reference, deliveredAt: new Date(Date.now() - daysAgo * 86400000),
        createdAt: new Date(Date.now() - (daysAgo + 1) * 86400000),
      } });
      await prisma.$transaction(tx => escrow.ensureHoldsForPaidOrders(tx, [row], 100, 'NGN'));
      const snapshot = await prisma.settlementSnapshot.findFirst({ where: { orderId: id } });
      assert.equal(snapshot.finalReleaseTrigger, 'BUYER_CONFIRMATION_IMMEDIATE');
      assert.equal(snapshot.settlementDelayHours, 48);
      assert.equal(snapshot.autoReleaseDays, 7);
      return { ...row, attemptId: attempt.id };
    };
    const confirm = async (tx, row) => {
      await escrow.lockProspectiveReceiptContext(tx, row.id);
      await tx.order.update({ where: { id: row.id }, data: { buyerConfirmedDeliveryAt: new Date() } });
      await escrow.markBuyerDeliveryConfirmed(tx, row.id);
    };
    const readHold = (row) => prisma.escrowHold.findUniqueOrThrow({ where: { orderId: row.id } });
    const postings = (row) => prisma.ledgerTransaction.count({ where: { idempotencyKey: 'ledger:order:' + row.id + ':final_release' } });
    const buyerService = Object.assign(Object.create(StoreService.prototype), {
      prisma, standardOrderEscrowService: escrow,
      getMyOrder: async (_buyer, id) => prisma.escrowHold.findUniqueOrThrow({ where: { orderId: id } }),
    });
    const immediateOrder = await newOrder();
    const adminDisputes = new AdminDisputesService(prisma);
    const fixtureAdminRequest = { headers: {} };
    const adminCaseInput = { type: 'ORDER', reporterId: buyerId, targetType: ' Order ', targetId: immediateOrder.id, description: 'Synthetic normalized Admin dispute' };
    await assert.rejects(adminDisputes.create({ ...adminCaseInput, targetId: randomUUID() }, ownerId, fixtureAdminRequest), /Order not found/);
    const terminalCase = await adminDisputes.create(adminCaseInput, ownerId, fixtureAdminRequest);
    assert.equal(terminalCase.targetType, 'ORDER');
    await prisma.dispute.update({ where: { id: terminalCase.id }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
    // Two distinct valid objects may have the same UUID across entity tables.
    await prisma.product.create({ data: { id: immediateOrder.id, brandId: immediateOrder.brandId, name: 'Synthetic unrelated dispute target', price: new Prisma.Decimal('100.00'), totalStock: 1 } });
    await prisma.dispute.create({ data: { id: randomUUID(), type: 'PRODUCT', targetType: 'PRODUCT', targetId: immediateOrder.id, reporterId: buyerId, description: 'Unrelated valid product dispute', status: 'OPEN' } });
    const manualBeforeReceipt = await prisma.$transaction(tx => escrow.releaseFinalPortionNow(tx, immediateOrder.id));
    assert.equal(manualBeforeReceipt.status, 'HELD');
    assert.equal(await postings(immediateOrder), 0);
    assert.equal((await readHold(immediateOrder)).secondReleaseEligibleAt, null);
    await assert.rejects(buyerService.confirmOrderDelivery(randomUUID(), immediateOrder.id));
    assert.equal(await postings(immediateOrder), 0);
    const receiptResults = await Promise.allSettled([
      buyerService.confirmOrderDelivery(buyerId, immediateOrder.id),
      buyerService.confirmOrderDelivery(buyerId, immediateOrder.id),
    ]);
    assert.equal(receiptResults.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(receiptResults.find(result => result.status === 'fulfilled').value.status, 'RELEASED');
    assert.equal(await postings(immediateOrder), 1, 'wallet release posted before confirmation returns');
    await escrow.releaseEligibleFinalPortions();
    assert.equal(await postings(immediateOrder), 1);
    const wrongCapture = await newOrder();
    await prisma.paymentAttempt.update({ where: { id: wrongCapture.attemptId }, data: { orderIds: [randomUUID()] } });
    await buyerService.confirmOrderDelivery(buyerId, wrongCapture.id);
    assert.equal(await postings(wrongCapture), 0, 'unrelated capture cannot release');
    const blockedOrder = await newOrder();
    const lockEntered = deferred(), allowCommit = deferred();
    const complaint = prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'order-dispute-' + blockedOrder.id}, 0))`;
      const row = await tx.dispute.create({ data: {
        id: randomUUID(), type: 'ORDER', targetType: ' order ', targetId: blockedOrder.id,
        reporterId: buyerId, description: 'Synthetic concurrent complaint', status: 'OPEN',
      } });
      lockEntered.resolve();
      await allowCommit.promise;
      return row;
    }, { timeout: 30000 });
    await lockEntered.promise;
    const worker = buyerService.confirmOrderDelivery(buyerId, blockedOrder.id);
    try { await waitForBlocked(); } finally { allowCommit.resolve(); }
    const complaintRow = await complaint;
    await worker;
    assert((await readHold(blockedOrder)).secondReleaseEligibleAt <= new Date());
    assert.equal((await readHold(blockedOrder)).status, 'HELD');
    assert.equal(await postings(blockedOrder), 0);
    await prisma.dispute.update({ where: { id: complaintRow.id }, data: { status: 'RESOLVED', resolvedAt: new Date() } });
    await prisma.brand.update({ where: { id: brandIds[2] }, data: { verificationStatus: 'PENDING' } });
    await escrow.releaseEligibleFinalPortions();
    assert.equal(await postings(blockedOrder), 0, 'brand restriction prevents release even after complaint resolves');
    await prisma.brand.update({ where: { id: brandIds[2] }, data: { verificationStatus: 'APPROVED' } });
    await prisma.paymentAttempt.update({ where: { id: blockedOrder.attemptId }, data: { responseSnapshot: { hasActivePaystackDispute: true } } });
    await escrow.releaseEligibleFinalPortions();
    assert.equal(await postings(blockedOrder), 0, 'provider dispute blocks release');
    await prisma.paymentAttempt.update({ where: { id: blockedOrder.attemptId }, data: { responseSnapshot: {} } });
    await Promise.all([escrow.releaseEligibleFinalPortions(), escrow.releaseEligibleFinalPortions()]);
    assert.equal((await readHold(blockedOrder)).status, 'RELEASED');
    assert.equal(await postings(blockedOrder), 1, 'concurrent workers book final release once');
    evidence.cases.push('prospective authenticated receipt posts wallet allocation atomically and only once; unrelated capture, concurrent complaint, brand restriction and provider dispute block it; after clearance two workers release once');

    // Provider dispute uses the same capture -> hold acquisition sequence;
    // the competing receipt must observe the committed freeze, never deadlock.
    const providerRace = await newOrder();
    const providerLockEntered = deferred(), finishProvider = deferred();
    const providerFreeze = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id = ${providerRace.attemptId}::uuid FOR UPDATE`;
      await escrow.freezeHold(tx, providerRace.id, ownerId, 'Synthetic provider dispute');
      await tx.paymentAttempt.update({ where: { id: providerRace.attemptId }, data: { responseSnapshot: { hasActivePaystackDispute: true } } });
      providerLockEntered.resolve();
      await finishProvider.promise;
    }, { timeout: 30000 });
    await providerLockEntered.promise;
    const receiptDuringFreeze = buyerService.confirmOrderDelivery(buyerId, providerRace.id);
    try { await waitForBlocked(); } finally { finishProvider.resolve(); }
    await Promise.all([providerFreeze, receiptDuringFreeze]);
    assert.equal((await readHold(providerRace)).status, 'FROZEN');
    assert.equal(await postings(providerRace), 0);
    await prisma.paymentAttempt.update({ where: { id: providerRace.attemptId }, data: { responseSnapshot: {} } });
    await prisma.$transaction(tx => escrow.unfreezeHold(tx, providerRace.id));
    await escrow.releaseEligibleFinalPortions();
    assert.equal(await postings(providerRace), 1);

    const autoRace = await newOrder(8);
    const explicitEntered = deferred(), finishExplicit = deferred();
    const explicit = prisma.$transaction(async tx => {
      await confirm(tx, autoRace);
      explicitEntered.resolve();
      await finishExplicit.promise;
    }, { timeout: 30000 });
    await explicitEntered.promise;
    const auto = escrow.autoConfirmDeliveredOrders();
    try { await waitForBlocked(); } finally { finishExplicit.resolve(); }
    await Promise.all([explicit, auto]);
    const won = await readHold(autoRace);
    assert.equal(won.status, 'RELEASED');
    assert.equal(await postings(autoRace), 1);
    assert.equal(won.secondReleaseCondition, 'BUYER_DELIVERY_CONFIRMED');
    assert(won.secondReleaseEligibleAt <= new Date(), 'stale auto-confirm scan cannot postpone explicit receipt');
    const autoOnly = await newOrder(8);
    await escrow.autoConfirmDeliveredOrders();
    const timed = await readHold(autoOnly);
    assert.equal(timed.secondReleaseCondition, 'BUYER_TIMEOUT');
    assert(timed.secondReleaseEligibleAt > new Date(Date.now() + 47 * 3600000), 'unconfirmed automatic path retains existing 48-hour post-timeout delay');
    const historicalSnapshot = await prisma.settlementSnapshot.findFirst({ where: { orderId: arriving.id } });
    assert.equal(historicalSnapshot.finalReleaseTrigger, 'BUYER_CONFIRMATION');
    assert.equal(historicalSnapshot.settlementDelayHours, 48);
    evidence.cases.push('explicit receipt wins auto-confirm race without overwritten due time; automatic 7d+48h and legacy snapshots unchanged');


    const finance = Object.assign(Object.create(AdminFinanceService.prototype), {
      prisma, standardOrderEscrowService: escrow,
    });
    const priorHold = await readHold(immediateOrder);
    await assert.rejects(finance.releaseEscrowHold(priorHold.id, ownerId, fixtureAdminRequest, { holdType: 'STANDARD_ORDER' }));
    assert.equal(await prisma.adminAuditLog.count({ where: { targetId: priorHold.id, action: 'ADMIN_FINANCE_RECONCILIATION_RESOLVE' } }), 0, 'buyer release cannot be attributed to an Admin later');
    const pending = async () => {
      const row = await newOrder();
      await prisma.brand.update({ where: { id: row.brandId }, data: { verificationStatus: 'PENDING' } });
      await buyerService.confirmOrderDelivery(buyerId, row.id);
      await prisma.brand.update({ where: { id: row.brandId }, data: { verificationStatus: 'APPROVED' } });
      assert.equal(await postings(row), 0);
      return row;
    };
    const adminDue = await pending();
    const holdId = (await readHold(adminDue)).id;
    const outcomes = await Promise.allSettled([
      finance.releaseEscrowHold(holdId, ownerId, fixtureAdminRequest, { holdType: 'STANDARD_ORDER', note: 'synthetic A' }),
      finance.releaseEscrowHold(holdId, buyerId, fixtureAdminRequest, { holdType: 'STANDARD_ORDER', note: 'synthetic B' }),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    const audit = await prisma.adminAuditLog.findMany({ where: { targetId: holdId, action: 'ADMIN_FINANCE_RECONCILIATION_RESOLVE' } });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorUserId, outcomes[0].status === 'fulfilled' ? ownerId : buyerId);
    assert.equal(audit[0].newState.releasedAt, (await readHold(adminDue)).secondReleasedAt.toISOString());
    assert.equal(await postings(adminDue), 1);
    const rollback = await pending();
    await assert.rejects(finance.releaseEscrowHold((await readHold(rollback)).id, 'invalid-synthetic-uuid', fixtureAdminRequest, { holdType: 'STANDARD_ORDER' }));
    assert.equal(await postings(rollback), 0);
    assert.equal((await readHold(rollback)).secondReleasedAt, null);
    evidence.cases.push('prior buyer release is not an Admin release, duplicate prospective retry audits exactly one winner, and audit insert failure rolls back journal and hold together');

    evidence.passed = true;
  } finally {
    process.env = savedEnv;
    await prisma?.$disconnect().catch(() => undefined);
    if (created) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      const remaining = await admin.query(`SELECT 1 FROM pg_database WHERE datname=$1`, [database]);
      evidence.cleanupPassed = remaining.rowCount === 0;
    }
    await admin.end();
    process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  }
  assert.equal(evidence.cleanupPassed, true, 'Disposable database must be dropped');
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
