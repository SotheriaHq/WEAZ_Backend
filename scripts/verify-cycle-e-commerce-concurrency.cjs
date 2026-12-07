// Order, cart and inventory proof: runs the production PaymentService,
// StoreService and OrderService paths against a disposable loopback
// PostgreSQL database (fresh migrations, synthetic users and products,
// separate pooled connections for races) and drops it afterwards.
//
//   node scripts/verify-cycle-e-commerce-concurrency.cjs [--env <path to .env>] [--out <evidence.json>]
//
// Only a loopback DATABASE_URL is accepted. Nothing here calls a payment
// provider: every attempt is created in the database directly.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const argValue = (flag) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const envPath = argValue('--env');
require('dotenv').config({ quiet: true, ...(envPath ? { path: envPath } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');

const { Logger } = require('@nestjs/common');
const { Client } = require('pg');
const { Prisma, PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PaymentService } = require('../src/payment/payment.service');
const { StoreService } = require('../src/store/store.service');
const { OrderService } = require('../src/order/order.service');
const { lockCheckoutProducts, lockCheckoutVariants, isSellableAfterLock } = require('../src/payment/checkout-inventory-query');
const { LOGIN_LOCKOUT_SUSPENSION_REASON, adminSuspensionReason } = require('../src/auth/helper/login-lockout.constants');
const { LoginLockoutService } = require('../src/auth/helper/login-lockout.service');
const { CustomOrderQueueService } = require('../src/custom-orders/queue/custom-order-queue.service');
const { eligibleBrandSql, eligibleProductWhere } = require('../src/market/eligibility/market-eligibility');

Logger.overrideLogger(['error']);
// No provider can be reached from this proof, whatever the .env holds.
for (const key of Object.keys(process.env)) if (/PAYSTACK|FLUTTERWAVE/i.test(key)) delete process.env[key];
process.env.PAYMENTS_MODE = 'live';
const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, status: error?.getStatus?.() ?? null, message: error?.message }),
  );

function paymentFor(prisma) {
  // Post-commit side effects (escrow sync, notifications) are stubbed: the
  // invariants proved here are attempts, orders, reservations and stock.
  return Object.assign(Object.create(PaymentService.prototype), {
    prisma,
    logger: new Logger('cycle-e-proof'),
    standardOrderFinanceSyncService: { syncPaidOrdersByReferences: async () => undefined },
    customOrderFinanceSyncService: { ensureSettlementForCustomOrderIds: async () => undefined },
    notifyOrderPlacementAfterPayment: async () => undefined,
    notifyCustomOrderPlacementAfterPayment: async () => undefined,
    notifyFinanceAdminsOfStandardPayment: async () => undefined,
    fxRateService: {
      resolveSettlement: async ({ attempt }) => ({
        settlementCurrency: attempt.settlementCurrency ?? 'NGN',
        settlementAmount: attempt.settlementAmount ?? attempt.amount,
        exchangeRateSnapshotId: attempt.exchangeRateSnapshotId ?? null,
      }),
    },
  });
}

function storeFor(prisma) {
  // Optional services stay unset, as the production code guards for them.
  return Object.assign(Object.create(StoreService.prototype), { prisma });
}

function orderServiceFor(prisma) {
  const noop = async () => undefined;
  return new OrderService(
    prisma,
    { create: noop, emitOrderUpdated: noop },
    { initiateRefund: async () => ({ refundId: 'synthetic' }) },
    { releaseShipmentPortion: noop },
    {},
  );
}

async function createUser(prisma, type = 'REGULAR', extra = {}) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id, type, status: 'ACTIVE', isEmailVerified: true,
      username: `u${id.replaceAll('-', '').slice(0, 20)}`,
      email: `${id}@example.invalid`,
      ...extra,
    },
  });
  return id;
}

async function createBrand(prisma) {
  const ownerId = await createUser(prisma, 'BRAND');
  const brandId = randomUUID();
  await prisma.brand.create({
    data: {
      id: brandId, ownerId, name: `Synthetic ${brandId.slice(0, 8)}`,
      contactEmail: 'owner@example.invalid', isStoreOpen: true, verificationStatus: 'APPROVED',
    },
  });
  return { ownerId, brandId };
}

async function createProduct(prisma, brandId, stock, extra = {}) {
  const id = randomUUID();
  await prisma.product.create({
    data: {
      id, brandId, name: `Item ${id.slice(0, 6)}`, price: new Prisma.Decimal('1000.00'),
      currency: 'NGN', isActive: true, publicationStatus: 'PUBLISHED', standardCheckoutEnabled: true,
      trackInventory: true, allowBackorders: false, totalStock: stock, sizes: [], colors: [],
      ...extra,
    },
  });
  return id;
}

async function bag(prisma, userId, productId, quantity = 1, extra = {}) {
  const id = randomUUID();
  await prisma.cartItem.create({ data: { id, userId, productId, quantity, ...extra } });
  return id;
}

/**
 * Production reservation path: drafts from the real cart, products locked and
 * re-read, sellability checked after the lock, variants locked, then the real
 * reserveUnifiedStandardLineInventory per line, all in one transaction with
 * the session and attempt rows, exactly as initializeUnifiedCheckout lays them
 * out (the gateway call is not part of the reservation transaction).
 */
