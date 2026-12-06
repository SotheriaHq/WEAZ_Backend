// Security Checkpoint 01: combined Cycle B + C + D + E behaviour on the
// integrated tree, against real PostgreSQL (and real Redis for checkout
// initialization). Production services throughout; only the outside world is
// replaced: the refund gateway (an in-process provider that answers like
// Paystack test mode), notifications and post-commit escrow sync.
// Loopback only; the disposable database and the Redis keys it wrote are
// removed afterwards. Usage:
//   node scripts/verify-checkpoint-01-combined.cjs [--out <file>]
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');

for (const key of Object.keys(process.env)) if (/PAYSTACK|FLUTTERWAVE/i.test(key)) delete process.env[key];
Object.assign(process.env, { PAYMENTS_MODE: 'mock', ALLOW_PAYMENT_SIMULATION: 'true', PAYSTACK_DEPLOYMENT: 'test',
  PAYSTACK_MERCHANT_ID: 'fixture', PAYSTACK_SECRET_KEY: 'sk_test_' + 'a'.repeat(40) });
globalThis.fetch = async () => { throw new Error('External requests are disabled in the database proof'); };
const origin = { paystackMerchantId: 'fixture', paystackEnvironment: 'test' };

const { Logger } = require('@nestjs/common');
const { Client } = require('pg');
const { Prisma, PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PaymentService } = require('../src/payment/payment.service');
const { FxRateService } = require('../src/payment/fx-rate.service');
const { LedgerService } = require('../src/finance/ledger.service');
const { LateCaptureRecoveryService } = require('../src/finance/late-capture-recovery.service');
const { RefundProviderClient } = require('../src/finance/refund-provider.client');
const { assertSharedCaptureRefundCeiling } = require('../src/finance/capture-refund-ceiling');
const { lockPaymentAttempt } = require('../src/payment/payment-attempt-query');
const { OrderService } = require('../src/order/order.service');
const { PayoutService } = require('../src/payout/payout.service');
const { AdminPayoutsService } = require('../src/admin/payouts/admin-payouts.service');
const { paymentUnifiedInitLockKey } = require('../src/common/runtime/payment-runtime.keys');
const { StandardOrderEscrowService } = require('../src/finance/standard-order-escrow.service');
const { BrandBalanceService } = require('../src/finance/brand-balance.service');

Logger.overrideLogger(['error']);
const argValue = (flag) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, status: error?.getStatus?.() ?? null, message: String(error?.message ?? error) }),
  );
const past = () => new Date(Date.now() - 60 * 60 * 1000);

/** Answers like Paystack test mode; no network. */
function fakeRefundProvider(log) {
  const provider = Object.create(RefundProviderClient.prototype);
  provider.verifyCapture = async () => undefined;
  provider.submit = async (capture, target, note) => {
    log.push({ op: 'submit', reference: capture.reference, amount: target.amount.toString() });
    return { id: `rf_${randomUUID().slice(0, 8)}`, state: 'PROCESSED', rawStatus: 'processed', amount: target.amount, currency: target.currency, transactionReference: capture.reference, transactionId: capture.providerTransactionId ?? '', note };
  };
  provider.fetch = async (capture, id) => ({ id, state: 'PROCESSED', rawStatus: 'processed', amount: new Prisma.Decimal(capture.amount), currency: capture.currency, transactionReference: capture.reference, transactionId: capture.providerTransactionId ?? '', note: '' });
  provider.findByNote = async () => [];
  return provider;
}

function servicesFor(prisma, redis, providerLog) {
  const ledger = new LedgerService(prisma);
  const lateCaptureRecovery = new LateCaptureRecoveryService(prisma, ledger, fakeRefundProvider(providerLog));
  const payment = Object.assign(Object.create(PaymentService.prototype), {
    prisma,
    logger: new Logger('checkpoint-01-proof'),
    webhookEventsQueue: { getRedisClient: async () => redis },
    fxRateService: new FxRateService(prisma),
    ledgerService: ledger,
    lateCaptureRecovery,
    standardOrderFinanceSyncService: { syncPaidOrdersByReferences: async () => undefined },
    customOrderFinanceSyncService: { ensureSettlementForCustomOrderIds: async () => undefined },
    notifyOrderPlacementAfterPayment: async () => undefined,
    notifyCustomOrderPlacementAfterPayment: async () => undefined,
    notifyFinanceAdminsOfStandardPayment: async () => undefined,
  });
  return { ledger, lateCaptureRecovery, payment };
}

