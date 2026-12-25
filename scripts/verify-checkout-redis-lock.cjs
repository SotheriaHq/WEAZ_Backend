const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const stub = process.argv.includes('--redis-stub');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');

for (const key of Object.keys(process.env)) if (/PAYSTACK|FLUTTERWAVE/i.test(key)) delete process.env[key];
Object.assign(process.env, { PAYMENTS_MODE: 'mock', PAYSTACK_DEPLOYMENT: 'test', ALLOW_PAYMENT_SIMULATION: 'true' });

const { Logger } = require('@nestjs/common');
const { Client } = require('pg');
const { Prisma, PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PaymentService } = require('../src/payment/payment.service');
const { StoreService } = require('../src/store/store.service');
const { FxRateService } = require('../src/payment/fx-rate.service');
const { paymentUnifiedInitLockKey } = require('../src/common/runtime/payment-runtime.keys');

Logger.overrideLogger(['error']);

const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, status: error?.getStatus?.() ?? null, message: String(error?.message ?? error) }),
  );

function stubRedis() {
  const store = new Map();
  const live = (key) => {
    const hit = store.get(key);
    if (hit && hit.until <= Date.now()) store.delete(key);
    return store.get(key);
  };
  return {
    async set(key, value, _nx, _px, ttl) {
      if (live(key)) return null;
      store.set(key, { value, until: Date.now() + ttl });
      return 'OK';
    },
    async get(key) { return live(key)?.value ?? null; },
    async pttl(key) { const hit = live(key); return hit ? hit.until - Date.now() : -2; },
    async eval(_script, _n, key, token) {
      if (live(key)?.value === token) { store.delete(key); return 1; }
      return 0;
    },
    async del(key) { return store.delete(key) ? 1 : 0; },
    async quit() {},
  };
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
      code === 0
        ? resolve()
        : reject(new Error('migrate deploy failed\n' + output.slice(-2000).replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]'))),
    );
  });
}

function paymentFor(prisma, redisProvider) {
  return Object.assign(Object.create(PaymentService.prototype), {
    prisma,
    logger: new Logger('checkout-redis-lock-proof'),
    webhookEventsQueue: { getRedisClient: redisProvider },
    fxRateService: new FxRateService(prisma),
  });
}