async function reserveCheckout(prisma, buyerId, attemptOverrides = {}) {
  const payment = paymentFor(prisma);
  const drafts = await payment.loadUnifiedStandardLineDrafts(buyerId);
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000);
  const reference = `TH-UC-PROOF-${randomUUID().slice(0, 8)}`;
  const total = drafts.reduce((sum, line) => sum + line.lineTotal, 0);
  return prisma.$transaction(async (tx) => {
    const session = await tx.checkoutSession.create({
      data: {
        buyerId, status: 'PAYMENT_PROCESSING', idempotencyKey: randomUUID(), paymentMethod: 'PAYSTACK',
        currency: 'NGN', subtotal: new Prisma.Decimal(total.toFixed(2)), grandTotal: new Prisma.Decimal(total.toFixed(2)),
        shippingAddressJson: { state: 'Lagos' }, customerName: 'Synthetic Buyer', expiresAt,
      },
    });
    const locked = await lockCheckoutProducts(tx, drafts.map((line) => line.productId));
    const unavailable = drafts.find((line) => !isSellableAfterLock(locked.get(line.productId)));
    if (unavailable) throw new Error(`Product is no longer available: ${unavailable.productName}`);
    await lockCheckoutVariants(tx, drafts.filter((line) => line.reserveInventory && line.variantId).map((line) => line.variantId));
    for (const [index, line] of drafts.entries()) {
      const created = await tx.checkoutSessionLine.create({
        data: {
          checkoutSessionId: session.id, lineType: 'STANDARD_ITEM',
          status: line.reserveInventory ? 'RESERVED' : 'PENDING', lineOrder: index,
          brandId: line.brandId, productId: line.productId, cartItemId: line.cartItemId, quantity: line.quantity,
          unitPrice: new Prisma.Decimal(line.unitPrice.toFixed(2)), lineTotal: new Prisma.Decimal(line.lineTotal.toFixed(2)),
          currency: 'NGN', selectedSize: line.selectedSize, selectedColor: line.selectedColor,
          itemSnapshotJson: { name: line.productName },
        },
      });
      await payment.reserveUnifiedStandardLineInventory(tx, session.id, created.id, line, expiresAt, locked);
    }
    await tx.paymentAttempt.create({
      data: {
        buyerId, subjectType: 'UNIFIED_CHECKOUT', checkoutSessionId: session.id, provider: 'PAYSTACK',
        providerMode: 'live', paymentMethod: 'PAYSTACK', status: 'PROCESSING', reference,
        amount: new Prisma.Decimal(total.toFixed(2)), currency: 'NGN', orderIds: [], expiresAt,
        ...attemptOverrides,
      },
    });
    return { sessionId: session.id, reference };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

const stockOf = async (prisma, productId) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { totalStock: true } })).totalStock;
const reservationStatuses = async (prisma, sessionId) =>
  (await prisma.inventoryReservation.findMany({ where: { checkoutSessionId: sessionId }, select: { status: true } }))
    .map((row) => row.status).sort();

async function inventoryScenarios(prisma, otherPrisma, cases) {
  // E3-LAST-UNIT: two shoppers, one unit, separate connections, overlapped.
  {
    const { brandId } = await createBrand(prisma);
    const productId = await createProduct(prisma, brandId, 1);
    const [alice, bob] = [await createUser(prisma), await createUser(prisma)];
    await bag(prisma, alice, productId);
    await bag(prisma, bob, productId);
    const results = await Promise.all([
      settle(reserveCheckout(prisma, alice)),
      settle(reserveCheckout(otherPrisma, bob)),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1, 'exactly one shopper gets the last unit');
    assert.match(results.find((r) => !r.ok).message, /Only 0 left|Insufficient stock/);
    assert.equal(await stockOf(prisma, productId), 0);
    assert.equal(await prisma.inventoryReservation.count({ where: { productId, status: 'RESERVED' } }), 1);
    assert.equal(await prisma.checkoutSession.count({ where: { buyerId: { in: [alice, bob] } } }), 1, 'loser leaves no session');
    cases.push({ id: 'E3-LAST-UNIT', invariant: 'two shoppers cannot both acquire the final unit', result: '1 reserved, 1 refused, stock 0, loser rolled back' });
  }

  // E3-LAST-UNIT-VARIANT: variant stock is enforced the same way.
  {
    const { brandId } = await createBrand(prisma);
    const productId = await createProduct(prisma, brandId, 3, { sizes: ['M'] });
    const variantId = randomUUID();
    await prisma.productVariant.create({ data: { id: variantId, productId, size: 'M', stock: 1 } });
    const [alice, bob] = [await createUser(prisma), await createUser(prisma)];
    await bag(prisma, alice, productId, 1, { selectedSize: 'M' });
    await bag(prisma, bob, productId, 1, { selectedSize: 'M' });
    const results = await Promise.all([
      settle(reserveCheckout(prisma, alice)),
      settle(reserveCheckout(otherPrisma, bob)),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } });
    assert.equal(variant.stock, 0);
    assert.equal(await stockOf(prisma, productId), 2);
    cases.push({ id: 'E3-LAST-UNIT-VARIANT', invariant: 'variant-level stock cannot be oversold', result: 'variant stock 0, product total 3 -> 2, one refusal' });
  }

  // E3-MULTI-ITEM-ROLLBACK: one short line rolls back every reservation.
  {
    const { brandId } = await createBrand(prisma);
    const plenty = await createProduct(prisma, brandId, 5);
    const scarce = await createProduct(prisma, brandId, 1);
    const buyer = await createUser(prisma);
    await bag(prisma, buyer, plenty, 2);
    await bag(prisma, buyer, scarce, 1);
    await prisma.product.update({ where: { id: scarce }, data: { totalStock: 0 } });
    const result = await settle(reserveCheckout(prisma, buyer));
    assert.equal(result.ok, false);
    assert.equal(await stockOf(prisma, plenty), 5, 'no partial reservation survives');
    assert.equal(await prisma.inventoryReservation.count({ where: { productId: { in: [plenty, scarce] } } }), 0);
    assert.equal(await prisma.checkoutSession.count({ where: { buyerId: buyer } }), 0);
    cases.push({ id: 'E3-MULTI-ITEM-ROLLBACK', invariant: 'a failed multi-item reservation leaves no partial reservation', result: 'stock 5 unchanged, 0 reservations, 0 sessions' });
  }

  // E10-DOUBLE-RELEASE and E10-CONCURRENT-RELEASE.
  {
    const { brandId } = await createBrand(prisma);
    const productId = await createProduct(prisma, brandId, 4);
    const buyer = await createUser(prisma);
    await bag(prisma, buyer, productId, 3);
    const { sessionId, reference } = await reserveCheckout(prisma, buyer);
    assert.equal(await stockOf(prisma, productId), 1);
    await paymentFor(prisma).applyAttemptStatus(reference, buyer, 'EXPIRED', 'verify', {});
    assert.equal(await stockOf(prisma, productId), 4, 'expiry returns the units');
    await Promise.all([
      paymentFor(prisma).releaseUnifiedCheckoutAttempt(reference, '', { reason: 'ATTEMPT_EXPIRED' }),
      paymentFor(otherPrisma).releaseUnifiedCheckoutAttempt(reference, '', { reason: 'ATTEMPT_EXPIRED' }),
      paymentFor(prisma).applyAttemptStatus(reference, '', 'EXPIRED', 'reconcile', {}),
    ]);
    assert.equal(await stockOf(prisma, productId), 4, 'repeated releases never inflate stock');
    assert.deepEqual(await reservationStatuses(prisma, sessionId), ['RELEASED']);
    cases.push({ id: 'E10-DOUBLE-RELEASE', invariant: 'repeated and concurrent release cannot inflate inventory', result: 'stock 4 -> 1 -> 4, then 3 more releases (2 connections): 4' });
  }
}