function orderServiceWithRefunds(prisma, refunds) {
  const noop = async () => undefined;
  return new OrderService(
    prisma,
    { create: noop, emitOrderUpdated: noop },
    { initiateRefund: async (_tx, args) => { refunds.push(args.orderId); return { refundId: 'synthetic' }; } },
    { releaseShipmentPortion: noop },
    {},
  );
}

function migrate(url) {
  return new Promise((resolve, reject) => {
    let output = '';
    const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      windowsHide: true,
      env: { ...process.env, DATABASE_URL: url, THREADLY_PRISMA_SKIP_SEED: 'true' },
    });
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error('migrate deploy failed\n' + output.slice(-2000).replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]'))),
    );
  });
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  const redisUrl = new URL(process.env.REDIS_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(redisUrl.hostname), 'Loopback Redis required (REDIS_URL)');
  const IORedis = require('ioredis');
  const redis = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  await redis.connect();
  assert.equal(await redis.ping(), 'PONG');

  const database = `aru_checkpoint01_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = { checkedAt: new Date().toISOString(), database: 'ephemeral aru_checkpoint01_<uuid> on loopback PostgreSQL, dropped afterwards; Redis DB from REDIS_URL', passed: false, cleanupPassed: false, cases: [] };
  const keys = new Set();
  const providerLog = [];
  let a;
  let b;
  let created = false;
  await admin.connect();
  try {
    evidence.postgresVersion = (await admin.query('SHOW server_version')).rows[0].server_version;
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString());
    a = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    b = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    const A = servicesFor(a, redis, providerLog);
    const B = servicesFor(b, redis, providerLog);

    const user = async (extra = {}) => {
      const id = randomUUID();
      await a.user.create({ data: { id, type: 'REGULAR', status: 'ACTIVE', isEmailVerified: true, username: `u${id.replaceAll('-', '').slice(0, 20)}`, email: `${id}@example.invalid`, ...extra } });
      return id;
    };
    const adminId = await user({ role: 'SuperAdmin' });
    const ownerId = await user({ type: 'BRAND' });
    const brandId = randomUUID();
    await a.brand.create({ data: { id: brandId, ownerId, name: 'Synthetic checkpoint brand', contactEmail: 'owner@example.invalid', isStoreOpen: true, verificationStatus: 'APPROVED' } });
    const product = async (stock) => {
      const id = randomUUID();
      await a.product.create({ data: { id, brandId, name: `Item ${id.slice(0, 6)}`, price: new Prisma.Decimal('1000.00'), currency: 'NGN', isActive: true, publicationStatus: 'PUBLISHED', standardCheckoutEnabled: true, trackInventory: true, allowBackorders: false, totalStock: stock, sizes: [], colors: [] } });
      return id;
    };
    const shopper = async (productId, quantity) => {
      const id = await user();
      await a.cartItem.create({ data: { id: randomUUID(), userId: id, productId, quantity } });
      keys.add(paymentUnifiedInitLockKey(id));
      return id;
    };
    const dto = (key) => ({
      customerName: 'Synthetic Shopper', email: 'shopper@example.invalid', paymentMethod: 'BANK_TRANSFER',
      paymentData: { phone: '+2348000000000', consentAccepted: true, billingSameAsShipping: true, senderName: 'Synthetic', senderPhone: '+2348000000000', senderBankName: 'Synthetic Bank', transferPurpose: 'Checkpoint proof' },
      shippingAddress: { state: 'Lagos', city: 'Ikeja', line1: '1 Test Road' }, contactInfo: { phone: '+2348000000000' }, idempotencyKey: key,
    });
    const stock = async (id) => (await a.product.findUniqueOrThrow({ where: { id } })).totalStock;
    const reservations = async (sessionId) => (await a.inventoryReservation.findMany({ where: { checkoutSessionId: sessionId }, select: { status: true } })).map((r) => r.status).sort();
    const attemptOf = (reference) => a.paymentAttempt.findUniqueOrThrow({ where: { reference } });

    // CB-1 (Cycle B B02-01 + Cycle C 16.2 + Cycle E): a retried or repeated
    // initialization reuses the live checkout; a changed cart supersedes it.
    {
      const productId = await product(5);
      const buyer = await shopper(productId, 2);
      const first = await A.payment.initializeUnifiedCheckout(dto('k-1'), buyer);
      assert.equal(await stock(productId), 3);
      const retry = await A.payment.initializeUnifiedCheckout(dto('k-1'), buyer); // lost response, same key
      assert.equal(retry.reference, first.reference, 'same key replays the same attempt');
      const sameCart = await A.payment.initializeUnifiedCheckout(dto('k-2'), buyer); // new key, same cart
      assert.equal(sameCart.reference, first.reference, 'unchanged cart reuses the live session (B02-01)');
      assert.equal(await stock(productId), 3, 'no second reservation');
      await a.cartItem.updateMany({ where: { userId: buyer, productId }, data: { quantity: 1 } });
      const changed = await A.payment.initializeUnifiedCheckout(dto('k-3'), buyer);
      assert.notEqual(changed.reference, first.reference, 'a changed cart cannot reuse the old session');
      const old = await attemptOf(first.reference);
      assert.equal(old.status, 'CANCELLED', 'the superseded attempt is cancelled');
      assert.deepEqual(await reservations(old.checkoutSessionId), ['RELEASED']);
      assert.equal(await stock(productId), 4, 'old reservation returned once, new one taken');
      const active = await a.checkoutSession.count({ where: { buyerId: buyer, status: { in: ['PENDING_PAYMENT', 'PAYMENT_PROCESSING'] } } });
      assert.equal(active, 1);
      evidence.cases.push({ id: 'CB1-SNAPSHOT-CHANGE-AND-RETRY', invariant: 'retries and repeat initializations reuse the live checkout; a changed cart supersedes it and returns its stock once', result: 'same key -> same attempt; new key + same cart -> same attempt (stock 3); cart 2 -> 1 + new key -> new attempt, old CANCELLED + RELEASED, stock 4, 1 active session' });
    }

    // CB-2 (combined tests 2, 3, 7): a provider success arriving after Cycle E
    // returned the stock is recorded by Cycle B, cannot be fulfilled from
    // released stock, and is refunded without touching inventory.
    {
      const productId = await product(5);
      const buyer = await shopper(productId, 1);
      const init = await A.payment.initializeUnifiedCheckout(dto('k-late'), buyer);
      const pending = await attemptOf(init.reference);
      // Stand-in for an abandoned Paystack test-mode checkout.
      await a.paymentAttempt.update({ where: { id: pending.id }, data: { ...origin, provider: 'PAYSTACK', paymentMethod: 'PAYSTACK', providerMode: 'test', providerTransactionId: '4099260516', status: 'PROCESSING', expiresAt: past(), updatedAt: past() } });
      await a.checkoutSession.update({ where: { id: pending.checkoutSessionId }, data: { expiresAt: past() } });
      await a.paymentAttempt.updateMany({ where: { id: { not: pending.id } }, data: { providerMode: 'mock' } });
      const recovered = await A.payment.recoverStrandedCheckoutReservations();
      assert.equal(recovered.expired, 0, 'sandbox Paystack attempts require provider verification');
      assert.equal(await stock(productId), 4, 'unverified funds retain their stock reservation');
      let verified = 0;
      const verifyPaystackAttempt = A.payment.verifyPaystackAttempt;
      A.payment.verifyPaystackAttempt = async (attempt) => {
        assert.equal(attempt.reference, init.reference);
        verified++;
        return { status: 'FAILED', rawStatus: 'failed', reference: attempt.reference, transactionId: null, amount: Number(attempt.amount), currency: 'NGN', channel: null, paidAt: null, message: null, authorization: null };
      };
      const stale = await A.payment.reconcileStalePaymentAttempts({ olderThanMinutes: 30, limit: 60 }, adminId);
      A.payment.verifyPaystackAttempt = verifyPaystackAttempt;
      assert.equal(verified, 1, 'the originating Paystack attempt is verified');
      assert.equal(stale.updated, 1, 'the verified stale attempt is expired');
      assert.equal(await stock(productId), 5);
      const expired = await attemptOf(init.reference);
      assert.equal(expired.status, 'EXPIRED');
      const lateAmount = Number(expired.amount);
      const late = () => A.payment.recordLatePaymentOnTerminalAttempt(expired, 'PAYSTACK', { status: 'success', amount: Math.round(lateAmount * 100), currency: 'NGN', reference: init.reference, id: 4099260516 }, lateAmount, 'NGN', '4099260516', `evt-${init.reference}`, 'corr-proof', 'webhook-reconcile');
      await late();
      await late(); // duplicate delivery
      const recoveries = await a.lateCaptureRecovery.findMany({ where: { paymentReference: init.reference } });
      assert.equal(recoveries.length, 1, 'one durable recovery record');
      const recovery = recoveries[0];
      assert.equal(recovery.status, 'DETECTED');
      assert.equal(await stock(productId), 5, 'recording a late capture never touches stock');
      const unapplied = await a.ledgerTransaction.count({ where: { idempotencyKey: `ledger:late-capture:${expired.id}:unapplied_received` } });
      assert.equal(unapplied, 1, 'unapplied customer funds posted once');
      const reconcile = await settle(A.payment.reconcileLateCaptureToPaid(recovery.id, adminId, { expectedReference: init.reference }));
      assert.equal(reconcile.ok, false, 'released stock cannot be fulfilled');
      assert.match(reconcile.message, /NO_LONGER_FULFILLABLE|not.*fulfil/i);
      assert.equal(await a.order.count({ where: { unifiedCheckoutSessionId: expired.checkoutSessionId } }), 0);
      const wrongRef = await settle(A.lateCaptureRecovery.initiateRefund(recovery.id, adminId, undefined, { reason: 'proof', expectedReference: 'TH-UC-WRONG' }));
      assert.equal(wrongRef.ok, false, 'expectedReference mismatch is refused');
      const [r1, r2] = await Promise.all([
        settle(A.lateCaptureRecovery.initiateRefund(recovery.id, adminId, undefined, { reason: 'proof', expectedReference: init.reference })),
        settle(B.lateCaptureRecovery.initiateRefund(recovery.id, adminId, undefined, { reason: 'proof', expectedReference: init.reference })),
      ]);
      assert.equal([r1, r2].filter((r) => r.ok).length, 1, 'one refund claim wins');
      let after = await a.lateCaptureRecovery.findUniqueOrThrow({ where: { id: recovery.id } });
      if (after.status !== 'REFUNDED') {
        await A.lateCaptureRecovery.pollRefund(recovery.id, adminId);
        after = await a.lateCaptureRecovery.findUniqueOrThrow({ where: { id: recovery.id } });
      }
      assert.equal(after.status, 'REFUNDED');
      assert.equal(providerLog.filter((l) => l.op === 'submit' && l.reference === init.reference).length, 1, 'provider asked once');
      const settled = await a.ledgerTransaction.count({ where: { idempotencyKey: `ledger:late-capture:${expired.id}:refund_issued` } });
      assert.equal(settled, 1, 'liability settled once');
      assert.equal(await stock(productId), 5, 'refund never restores stock a second time');
      evidence.cases.push({ id: 'CB2-LATE-CAPTURE-AFTER-RELEASE', invariant: 'late success after Cycle E released the stock: one durable record, no fulfilment from released stock, one refund, ledger balanced, stock untouched', result: `E11 expired + released (stock 5); 2 late deliveries -> 1 LateCaptureRecovery DETECTED + 1 unapplied ledger tx; reconcile refused (${reconcile.message.slice(0, 60)}); wrong expectedReference refused; 2 concurrent refunds -> 1 claim, provider submit 1, REFUNDED, refund_issued ledger 1; stock 5 throughout` });
    }

    // CB-3 (combined test 6 + refund vs chargeback): one capture, concurrent
    // refunds on two connections, ceiling shared across flows and disputes.
    {
      const buyer = await user();
      const attempt = await a.paymentAttempt.create({ data: { reference: `TH-CEIL-${randomUUID().slice(0, 8)}`, buyerId: buyer, subjectType: 'UNIFIED_CHECKOUT', provider: 'PAYSTACK', paymentMethod: 'PAYSTACK', ...origin, providerMode: 'test', status: 'PAID', amount: new Prisma.Decimal('10000.00'), currency: 'NGN', idempotencyKey: randomUUID() } });
      const orderAndHold = async () => {
        const orderId = randomUUID();
        await a.order.create({ data: { id: orderId, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status: 'DELIVERED', totalAmount: new Prisma.Decimal('6000.00'), paymentStatus: 'PAID', currency: 'NGN', paymentReference: attempt.reference } });
        const hold = await a.escrowHold.create({ data: { orderId, brandId, buyerId: buyer, totalAmount: '6000.00', commissionRate: '10.00', commissionAmount: '600.00', netBrandAmount: '5400.00', currency: 'NGN', firstReleaseAmount: '0.00', firstReleaseCommissionAmount: '0.00', firstReleaseNetAmount: '0.00', secondReleaseAmount: '6000.00', secondReleaseCommissionAmount: '600.00', secondReleaseNetAmount: '5400.00' } });
        return { orderId, holdId: hold.id };
      };
      const refundTx = (client, target, amount) => client.$transaction(async (tx) => {
        const locked = await lockPaymentAttempt(tx, attempt.reference);
        await assertSharedCaptureRefundCeiling(tx, { paymentAttemptId: locked.id, captureAmount: locked.amount, captureCurrency: locked.currency, captureSnapshot: locked.responseSnapshot, newRefundAmount: amount, newRefundCurrency: 'NGN' });
        await tx.standardOrderRefund.create({ data: { requestKey: randomUUID(), orderId: target.orderId, paymentAttemptId: locked.id, escrowHoldId: target.holdId, provider: 'PAYSTACK', trigger: 'ADMIN', reason: 'proof', amount, currency: 'NGN', settlementAmount: amount, settlementCurrency: 'NGN', breakdownJson: {} } });
      });
      const [t1, t2] = [await orderAndHold(), await orderAndHold()];
      const race = await Promise.all([settle(refundTx(a, t1, '6000.00')), settle(refundTx(b, t2, '6000.00'))]);
      assert.equal(race.filter((r) => r.ok).length, 1, `only one 6,000 refund fits a 10,000 capture: ${race.map((r) => (r.ok ? 'ok' : r.message.slice(-500))).join(' | ')}`);
      assert.match(race.find((r) => !r.ok).message, /EXCEEDS_CAPTURE/);
      const t3 = await orderAndHold();
      const fits = await settle(refundTx(a, t3, '4000.00'));
      assert.equal(fits.ok, true, 'the remaining 4,000 still fits');
      const t4 = await orderAndHold();
      const over = await settle(refundTx(a, t4, '0.01'));
      assert.equal(over.ok, false, 'nothing beyond the capture');
      // Chargeback accounting.
      const dispAttempt = await a.paymentAttempt.create({ data: { reference: `TH-DSP-${randomUUID().slice(0, 8)}`, buyerId: buyer, subjectType: 'UNIFIED_CHECKOUT', provider: 'PAYSTACK', paymentMethod: 'PAYSTACK', ...origin, providerMode: 'test', status: 'PAID', amount: new Prisma.Decimal('10000.00'), currency: 'NGN', idempotencyKey: randomUUID(), responseSnapshot: { hasActivePaystackDispute: true } } });
      const active = await settle(a.$transaction((tx) => assertSharedCaptureRefundCeiling(tx, { paymentAttemptId: dispAttempt.id, captureAmount: dispAttempt.amount, captureCurrency: 'NGN', captureSnapshot: dispAttempt.responseSnapshot, newRefundAmount: '1.00', newRefundCurrency: 'NGN' })));
      assert.equal(active.ok, false);
      assert.match(active.message, /ACTIVE_PROVIDER_DISPUTE/);
      const lostSnap = { hasLostPaystackChargeback: true, paystackDisputes: { d1: { outcome: 'LOST', refundAmount: 5000 } } };
      const lostOver = await settle(a.$transaction((tx) => assertSharedCaptureRefundCeiling(tx, { paymentAttemptId: randomUUID(), captureAmount: '10000.00', captureCurrency: 'NGN', captureSnapshot: lostSnap, newRefundAmount: '6000.00', newRefundCurrency: 'NGN' })));
      const lostFits = await settle(a.$transaction((tx) => assertSharedCaptureRefundCeiling(tx, { paymentAttemptId: randomUUID(), captureAmount: '10000.00', captureCurrency: 'NGN', captureSnapshot: lostSnap, newRefundAmount: '5000.00', newRefundCurrency: 'NGN' })));
      assert.equal(lostOver.ok, false, 'a lost 5,000 chargeback leaves 5,000 refundable');
      assert.equal(lostFits.ok, true);
      evidence.cases.push({ id: 'CB3-SHARED-CEILING-AND-CHARGEBACK', invariant: 'refunds across flows never exceed the capture; an active dispute blocks refunds; a lost chargeback consumes ceiling', result: '2 concurrent 6,000 refunds on a 10,000 capture (2 connections): 1 committed, 1 EXCEEDS_CAPTURE; remaining 4,000 fits, 0.01 more refused; active dispute refused; lost 5,000 chargeback: 6,000 refused, 5,000 allowed' });
    }

    // CB-4 (combined test 4): webhook, reconcile and verify confirm one
    // attempt at once; one finalize, one set of orders, one commit of stock.
    {
      const productId = await product(5);
      const buyer = await shopper(productId, 2);
      const init = await A.payment.initializeUnifiedCheckout(dto('k-dup'), buyer);
      const results = await Promise.all([
        settle(A.payment.applyAttemptStatus(init.reference, '', 'PAID', 'webhook')),
        settle(B.payment.applyAttemptStatus(init.reference, '', 'PAID', 'reconcile')),
        settle(A.payment.applyAttemptStatus(init.reference, buyer, 'PAID', 'verify')),
      ]);
      for (const r of results) assert.equal(r.ok, true, r.message);
      const attempt = await attemptOf(init.reference);
      assert.equal(attempt.status, 'PAID');
      assert.equal(await a.order.count({ where: { unifiedCheckoutSessionId: attempt.checkoutSessionId } }), 1, 'one order');
      assert.deepEqual(await reservations(attempt.checkoutSessionId), ['COMMITTED']);
      assert.equal(await stock(productId), 3, 'stock committed once');
      await A.payment.applyAttemptStatus(init.reference, '', 'PAID', 'webhook');
      assert.equal(await a.order.count({ where: { unifiedCheckoutSessionId: attempt.checkoutSessionId } }), 1);
      const recovery = await A.payment.recoverStrandedCheckoutReservations();
      assert.equal(await stock(productId), 3, 'recovery never touches a paid checkout');
      evidence.cases.push({ id: 'CB4-DUPLICATE-CONFIRMATION', invariant: 'concurrent confirmations from three sources finalize once', result: `webhook + reconcile + verify at once (2 connections): PAID, 1 order, reservation COMMITTED, stock 5 -> 3; replayed webhook no change; recovery scanned ${recovery.scanned}, stock 3` });
    }

    // CB-5 (combined test 5): two SLA cancellations of one paid order.
    {
      const buyer = await user();
      const orderId = randomUUID();
      await a.order.create({ data: { id: orderId, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status: 'PROCESSING', totalAmount: new Prisma.Decimal('1000.00'), paymentStatus: 'PAID', currency: 'NGN' } });
      const refunds = [];
      const both = await Promise.all([
        settle(orderServiceWithRefunds(a, refunds).cancelOverdueOrderByAdmin(orderId, adminId)),
        settle(orderServiceWithRefunds(b, refunds).cancelOverdueOrderByAdmin(orderId, adminId)),
      ]);
      const cancelled = both.filter((r) => r.ok && r.value?.data?.cancelled === true).length;
      assert.equal(cancelled, 1, 'one cancellation applies');
      assert.deepEqual(refunds, [orderId], 'one refund initiated');
      evidence.cases.push({ id: 'CB5-DOUBLE-CANCEL', invariant: 'concurrent cancellations refund once', result: '2 SLA cancels on 2 connections: 1 applied, 1 refund initiated, the other answered cancelled=false or 400' });
    }

    // CB-6: payout cancellation versus late provider success (REV-01).
    {
      const noop = async () => undefined;
      const payoutService = (client) => new PayoutService(client, {}, { syncPaidOrdersByReferences: noop }, { ensureSettlementForCustomOrderIds: noop }, {}, { send: noop }, {}, undefined, new LedgerService(client));
      const adminPayouts = (client) => new AdminPayoutsService(client, new LedgerService(client), {}, { getRedisClient: async () => redis });
      const payout = async (extra = {}) => {
        const id = randomUUID();
        await a.payout.create({ data: { id, brandId, amount: new Prisma.Decimal('2500.00'), currency: 'NGN', status: 'FAILED', provider: 'PAYSTACK', ...extra } });
        return id;
      };
      const rows = [];
      // Submitted to the provider but unverifiable (no key): cancellation must refuse.
      const submitted = await payout({ providerTransferReference: `wiez-payout-${randomUUID()}`, providerTransferInitiatedAt: new Date() });
      const refused = await settle(payoutService(a).cancelFailedPayout(brandId, submitted, ownerId));
      assert.equal(refused.ok, false, 'an unverifiable transfer is never released');
      assert.equal((await a.payout.findUniqueOrThrow({ where: { id: submitted } })).status, 'FAILED');
      rows.push(`unverifiable transfer: cancel ${refused.status}, stays FAILED`);
      // Never submitted: cancellation releases; a late success cannot reopen it.
      const never = await payout();
      const cancel = await settle(payoutService(a).cancelFailedPayout(brandId, never, ownerId));
      assert.equal(cancel.ok, true, cancel.message);
      const cancelledRow = await a.payout.findUniqueOrThrow({ where: { id: never } });
      assert.equal(cancelledRow.status, 'REJECTED');
      const late = await settle(a.$transaction((tx) => adminPayouts(a).applyProviderTransferSync(tx, cancelledRow, { reference: `wiez-payout-${never}`, transfer_code: `TRF_${never.slice(0, 8)}`, amount: 250000, currency: 'NGN', status: 'success' }, 'provider-webhook', 'transfer.success', 'corr-proof')));
      const afterLate = await a.payout.findUniqueOrThrow({ where: { id: never } });
      assert.notEqual(afterLate.status, 'PAID', 'a released payout never becomes PAID again');
      const lateEvents = await a.payoutEvent.count({ where: { payoutId: never, type: { contains: 'LATE_SUCCESS' } } });
      rows.push(`never submitted: cancel -> REJECTED; late success -> ${afterLate.status} (sync ${late.ok ? 'ok' : late.message.slice(0, 50)}), late-success events ${lateEvents}`);
      // Racing on two connections, five rounds.
      let neverBoth = 0;
      for (let round = 0; round < 5; round += 1) {
        const id = await payout();
        const row = await a.payout.findUniqueOrThrow({ where: { id } });
        await Promise.all([
          settle(payoutService(a).cancelFailedPayout(brandId, id, ownerId)),
          settle(b.$transaction((tx) => adminPayouts(b).applyProviderTransferSync(tx, row, { reference: `wiez-payout-${id}`, transfer_code: `TRF_${id.slice(0, 8)}`, amount: 250000, currency: 'NGN', status: 'success' }, 'provider-webhook', 'transfer.success', 'corr-race'))),
        ]);
        const final = await a.payout.findUniqueOrThrow({ where: { id } });
        assert.ok(!(final.status === 'PAID' && final.providerTransferStatus !== 'SUCCESS'));
        assert.notEqual(final.status, 'PAID', 'never released and paid');
        neverBoth += 1;
      }
      rows.push(`5 concurrent cancel vs late-success rounds: never PAID after release (${neverBoth}/5)`);
      evidence.cases.push({ id: 'CB6-PAYOUT-CANCEL-VS-LATE-SUCCESS', invariant: 'a payout is released only when the provider says it was never sent; a late success after release is escalated, not re-paid', result: rows.join('; ') });
    }

    // CB-7: an admin freeze (dispute) racing the final escrow release. The hold
    // lock serializes them: the brand is paid and the hold is not frozen, or
    // the hold is frozen and nothing is paid. Never both.
    {
      const escrow = (client) => new StandardOrderEscrowService(client, {}, new LedgerService(client), {}, {}, new BrandBalanceService(client));
      const finalReleases = (orderId) => a.ledgerTransaction.count({ where: { idempotencyKey: `ledger:order:${orderId}:final_release` } });
      const heldOrder = async () => {
        const buyer = await user();
        const orderId = randomUUID();
        await a.order.create({ data: { id: orderId, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status: 'DELIVERED', totalAmount: new Prisma.Decimal('3000.00'), paymentStatus: 'PAID', currency: 'NGN' } });
        await a.escrowHold.create({ data: { orderId, brandId, buyerId: buyer, totalAmount: '3000.00', commissionRate: '10.00', commissionAmount: '300.00', netBrandAmount: '2700.00', currency: 'NGN', firstReleaseAmount: '0.00', firstReleaseCommissionAmount: '0.00', firstReleaseNetAmount: '0.00', secondReleaseAmount: '3000.00', secondReleaseCommissionAmount: '300.00', secondReleaseNetAmount: '2700.00' } });
        return orderId;
      };
      const outcomes = { frozen: 0, released: 0 };
      for (let round = 0; round < 6; round += 1) {
        const orderId = await heldOrder();
        const freeze = () => settle(a.$transaction((tx) => escrow(a).freezeHold(tx, orderId, adminId, 'Dispute opened')));
        const release = () => settle(b.$transaction((tx) => escrow(b).releaseFinalPortionNow(tx, orderId)));
        const results = await Promise.all(round % 2 === 0 ? [freeze(), release()] : [release(), freeze()]);
        for (const r of results) assert.equal(r.ok, true, r.message);
        const hold = await a.escrowHold.findUniqueOrThrow({ where: { orderId } });
        const ledger = await finalReleases(orderId);
        if (hold.status === 'FROZEN') {
          assert.equal(hold.secondReleasedAt, null, 'a frozen hold was never released');
          assert.equal(ledger, 0, 'no release posted for a frozen hold');
          outcomes.frozen += 1;
        } else {
          assert.equal(hold.status, 'RELEASED');
          assert.equal(hold.frozenAt, null, 'a released hold is never marked frozen');
          assert.equal(ledger, 1, 'release posted once');
          outcomes.released += 1;
        }
      }
      // A frozen hold stays frozen: a later manual release or the scheduled
      // sweep pays nothing.
      const frozenOrder = await heldOrder();
      await a.$transaction((tx) => escrow(a).freezeHold(tx, frozenOrder, adminId, 'Dispute opened'));
      await a.escrowHold.update({ where: { orderId: frozenOrder }, data: { secondReleaseEligibleAt: past() } });
      await a.$transaction((tx) => escrow(a).releaseFinalPortionNow(tx, frozenOrder));
      await escrow(a).releaseEligibleFinalPortions();
      const stillFrozen = await a.escrowHold.findUniqueOrThrow({ where: { orderId: frozenOrder } });
      assert.equal(stillFrozen.status, 'FROZEN');
      assert.equal(stillFrozen.secondReleasedAt, null);
      assert.equal(await finalReleases(frozenOrder), 0);
      evidence.cases.push({ id: 'CB7-ESCROW-FREEZE-VS-RELEASE', invariant: 'a freeze and a final release of one hold serialize: paid and not frozen, or frozen and not paid', result: `6 concurrent freeze vs release rounds (2 connections, both orders): ${outcomes.frozen} frozen with no release posted, ${outcomes.released} released once and not frozen; frozen hold then manual release + scheduled sweep: still FROZEN, 0 release ledger rows` });
    }

    evidence.passed = true;
  } catch (error) {
    evidence.error = String(error?.stack ?? error).replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]').replace(/rediss?:\/\/\S+/g, '[redis-url-redacted]');
    process.exitCode = 1;
  } finally {
    await a?.$disconnect().catch(() => {});
    await b?.$disconnect().catch(() => {});
    for (const key of keys) await redis.del(key).catch(() => {});
    await redis.quit().catch(() => {});
    if (created) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS "${database}"`));
      evidence.cleanupPassed = (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database])).rowCount === 0;
    }
    await admin.end();
    const out = argValue('--out');
    if (out) await fs.writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify({ passed: evidence.passed, cleanupPassed: evidence.cleanupPassed, cases: evidence.cases.map((c) => c.id), error: evidence.error?.split('\n').slice(0, 6).join('\n') }, null, 2));
    if (!evidence.passed || !evidence.cleanupPassed) process.exitCode = 1;
  }
}

main();