function gated(prisma) {
  let release;
  let entered;
  const enteredPromise = new Promise((resolve) => (entered = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  let fired = false;
  const client = new Proxy(prisma, {
    get(target, key) {
      if (key !== 'checkoutSession') return target[key];
      return new Proxy(target.checkoutSession, {
        get(sessions, method) {
          if (method !== 'findFirst' || fired) return sessions[method];
          return async (args) => {
            fired = true;
            entered();
            await gate;
            return sessions.findFirst(args);
          };
        },
      });
    },
  });
  return { client, entered: enteredPromise, release: () => release() };
}

async function enteredOrFailed(hold, first) {
  const early = first.then((r) => {
    throw new Error('first initialization ended before the gated read: ' + JSON.stringify(r));
  });
  await Promise.race([hold.entered, early]);
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost', '127.0.0.1', '[::1]'].includes(source.hostname), 'Loopback database required');
  let redis;
  if (stub) {
    redis = stubRedis();
  } else {
    const redisUrl = new URL(process.env.REDIS_URL || '');
    assert(['localhost', '127.0.0.1', '[::1]'].includes(redisUrl.hostname), 'Loopback Redis required (REDIS_URL)');
    const IORedis = require('ioredis');
    redis = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
    await redis.connect();
    assert.equal(await redis.ping(), 'PONG');
  }
  const database = `aru_checkout_lock_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = {
    redis: stub ? 'IN-PROCESS STUB (not Redis evidence)' : 'real Redis',
    cases: [],
    passed: false,
    cleanupPassed: false,
  };
  const keys = new Set();
  let a;
  let b;
  let created = false;
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString());
    a = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    b = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });
    const provider = async () => redis;

    const user = async (type = 'REGULAR') => {
      const id = randomUUID();
      await a.user.create({ data: { id, type, status: 'ACTIVE', isEmailVerified: true, username: `u${id.replaceAll('-', '').slice(0, 20)}`, email: `${id}@example.invalid` } });
      return id;
    };
    const ownerId = await user('BRAND');
    const brandId = randomUUID();
    await a.brand.create({ data: { id: brandId, ownerId, name: 'Synthetic lock brand', contactEmail: 'owner@example.invalid', isStoreOpen: true, verificationStatus: 'APPROVED' } });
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
      customerName: 'Synthetic Shopper',
      email: 'shopper@example.invalid',
      paymentMethod: 'BANK_TRANSFER',
      paymentData: {
        phone: '+2348000000000',
        consentAccepted: true,
        billingSameAsShipping: true,
        senderName: 'Synthetic',
        senderPhone: '+2348000000000',
        senderBankName: 'Synthetic Bank',
        transferPurpose: 'Checkout lock proof',
      },
      shippingAddress: { state: 'Lagos', city: 'Ikeja', line1: '1 Test Road' },
      contactInfo: { phone: '+2348000000000' },
      idempotencyKey: key,
    });
    const stock = async (id) => (await a.product.findUniqueOrThrow({ where: { id } })).totalStock;
    const sessions = (buyerId) => a.checkoutSession.count({ where: { buyerId } });
    const reserved = async (buyerId) =>
      (await a.inventoryReservation.aggregate({ where: { status: 'RESERVED', checkoutSession: { buyerId } }, _sum: { quantity: true } }))._sum.quantity ?? 0;


    {
      const productId = await product(53);
      const buyer = await user();
      const other = await user();
      const cartId = randomUUID();
      const selected = randomUUID();
      await a.product.update({ where: { id: productId }, data: { sizes: ['M','L'], colors: ['Black','Blue'], thumbnail: 'https://example.invalid/cart-fixture.jpg' } });
      await a.productVariant.createMany({ data: [
        { id: selected, productId, size: 'M', color: 'Black', stock: 3 },
        { id: randomUUID(), productId, size: 'L', color: 'Blue', stock: 50 },
      ] });
      await a.cartItem.create({ data: { id: cartId, userId: buyer, productId, selectedSize: 'M', selectedColor: 'Black', quantity: 3 } });
      const store = new StoreService(a, {}, {}, {});
      let view = await store.getCart(buyer);
      assert.equal(view.items.length, 1);
      assert.equal(view.items[0].maxQuantity, 3);
      assert.equal(view.items[0].quantity, 3);
      await b.$transaction(async tx => {
        await tx.productVariant.update({ where: { id: selected }, data: { stock: 1 } });
        await tx.product.update({ where: { id: productId }, data: { totalStock: 51 } });
      });
      view = await store.getCart(buyer);
      assert.equal(view.items.length, 1);
      assert.equal(view.items[0].maxQuantity, 1);
      assert.equal(view.items[0].quantity, 3);
      assert.equal((await store.getCart(other)).items.length, 0);
      const denied = await settle(store.updateCartItem(buyer, cartId, { quantity: 2 }));
      assert.equal(denied.ok, false);
      assert.equal(denied.status, 400);
      assert.equal((await a.cartItem.findUniqueOrThrow({ where: { id: cartId } })).quantity, 3);
      view = await store.updateCartItem(buyer, cartId, { quantity: 1 });
      assert.equal(view.items[0].quantity, 1);
      assert.equal(view.items[0].maxQuantity, 1);
      // Exact SKU drops all the way to zero while a sibling remains stocked.
      await b.$transaction(async tx => {
        await tx.productVariant.update({ where: { id: selected }, data: { stock: 0 } });
        await tx.product.update({ where: { id: productId }, data: { totalStock: 50 } });
      });
      view = await store.getCart(buyer);
      assert.equal(view.items.length, 1);
      assert.equal(view.items[0].maxQuantity, 0);
      assert.equal(view.items[0].quantity, 1);
      assert.equal((await a.cartItem.findUniqueOrThrow({ where: { id: cartId } })).quantity, 1);
      assert.equal((await store.getCart(other)).items.length, 0);
      assert(!(await settle(store.updateCartItem(buyer, cartId, { quantity: 1 }))).ok);
      keys.add(paymentUnifiedInitLockKey(buyer));
      const blocked = await settle(paymentFor(a, provider).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      assert.equal(blocked.ok, false); assert.match(blocked.message, /Insufficient stock/);
      assert.equal(await sessions(buyer), 0); assert.equal(await reserved(buyer), 0);
      await b.product.update({ where: { id: productId }, data: { allowBackorders: true } });
      assert.equal((await store.getCart(buyer)).items[0].maxQuantity, 99);
      await b.product.update({ where: { id: productId }, data: { allowBackorders: false, trackInventory: false } });
      assert.equal((await store.getCart(buyer)).items[0].maxQuantity, 99);
      assert.equal((await a.cartItem.findUniqueOrThrow({ where: { id: cartId } })).quantity, 1);
      // A removed variant is a stale selection, even if inventory is untracked.
      await b.productVariant.delete({ where: { id: selected } });
      view = await store.getCart(buyer);
      assert.equal(view.items.length, 1); assert.equal(view.items[0].maxQuantity, 0);
      assert(!(await settle(store.updateCartItem(buyer, cartId, { quantity: 1 }))).ok);
      assert(!(await settle(store.removeFromCart(other, cartId))).ok);
      assert.equal((await store.removeFromCart(buyer, cartId)).items.length, 0);
      assert.equal(await a.cartItem.findUnique({ where: { id: cartId } }), null);

      const noVariants=await product(1);
      const noVariantCart=randomUUID();
      await a.product.update({where:{id:noVariants},data:{thumbnail:'https://example.invalid/cart-fixture.jpg'}});
      await a.cartItem.create({data:{id:noVariantCart,userId:buyer,productId:noVariants,quantity:1}});
      await b.product.update({where:{id:noVariants},data:{totalStock:0}});
      view=await store.getCart(buyer);
      assert.equal(view.items.length,1); assert.equal(view.items[0].maxQuantity,0);
      assert.equal((await a.cartItem.findUniqueOrThrow({where:{id:noVariantCart}})).quantity,1);
      assert.equal((await store.removeFromCart(buyer,noVariantCart)).items.length,0);

      // Revoked/private product must not render even if retained in an old cart.
      const revoked=await product(1);
      const revokedCart=randomUUID();
      await a.product.update({where:{id:revoked},data:{thumbnail:'https://example.invalid/cart-fixture.jpg'}});
      await a.cartItem.create({data:{id:revokedCart,userId:buyer,productId:revoked,quantity:1}});
      await b.product.update({where:{id:revoked},data:{publicationStatus:'DRAFT'}});
      assert.equal((await store.getCart(buyer)).items.length,0);
      assert.equal(await a.cartItem.findUnique({where:{id:revokedCart}}),null);
      assert.equal(await reserved(buyer), 0);
      assert.equal(await sessions(buyer), 0);
      evidence.cases.push({ id: 'CART-EXACT-VARIANT-PROJECTION', result: 'committed SKU shrink 3→1→0 retains buyer quantity until explicit update/removal; sibling stock ignored; owner isolation; checkout denied at zero; removed variant and depleted total preserved; unpublished excluded; no reservation or checkout' });
    }
    {
      const productId = await product(5);
      const buyer = await shopper(productId, 2);
      const lockKey = paymentUnifiedInitLockKey(buyer);
      const hold = gated(a);
      const first = settle(paymentFor(hold.client, provider).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      await enteredOrFailed(hold, first);
      assert.ok(await redis.get(lockKey), 'lock key present while the first call runs');
      const ttl = await redis.pttl(lockKey);
      assert.ok(ttl > 0 && ttl <= 120000, `lock carries a TTL (${ttl} ms)`);
      const second = await settle(paymentFor(b, provider).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      assert.equal(second.ok, false);
      assert.equal(second.status, 409, second.message);
      assert.match(second.message, /already in progress/);
      hold.release();
      const done = await first;
      assert.equal(done.ok, true, done.message);
      assert.equal(await redis.get(lockKey), null, 'lock released after completion');
      assert.equal(await sessions(buyer), 1);
      assert.equal(await reserved(buyer), 2);
      assert.equal(await stock(productId), 3);
      evidence.cases.push({ id: 'LOCK-HELD-REFUSES-SECOND', result: `second initialization 409 while the first holds the lock (TTL ${ttl} ms); lock released after; 1 session, 2 reserved, stock 5 -> 3` });
    }

    for (const sameKey of [true, false]) {
      let refused = 0;
      let serialized = 0;
      for (let round = 0; round < 5; round += 1) {
        const productId = await product(5);
        const buyer = await shopper(productId, 2);
        const key = `k-${randomUUID()}`;
        const results = await Promise.all([
          settle(paymentFor(a, provider).initializeUnifiedCheckout(dto(key), buyer)),
          settle(paymentFor(b, provider).initializeUnifiedCheckout(dto(sameKey ? key : `k-${randomUUID()}`), buyer)),
        ]);
        const ok = results.filter((r) => r.ok);
        assert.ok(ok.length >= 1, 'at least one initialization succeeds');
        for (const r of results) if (!r.ok) { assert.equal(r.status, 409, r.message); refused += 1; }
        if (ok.length === 2) {
          serialized += 1;
          if (sameKey) assert.equal(ok[0].value.reference, ok[1].value.reference, 'same key replays the same attempt');
        }
        const count = await sessions(buyer);
        if (sameKey) assert.equal(count, 1, 'one session per idempotency key');
        assert.equal(await reserved(buyer), 2 * count, 'each session reserved exactly its lines');
        assert.equal(await stock(productId), 5 - 2 * count, 'stock moved only by committed reservations');
        assert.equal(await redis.get(paymentUnifiedInitLockKey(buyer)), null, 'lock released');
      }
      evidence.cases.push({
        id: sameKey ? 'CONCURRENT-SAME-KEY' : 'CONCURRENT-DIFFERENT-KEYS',
        result: `5 rounds on two connections: refused 409 ${refused}, serialized ${serialized}; reservations always equal sessions x lines; lock always released` +
          (sameKey ? '; one session per key' : '; a serialized second key opens its own session (active-session reuse is Cycle B B02-01)'),
      });
    }

    {
      const productId = await product(5);
      const buyer = await shopper(productId, 1);
      const lockKey = paymentUnifiedInitLockKey(buyer);
      const hold = gated(a);
      const first = settle(paymentFor(hold.client, provider).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      await enteredOrFailed(hold, first);
      await redis.del(lockKey);
      assert.equal(await redis.set(lockKey, 'foreign-holder', 'NX', 'PX', 30000), 'OK');
      hold.release();
      assert.equal((await first).ok, true);
      assert.equal(await redis.get(lockKey), 'foreign-holder', 'owner-checked release leaves another holder in place');
      const blocked = await settle(paymentFor(b, provider).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      assert.equal(blocked.status, 409);
      await redis.del(lockKey);
      evidence.cases.push({ id: 'OWNER-CHECKED-RELEASE', result: 'release after a TTL takeover leaves the new holder; its lock refuses a new initialization (409)' });
    }

    {
      const productId = await product(5);
      const buyer = await shopper(productId, 1);
      const down = await settle(paymentFor(a, async () => { throw new Error('ECONNREFUSED'); }).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      assert.equal(down.ok, false);
      assert.equal(down.status, 500);
      const broken = await settle(paymentFor(a, async () => ({ set: async () => { throw new Error('READONLY'); } })).initializeUnifiedCheckout(dto(`k-${randomUUID()}`), buyer));
      assert.equal(broken.status, 500);
      assert.equal(await sessions(buyer), 0);
      assert.equal(await stock(productId), 5);
      evidence.cases.push({ id: 'REDIS-DOWN-FAILS-CLOSED', result: 'client unavailable and SET failure both 500; no session, stock untouched' });
    }
    evidence.passed = true;
  } catch (error) {
    evidence.error = String(error?.stack ?? error)
      .replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]')
      .replace(/rediss?:\/\/\S+/g, '[redis-url-redacted]');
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
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.passed || !evidence.cleanupPassed) process.exitCode = 1;
  }
}

main();