async function strandedScenarios(prisma, otherPrisma, cases) {
  const past = new Date(Date.now() - 60 * 60 * 1000);
  const { brandId } = await createBrand(prisma);

  async function stranded(stock, quantity, attemptOverrides) {
    const productId = await createProduct(prisma, brandId, stock);
    const buyer = await createUser(prisma);
    await bag(prisma, buyer, productId, quantity);
    const checkout = await reserveCheckout(prisma, buyer, attemptOverrides);
    await prisma.checkoutSession.update({ where: { id: checkout.sessionId }, data: { expiresAt: past } });
    return { ...checkout, productId, buyer };
  }

  // Fault injection: the terminal status committed but the release after it never ran.
  const failed = await stranded(5, 2, {});
  await prisma.paymentAttempt.update({ where: { reference: failed.reference }, data: { status: 'FAILED', expiresAt: past } });
  // Live bank transfer on SIT: nothing ever expires it.
  const bankTransfer = await stranded(5, 1, { provider: 'BANK_TRANSFER', paymentMethod: 'BANK_TRANSFER', status: 'REQUIRES_ACTION', expiresAt: past });
  // Controls that must not be touched.
  const paid = await stranded(5, 1, { status: 'PAID', expiresAt: past });

  // Earlier scenarios' live attempts must not reach the old sweep's provider check.
  await prisma.paymentAttempt.updateMany({
    where: { reference: { notIn: [failed.reference, bankTransfer.reference, paid.reference] } },
    data: { providerMode: 'mock' },
  });
  // The defect: the existing stale sweep does not return either stranded stock.
  const before = await paymentFor(prisma).reconcileStalePaymentAttempts({ olderThanMinutes: 0, limit: 60 }, 'proof')
    .catch((error) => ({ error: String(error?.message ?? error) }));
  assert.equal(await stockOf(prisma, failed.productId), 3, 'stale sweep leaves the failed attempt stranded');
  assert.equal(await stockOf(prisma, bankTransfer.productId), 4, 'stale sweep leaves the bank-transfer attempt stranded');
  assert.ok(before.error || before.skipped.some((entry) => entry.includes('unsupported-gateway')));
  // Created after the old sweep, which expires overdue live Paystack attempts itself.
  const paystackLive = await stranded(5, 1, { status: 'PROCESSING', expiresAt: past });

  const runs = await Promise.all([
    paymentFor(prisma).recoverStrandedCheckoutReservations(),
    paymentFor(otherPrisma).recoverStrandedCheckoutReservations(),
  ]);
  const again = await paymentFor(prisma).recoverStrandedCheckoutReservations();

  assert.equal(await stockOf(prisma, failed.productId), 5, 'failed attempt stock returned once');
  assert.equal(await stockOf(prisma, bankTransfer.productId), 5, 'bank-transfer stock returned once');
  assert.deepEqual(await reservationStatuses(prisma, failed.sessionId), ['RELEASED']);
  assert.equal((await prisma.checkoutSession.findUniqueOrThrow({ where: { id: failed.sessionId } })).status, 'FAILED');
  assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({ where: { reference: bankTransfer.reference } })).status, 'EXPIRED');
  assert.equal((await prisma.checkoutSession.findUniqueOrThrow({ where: { id: bankTransfer.sessionId } })).status, 'EXPIRED');
  assert.equal(await stockOf(prisma, paid.productId), 4, 'a paid checkout keeps its reservation');
  assert.deepEqual(await reservationStatuses(prisma, paid.sessionId), ['RESERVED']);
  assert.equal(await stockOf(prisma, paystackLive.productId), 4, 'live Paystack stays with the provider-verifying sweep');
  assert.equal(again.scanned, 0, 'a repeat run finds nothing');
  for (const run of runs) assert.deepEqual(run.failed, []);
  cases.push({
    id: 'E11-STRANDED-RECOVERY',
    invariant: 'reservations of checkouts that can no longer be paid are returned exactly once',
    result: `before: stale sweep left 2 stranded (stock 3/5 and 4/5); after 2 concurrent recovery runs (released ${runs.reduce((s, r) => s + r.released, 0)}, expired ${runs.reduce((s, r) => s + r.expired, 0)}): both 5/5; paid and live-Paystack untouched; repeat run scanned 0`,
  });
}

async function eligibilityScenarios(prisma, cases) {
  // E5-OWNER-STANDING.
  {
    const { ownerId, brandId } = await createBrand(prisma);
    const productId = await createProduct(prisma, brandId, 5);
    const buyer = await createUser(prisma);
    const newcomer = await createUser(prisma);
    await bag(prisma, buyer, productId);
    const setOwner = (data) => prisma.user.update({ where: { id: ownerId }, data });
    const drafts = () => settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer));
    let lastAdd = null;
    const add = async () => {
      const outcome = await settle(storeFor(prisma).addToCart(newcomer, { productId, quantity: 1 }));
      lastAdd = outcome;
      return prisma.cartItem.count({ where: { userId: newcomer, productId } });
    };

    await setOwner({ status: 'SUSPENDED', adminSuspendedAt: new Date(), adminSuspendedReason: 'Policy violation' });
    const suspended = await drafts();
    assert.equal(suspended.ok, false);
    assert.match(suspended.message, /Store is closed/);
    assert.equal(await add(), 0, 'cannot bag from a suspended owner');

    await setOwner({ status: 'DEACTIVATED', deactivatedAt: new Date(), adminSuspendedAt: null, adminSuspendedReason: null });
    assert.equal((await drafts()).ok, false, 'deactivated owner refused');

    await setOwner({ status: 'SUSPENDED', deactivatedAt: null, adminSuspendedAt: new Date(), adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON });
    assert.equal((await drafts()).ok, true, 'a login lockout does not stop sales');
    assert.equal(await add(), 1, `a login lockout does not stop bagging (${lastAdd?.message})`);

    await setOwner({ status: 'ACTIVE', adminSuspendedAt: null, adminSuspendedReason: null });
    assert.equal((await drafts()).ok, true);
    cases.push({ id: 'E5-OWNER-STANDING', invariant: 'no new purchase from a suspended or deactivated owner; login lockout exempt (DD-1 rule)', result: 'suspended: checkout 400 + bag refused; deactivated: 400; lockout: allowed; active: allowed' });
  }

  // E5-COLLECTION-WITHDRAWN.
  {
    const { ownerId, brandId } = await createBrand(prisma);
    const inCollection = await createProduct(prisma, brandId, 5);
    const standalone = await createProduct(prisma, brandId, 5);
    const collectionId = randomUUID();
    await prisma.storeCollection.create({ data: { id: collectionId, ownerId, status: 'PUBLISHED', isAvailableInStore: true } });
    await prisma.storeCollectionProduct.create({ data: { id: randomUUID(), collectionId, productId: inCollection } });
    const buyer = await createUser(prisma);
    await bag(prisma, buyer, inCollection);
    assert.equal((await settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer))).ok, true);
    await prisma.storeCollection.update({ where: { id: collectionId }, data: { isAvailableInStore: false } });
    const withdrawn = await settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer));
    assert.equal(withdrawn.ok, false);
    assert.match(withdrawn.message, /no longer available/);
    await prisma.cartItem.deleteMany({ where: { userId: buyer } });
    await bag(prisma, buyer, standalone);
    assert.equal((await settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer))).ok, true);
    await prisma.product.update({ where: { id: standalone }, data: { publicationStatus: 'IN_REVIEW' } });
    assert.equal((await settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer))).ok, false, 'isActive left true but IN_REVIEW');
    cases.push({ id: 'E5-COLLECTION-WITHDRAWN', invariant: 'checkout sells only what add-to-bag would accept now', result: 'withdrawn collection 400; collection-less product allowed; IN_REVIEW with isActive=true 400' });
  }
}

async function transitionScenarios(prisma, otherPrisma, cases) {
  const { ownerId, brandId } = await createBrand(prisma);
  const buyer = await createUser(prisma);
  const order = async (status, extra = {}) => {
    const id = randomUUID();
    await prisma.order.create({
      data: {
        id, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status,
        totalAmount: new Prisma.Decimal('1000.00'), paymentStatus: 'PAID', currency: 'NGN', ...extra,
      },
    });
    return id;
  };

  // E8-CONFIRM-VS-RETURN: the brand's return lands between the buyer's read and write.
  for (const variant of ['fixed', 'control']) {
    const orderId = await order('DELIVERED', { deliveredAt: new Date() });
    const interleaved = new Proxy(prisma, {
      get(target, key) {
        if (key !== 'order') return target[key];
        return new Proxy(target.order, {
          get(orders, method) {
            if (method !== 'findFirst') return orders[method];
            return async (args) => {
              const snapshot = await orders.findFirst(args);
              await otherPrisma.order.updateMany({ where: { id: orderId, status: 'DELIVERED' }, data: { status: 'RETURNED' } });
              return snapshot;
            };
          },
        });
      },
    });
    if (variant === 'fixed') {
      const result = await settle(storeFor(interleaved).confirmOrderDelivery(buyer, orderId));
      assert.equal(result.ok, false);
      assert.equal(result.status, 409);
      const final = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      assert.equal(final.status, 'RETURNED');
      assert.equal(final.buyerConfirmedDeliveryAt, null);
    } else {
      // The pre-fix statement (unconditional update by id) under the same interleaving.
      await interleaved.order.findFirst({ where: { id: orderId } });
      await prisma.order.update({ where: { id: orderId }, data: { status: 'DELIVERED', buyerConfirmedDeliveryAt: new Date() } });
      assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status, 'DELIVERED');
    }
  }
  cases.push({ id: 'E8-CONFIRM-VS-RETURN', invariant: 'a stale buyer confirmation cannot reverse a brand return', result: 'fixed: 409, status stays RETURNED; control (pre-fix statement, same interleaving): overwritten to DELIVERED' });

  // E8-DOUBLE-CONFIRM: two confirmations race on separate connections.
  {
    const orderId = await order('SHIPPED');
    const results = await Promise.all([
      settle(storeFor(prisma).confirmOrderDelivery(buyer, orderId)),
      settle(storeFor(otherPrisma).confirmOrderDelivery(buyer, orderId)),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1, 'one confirmation wins');
    assert.ok(results.some((r) => !r.ok && [409].includes(r.status)));
    cases.push({ id: 'E8-DOUBLE-CONFIRM', invariant: 'concurrent confirmations apply once', result: '1 confirmed, 1 409' });
  }

  // E9-CANCEL-VS-SHIP: admin SLA cancel vs brand ship, production services.
  {
    let cancelWins = 0;
    let shipWins = 0;
    for (let round = 0; round < 5; round += 1) {
      const orderId = await order('PROCESSING');
      const [cancel, ship] = await Promise.all([
        settle(orderServiceFor(prisma).cancelOverdueOrderByAdmin(orderId, 'admin-proof')),
        settle(orderServiceFor(otherPrisma).updateStatus(ownerId, orderId, 'SHIPPED', ownerId)),
      ]);
      const final = (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status;
      const cancelled = cancel.ok && cancel.value?.data?.cancelled === true;
      assert.ok(['CANCELLED', 'SHIPPED'].includes(final));
      assert.equal(cancelled && ship.ok, false, 'never both');
      if (final === 'CANCELLED') { assert.equal(ship.ok, false); cancelWins += 1; }
      else { assert.equal(cancelled, false); shipWins += 1; }
    }
    cases.push({ id: 'E9-CANCEL-VS-SHIP', invariant: 'cancellation and fulfilment cannot both apply', result: `5 overlapped rounds: cancel won ${cancelWins}, ship won ${shipWins}, never both` });
  }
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

/** Intercepts the first read of `method` on prisma.order and runs `between` after it. */
function interleaveOrderRead(prisma, method, between) {
  let fired = false;
  return new Proxy(prisma, {
    get(target, key) {
      if (key !== 'order') return target[key];
      return new Proxy(target.order, {
        get(orders, name) {
          if (name !== method || fired) return orders[name];
          return async (args) => {
            fired = true;
            const snapshot = await orders[name](args);
            await between();
            return snapshot;
          };
        },
      });
    },
  });
}

async function odE1Scenarios(prisma, cases) {
  // OD-E1 (owner decision, 3 December): a login lockout must not stop commerce;
  // admin suspension and deactivation still do. Real lockout service, real SQL.
  const { ownerId, brandId } = await createBrand(prisma);
  const productId = await createProduct(prisma, brandId, 5, { thumbnail: 'https://cdn.example/item.webp' });
  const buyer = await createUser(prisma);
  await bag(prisma, buyer, productId);
  const queue = new CustomOrderQueueService(prisma, {}, {}, {});
  const lockout = new LoginLockoutService(prisma);
  const surfaces = async () => {
    const brandSql = Prisma.sql`SELECT 1 AS ok FROM "Brand" b WHERE ${eligibleBrandSql()} AND b."_id" = ${brandId}::uuid`;
    return {
      storedFlag: (await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { marketEligibleBase: true } })).marketEligibleBase,
      marketQuery: (await prisma.product.count({ where: { id: productId, ...eligibleProductWhere() } })) === 1,
      brandSearchSql: (await prisma.$queryRaw(brandSql)).length === 1,
      customIntake: (await settle(queue.assertIntakeForBrands(buyer, [brandId]))).ok,
      queueSafety: (await queue.capacity(prisma, brandId, new Date())).safetyAllowed,
      standardCheckout: (await settle(paymentFor(prisma).loadUnifiedStandardLineDrafts(buyer))).ok,
    };
  };
  const allEqual = (state, expected, label) => {
    for (const [key, value] of Object.entries(state)) assert.equal(value, expected, `${label}: ${key}`);
  };
  const results = {};
  allEqual((results.active = await surfaces()), true, 'active owner');

  // Real failed-login policy until it suspends the owner.
  let outcome;
  for (let i = 0; i < 20; i += 1) {
    const state = await prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
    outcome = await lockout.registerFailedPasswordAttempt(state);
    if (outcome.suspended) break;
  }
  assert.equal(outcome.suspended, true, 'the lockout still suspends the account');
  const locked = await prisma.user.findUniqueOrThrow({ where: { id: ownerId } });
  assert.equal(locked.status, 'SUSPENDED');
  assert.equal(locked.adminSuspendedReason, LOGIN_LOCKOUT_SUSPENSION_REASON);
  assert.equal(lockout.isAutoLockoutSuspension?.(locked.adminSuspendedReason) ?? true, true);
  allEqual((results.lockout = await surfaces()), true, 'login lockout');

  // Existing order continuity while locked out.
  const orderId = randomUUID();
  await prisma.order.create({ data: { id: orderId, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status: 'PROCESSING', totalAmount: new Prisma.Decimal('1000.00'), paymentStatus: 'PAID', currency: 'NGN' } });
  const shipped = await settle(orderServiceFor(prisma).updateStatus(ownerId, orderId, 'SHIPPED', ownerId));
  assert.equal(shipped.ok, true, `ship during lockout: ${shipped.message}`);
  const confirmed = await settle(storeFor(prisma).confirmOrderDelivery(buyer, orderId));
  assert.equal(confirmed.ok, true, `buyer confirmation during lockout: ${confirmed.message}`);

  // Admin converts the lockout into a suspension (reason only changes).
  await prisma.user.update({ where: { id: ownerId }, data: { adminSuspendedReason: adminSuspensionReason('Fraud review') } });
  allEqual((results.adminSuspended = await surfaces()), false, 'admin suspension');
  await prisma.user.update({ where: { id: ownerId }, data: { adminSuspendedReason: adminSuspensionReason(`${LOGIN_LOCKOUT_SUSPENSION_REASON} (typed by an admin)`) } });
  allEqual((results.adminTextLookingLikeLockout = await surfaces()), false, 'admin text that looks like a lockout');
  await prisma.user.update({ where: { id: ownerId }, data: { status: 'DEACTIVATED', deactivatedAt: new Date(), adminSuspendedReason: null, adminSuspendedAt: null } });
  allEqual((results.deactivated = await surfaces()), false, 'deactivated');
  // Lockout again, then the password-reset reactivation (Cycle C).
  await prisma.user.update({ where: { id: ownerId }, data: { status: 'SUSPENDED', deactivatedAt: null, adminSuspendedAt: new Date(), adminSuspendedReason: LOGIN_LOCKOUT_SUSPENSION_REASON } });
  await prisma.user.update({ where: { id: ownerId }, data: lockout.getPasswordResetClearData(true) });
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: ownerId } })).status, 'ACTIVE');
  allEqual((results.afterReset = await surfaces()), true, 'after password reset');
  cases.push({
    id: 'ODE1-OWNER-STANDING',
    invariant: 'a login lockout does not stop Market listing, search, custom intake, queue work, checkout or existing orders; admin suspension and deactivation do; the lockout itself still suspends sign-in',
    result: `surfaces [storedFlag, marketQuery, brandSearchSql, customIntake, queueSafety, standardCheckout]: active all open; lockout (real policy, ${outcome.attempts} failures) all open + ship and buyer confirmation succeed; admin suspension all closed; admin text looking like a lockout all closed; deactivated all closed; after reset all open`,
  });
}

async function cancelShipScenarios(prisma, otherPrisma, cases) {
  // Cycle E 6.2: both outcomes of admin SLA cancel vs brand ship, forced in order.
  const { ownerId, brandId } = await createBrand(prisma);
  const buyer = await createUser(prisma);
  const productId = await createProduct(prisma, brandId, 3);
  const order = async () => {
    const id = randomUUID();
    await prisma.order.create({ data: { id, brandId, buyerId: buyer, customerName: 'Synthetic Buyer', items: [], status: 'PROCESSING', totalAmount: new Prisma.Decimal('1000.00'), paymentStatus: 'PAID', currency: 'NGN' } });
    return id;
  };
  const final = async (id) => (await prisma.order.findUniqueOrThrow({ where: { id } })).status;
  const rows = [];
  const run = async (label, fn, expectStatus, expectRefunds) => {
    const refunds = [];
    const id = await order();
    const outcome = await fn(id, refunds);
    const status = await final(id);
    assert.equal(status, expectStatus, `${label}: final status`);
    assert.deepEqual(refunds, expectRefunds ? [id] : [], `${label}: refunds`);
    // Fulfilment and cancellation stay closed afterwards.
    const lateShip = await settle(orderServiceWithRefunds(prisma, refunds).updateStatus(ownerId, id, 'SHIPPED', ownerId));
    const lateCancel = await settle(orderServiceWithRefunds(prisma, refunds).cancelOverdueOrderByAdmin(id, 'admin-proof'));
    if (status === 'CANCELLED') assert.equal(lateShip.ok, false, `${label}: cancelled order cannot ship`);
    assert.equal(lateCancel.ok && lateCancel.value?.data?.cancelled === true, false, `${label}: no second cancellation`);
    assert.deepEqual(refunds, expectRefunds ? [id] : [], `${label}: still one refund at most`);
    rows.push(`${label}: ${outcome} -> ${status}, refunds ${refunds.length}`);
  };

  await run('cancel then ship', async (id, refunds) => {
    const cancel = await orderServiceWithRefunds(prisma, refunds).cancelOverdueOrderByAdmin(id, 'admin-proof');
    const ship = await settle(orderServiceWithRefunds(prisma, refunds).updateStatus(ownerId, id, 'SHIPPED', ownerId));
    assert.equal(cancel.data.cancelled, true);
    assert.equal(ship.ok, false);
    return `cancel ok, ship ${ship.status}`;
  }, 'CANCELLED', true);

  await run('ship then cancel', async (id, refunds) => {
    await orderServiceWithRefunds(prisma, refunds).updateStatus(ownerId, id, 'SHIPPED', ownerId);
    const cancel = await settle(orderServiceWithRefunds(prisma, refunds).cancelOverdueOrderByAdmin(id, 'admin-proof'));
    assert.equal(cancel.ok, false);
    return `ship ok, cancel ${cancel.status}`;
  }, 'SHIPPED', false);

  await run('ship reads, cancel commits, ship writes', async (id, refunds) => {
    const interleaved = interleaveOrderRead(prisma, 'findFirst', async () => {
      const cancel = await orderServiceWithRefunds(otherPrisma, refunds).cancelOverdueOrderByAdmin(id, 'admin-proof');
      assert.equal(cancel.data.cancelled, true);
    });
    const ship = await settle(orderServiceWithRefunds(interleaved, refunds).updateStatus(ownerId, id, 'SHIPPED', ownerId));
    assert.equal(ship.ok, false);
    assert.equal(ship.status, 409);
    return 'cancel committed between, ship 409';
  }, 'CANCELLED', true);

  await run('cancel reads, ship commits, cancel writes', async (id, refunds) => {
    const interleaved = interleaveOrderRead(prisma, 'findUnique', async () => {
      await orderServiceWithRefunds(otherPrisma, refunds).updateStatus(ownerId, id, 'SHIPPED', ownerId);
    });
    const cancel = await orderServiceWithRefunds(interleaved, refunds).cancelOverdueOrderByAdmin(id, 'admin-proof');
    assert.equal(cancel.data.cancelled, false);
    return 'ship committed between, cancel lost its compare-and-swap (cancelled=false)';
  }, 'SHIPPED', false);

  assert.equal(await stockOf(prisma, productId), 3, 'neither outcome changes inventory');
  cases.push({
    id: 'E9-CANCEL-VS-SHIP-ORDERED',
    invariant: 'both race outcomes are safe: exactly one transition, refund only when cancelled, no later fulfilment or second cancellation, no inventory effect',
    result: rows.join('; ') + '; stock unchanged 3/3',
  });
}

async function recoveryScenarios(prisma, otherPrisma, cases) {
  // Cycle E 6.3: interruption, payment confirmation racing recovery.
  const past = new Date(Date.now() - 60 * 60 * 1000);
  const { brandId } = await createBrand(prisma);
  async function stranded(attemptOverrides) {
    const productId = await createProduct(prisma, brandId, 5);
    const buyer = await createUser(prisma);
    await bag(prisma, buyer, productId, 1);
    const checkout = await reserveCheckout(prisma, buyer, attemptOverrides);
    await prisma.checkoutSession.update({ where: { id: checkout.sessionId }, data: { expiresAt: past } });
    return { ...checkout, productId, buyer };
  }
  const bankTransfer = { provider: 'BANK_TRANSFER', paymentMethod: 'BANK_TRANSFER', status: 'REQUIRES_ACTION', expiresAt: past };
  const orderCount = (sessionId) => prisma.order.count({ where: { unifiedCheckoutSessionId: sessionId } });
  const rows = [];

  // Crash inside a run: the release throws for this row; the next run completes it.
  {
    const s = await stranded({});
    await prisma.paymentAttempt.update({ where: { reference: s.reference }, data: { status: 'FAILED', expiresAt: past } });
    const crashing = paymentFor(prisma);
    crashing.releaseUnifiedCheckoutAttempt = async () => { throw new Error('simulated crash'); };
    const first = await crashing.recoverStrandedCheckoutReservations();
    assert.ok(first.failed.some((f) => f.reference === s.reference));
    assert.equal(await stockOf(prisma, s.productId), 4, 'crashed run returned nothing');
    const second = await paymentFor(prisma).recoverStrandedCheckoutReservations();
    assert.equal(await stockOf(prisma, s.productId), 5, 'next run returns it once');
    const third = await paymentFor(prisma).recoverStrandedCheckoutReservations();
    assert.equal(third.scanned, 0);
    assert.equal(await stockOf(prisma, s.productId), 5);
    rows.push(`crash mid-run: stock 4 -> 5 on the next run (released ${second.released}), third run scanned 0`);
  }
  // Process died between the EXPIRED commit and the release.
  {
    const s = await stranded(bankTransfer);
    await prisma.paymentAttempt.update({ where: { reference: s.reference }, data: { status: 'EXPIRED' } });
    const run = await paymentFor(prisma).recoverStrandedCheckoutReservations();
    assert.equal(await stockOf(prisma, s.productId), 5);
    assert.deepEqual(await reservationStatuses(prisma, s.sessionId), ['RELEASED']);
    rows.push(`expired but never released: released on the next run (${run.released})`);
  }
  // Confirmation first, then recovery.
  {
    const s = await stranded(bankTransfer);
    await paymentFor(prisma).applyAttemptStatus(s.reference, '', 'PAID', 'webhook');
    const run = await paymentFor(prisma).recoverStrandedCheckoutReservations();
    const orders = await orderCount(s.sessionId);
    const reservations = await reservationStatuses(prisma, s.sessionId);
    assert.equal(await stockOf(prisma, s.productId), 4, 'paid checkout keeps its stock');
    assert.ok(!reservations.includes('RELEASED'), 'recovery never releases a paid checkout');
    rows.push(`confirm then recover: orders ${orders}, reservations ${reservations.join('/')}, stock 4, recovery scanned ${run.scanned}`);
  }
  // Recovery first, then a late confirmation.
  {
    const s = await stranded(bankTransfer);
    await paymentFor(prisma).recoverStrandedCheckoutReservations();
    assert.equal(await stockOf(prisma, s.productId), 5);
    await paymentFor(prisma).applyAttemptStatus(s.reference, '', 'PAID', 'webhook');
    const attempt = await prisma.paymentAttempt.findUniqueOrThrow({ where: { reference: s.reference } });
    assert.equal(await orderCount(s.sessionId), 0, 'released stock is never sold by a late confirmation');
    assert.equal(await stockOf(prisma, s.productId), 5, 'no second restoration');
    rows.push(`recover then late confirm: attempt stays ${attempt.status}, no order, stock 5 (late-capture record is Cycle B REV-05)`);
  }
  // Concurrent confirmation and recovery, two connections, five rounds.
  {
    let paidWins = 0;
    let recoveryWins = 0;
    for (let round = 0; round < 5; round += 1) {
      const s = await stranded(bankTransfer);
      await Promise.all([
        settle(paymentFor(prisma).applyAttemptStatus(s.reference, '', 'PAID', 'webhook')),
        settle(paymentFor(otherPrisma).recoverStrandedCheckoutReservations()),
      ]);
      const attempt = await prisma.paymentAttempt.findUniqueOrThrow({ where: { reference: s.reference } });
      const stock = await stockOf(prisma, s.productId);
      const reservations = await reservationStatuses(prisma, s.sessionId);
      if (attempt.status === 'PAID') {
        assert.equal(stock, 4);
        assert.ok(!reservations.includes('RELEASED'));
        paidWins += 1;
      } else {
        assert.equal(attempt.status, 'EXPIRED');
        assert.equal(stock, 5);
        assert.deepEqual(reservations, ['RELEASED']);
        assert.equal(await orderCount(s.sessionId), 0);
        recoveryWins += 1;
      }
    }
    rows.push(`5 concurrent rounds: payment won ${paidWins}, recovery won ${recoveryWins}, never both`);
  }
  cases.push({
    id: 'E11-RECOVERY-EDGES',
    invariant: 'recovery survives interruption, returns stock once, never releases a paid checkout, and a payment racing it resolves to exactly one outcome',
    result: rows.join('; '),
  });
}

async function ijScenarios(prisma, otherPrisma, cases) {
  const { productStockVersion, lockProductInventory, replaceProductVariants } = require('../src/store/product-stock-concurrency');
  const { assertBrandPermissionInTransaction, lockBrandMemberForRevocation } = require('../src/brands/permissions/brand-permission-tx');
  const { ownerId, brandId } = await createBrand(prisma);
  const productId = await createProduct(prisma, brandId, 3, { sizes: ['M'] });
  const variantId = randomUUID();
  await prisma.productVariant.create({ data: { id: variantId, productId, size: 'M', stock: 3 } });
  const original = await prisma.product.findUnique({ where: { id: productId }, include: { variants: true } });
  const expected = productStockVersion(original);
  const buyer = await createUser(prisma);
  await bag(prisma, buyer, productId, 1, { selectedSize: 'M' });
  await reserveCheckout(otherPrisma, buyer);
  await assert.rejects(prisma.$transaction(tx => lockProductInventory(tx, productId, expected)), /Stock changed/);
  const reserved = await prisma.inventoryReservation.findFirstOrThrow({ where: { productId, status: 'RESERVED' } });
  await prisma.$transaction(async tx => {
    const snapshot = await tx.product.findUnique({ where: { id: productId }, include: { variants: true } });
    await lockProductInventory(tx, productId, productStockVersion(snapshot));
    await replaceProductVariants(tx, productId, [{ size: 'M', stock: 2 }]);
  });
  assert.equal((await prisma.inventoryReservation.findUniqueOrThrow({ where: { id: reserved.id } })).productVariantId, variantId);
  await assert.rejects(prisma.$transaction(tx => replaceProductVariants(tx, productId, [])), /buyer is checking out/);
  await assert.rejects(prisma.productVariant.update({ where: { id: variantId }, data: { stock: -1 } }));
  cases.push({ id: 'I02-STOCK-EDIT', invariant: 'stale editor cannot overwrite a real reservation, variant identity is retained, reserved variant removal and negative stock are refused', result: 'PASS' });
  const staff = await createUser(prisma);
  const member = await prisma.brandMember.create({ data: { brandId, userId: staff, role: 'CATALOG_MANAGER' } });
  await prisma.brandPermissionGrant.create({ data: { id: randomUUID(), brandMemberId: member.id, permissionCode: 'orders.update' } });
  let release;
  let ready;
  const held = new Promise(resolve => { ready = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  const revoke = prisma.$transaction(async tx => {
    await lockBrandMemberForRevocation(tx, member.id);
    await tx.brandPermissionGrant.deleteMany({ where: { brandMemberId: member.id } });
    ready();
    await barrier;
  }, { timeout: 15000 });
  await held;
  let pid;
  const action = otherPrisma.$transaction(async tx => {
    pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);
    await assertBrandPermissionInTransaction(tx, staff, brandId, 'orders.update');
  }, { timeout: 15000 });
  const actionOutcome = settle(action);
  let blocked = false;
  try {
    for (let i = 0; i < 100; i += 1) {
      if (pid) {
        const rows = await prisma.$queryRaw`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${pid}`;
        if (rows[0]?.wait_event_type === 'Lock') { blocked = true; break; }
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally { release(); }
  await revoke;
  assert.equal(blocked, true, 'protected action must actually wait on the revocation row lock');
  const outcome = await actionOutcome;
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /permission/);
  await prisma.$transaction(tx => assertBrandPermissionInTransaction(tx, ownerId, brandId, 'orders.update'));
  cases.push({ id: 'I08-REVOKE-BARRIER', invariant: 'revocation owns the member lock while a second connection waits; after revoke commits, stale staff action is denied and owner remains authorized', result: 'PASS' });
}

async function migrate(testUrl, database) {
  const code = await new Promise((resolve, reject) => {
    let diagnostics = '';
    const child = spawn(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: testUrl, THREADLY_PRISMA_SKIP_SEED: 'true' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => { diagnostics = (diagnostics + chunk.toString()).slice(-16000); });
    child.once('error', reject);
    child.once('close', (exit) => {
      if (exit !== 0)
        console.error(`Migration for ${database} exited ${exit}:\n` +
          diagnostics.replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]'));
      resolve(exit);
    });
  });
  assert.equal(code, 0, 'fresh schema migration must pass');
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  const database = `aru_cycle_e_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = {
    checkedAt: new Date().toISOString(),
    database: 'ephemeral aru_cycle_e_<uuid> on loopback PostgreSQL, dropped afterwards',
    passed: false,
    cleanupPassed: false,
    cases: [],
  };
  let prisma;
  let otherPrisma;
  let created = false;
  await admin.connect();
  try {
    evidence.postgresVersion = (await admin.query('SHOW server_version')).rows[0].server_version;
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString(), database);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    otherPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    const [{ name }] = await prisma.$queryRaw`SELECT current_database() AS name`;
    assert.match(name, /^aru_cycle_e_[a-f0-9]{32}$/);
    await inventoryScenarios(prisma, otherPrisma, evidence.cases);
    await strandedScenarios(prisma, otherPrisma, evidence.cases);
    await eligibilityScenarios(prisma, evidence.cases);
    await transitionScenarios(prisma, otherPrisma, evidence.cases);
    await odE1Scenarios(prisma, evidence.cases);
    await cancelShipScenarios(prisma, otherPrisma, evidence.cases);
    await recoveryScenarios(prisma, otherPrisma, evidence.cases);
    await ijScenarios(prisma, otherPrisma, evidence.cases);
    evidence.passed = true;
  } catch (error) {
    evidence.error = String(error?.stack ?? error).replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]');
    process.exitCode = 1;
  } finally {
    await prisma?.$disconnect().catch(() => {});
    await otherPrisma?.$disconnect().catch(() => {});
    if (created) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => admin.query(`DROP DATABASE IF EXISTS "${database}"`));
      const left = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
      evidence.cleanupPassed = left.rowCount === 0;
    }
    await admin.end();
    const out = argValue('--out');
    if (out) await fs.writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify({ passed: evidence.passed, cleanupPassed: evidence.cleanupPassed, cases: evidence.cases.length, error: evidence.error?.split('\n')[0] }, null, 2));
  }
}

main();
