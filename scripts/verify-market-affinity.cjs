// Proves WP11b taste profiles against real PostgreSQL. Uses a new
// loopback-only database built from the full migration history and drops it
// afterwards; never touches an app database.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
require('dotenv').config({ quiet: true, ...(process.env.DOTENV_PATH ? { path: process.env.DOTENV_PATH } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');
const { Prisma, PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { MarketIntelligenceService } = require('../src/market/intelligence/market-intelligence.service');
const { marketAffinityLockSql, MARKET_AFFINITY_WATERMARK_KEY } = require('../src/market/intelligence/market-affinity.sql');
const { marketRetentionSteps } = require('../src/market/intelligence/market-intelligence.sql');
const { readPipelinePersonalState } = require('../src/market/pipeline/market-pipeline.personal');
const { marketProductSourceSql } = require('../src/market/catalog/market-product-source.sql');
const { FeedPreferencesService } = require('../src/users/feed-preferences.service');

const R2 = { MARKET_PERSONAL_V1: 'true', MARKET_RAW_SIGNAL_RETENTION_HOURS: '720' };
const R1 = {};
const HOUR = 3600_000;
const ago = (ms) => new Date(Date.now() - ms);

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
      code === 0 ? resolve() : reject(new Error('migrate deploy failed\n' + output.slice(-2000))),
    );
  });
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Requires a loopback PostgreSQL connection',
  );
  const database = 'aru_market_affinity_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_affinity_[a-f0-9]{32}$/.test(database));
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = '/' + database;
  const admin = new Client({ connectionString: adminUrl.toString() });
  let created = false;
  let prisma;
  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push(name);
    console.log('ok -', name);
  };
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + database + '"');
    created = true;
    await migrate(testUrl.toString());
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: testUrl.toString() }) });

    const makeUser = async (profile) => {
      const id = randomUUID();
      await prisma.user.create({
        data: { id, username: 'u-' + id.slice(0, 8), email: id + '@example.invalid', status: 'ACTIVE' },
      });
      if (profile)
        await prisma.userProfile.create({
          data: { userId: id, firstName: 'Test', lastName: 'Shopper', ...profile },
        });
      return id;
    };
    const adult = { marketPersonalization: true, marketAdultConfirmedAt: new Date() };
    const makeBrand = async () => {
      const ownerId = await makeUser(null);
      const id = randomUUID();
      await prisma.brand.create({ data: { id, name: 'Brand ' + id.slice(0, 6), ownerId, isStoreOpen: true } });
      return { id, ownerId };
    };
    const categoryId = randomUUID();
    await prisma.collectionCategory.create({ data: { id: categoryId, slug: 'cat-' + categoryId.slice(0, 8), name: 'Cat' } });
    const makeProduct = async (brandId, withCategory = false) => {
      const id = randomUUID();
      await prisma.product.create({
        data: {
          id,
          brandId,
          name: 'Piece ' + id.slice(0, 6),
          price: '15000.00',
          isActive: true,
          publicationStatus: 'PUBLISHED',
          totalStock: 5,
          thumbnail: 'fixtures/' + id + '.jpg',
          ...(withCategory ? { categoryId } : {}),
        },
      });
      return id;
    };
    const open = (userId, productId, createdAt) =>
      prisma.userFeedSignal.create({
        data: { userId, targetType: 'PRODUCT', targetId: productId, signalType: 'OPEN', createdAt },
      });

    const brandA = await makeBrand();
    const brandB = await makeBrand();
    const brandC = await makeBrand();
    const a1 = await makeProduct(brandA.id, true);
    const a2 = await makeProduct(brandA.id);
    const b1 = await makeProduct(brandB.id);
    const c1 = await makeProduct(brandC.id);

    // S1: eligible, with every kind of activity.
    const s1 = await makeUser(adult);
    const day = ago(24 * HOUR);
    await open(s1, a1, day);
    await open(s1, a1, new Date(day.getTime() + 60_000));
    await open(s1, a1, new Date(day.getTime() + 120_000));
    await open(s1, a2, day);
    await prisma.wishlistItem.create({ data: { id: randomUUID(), userId: s1, productId: b1, createdAt: ago(48 * HOUR) } });
    await prisma.cartItem.create({ data: { id: randomUUID(), userId: s1, productId: b1, createdAt: ago(48 * HOUR) } });
    await prisma.follow.create({ data: { id: randomUUID(), followerId: s1, followingId: brandC.ownerId, createdAt: ago(10 * 24 * HOUR) } });
    const orderId = randomUUID();
    await prisma.order.create({
      data: {
        id: orderId,
        brandId: brandA.id,
        buyerId: s1,
        customerName: 'Test',
        items: [],
        totalAmount: '15000.00',
        paymentStatus: 'PAID',
        paidAt: ago(72 * HOUR),
      },
    });
    await prisma.orderItem.create({
      data: { orderId, productId: a1, brandId: brandA.id, unitPrice: '15000.00', totalPrice: '15000.00' },
    });

    // S2: never confirmed 18+, holding an old profile row.
    const s2 = await makeUser({ marketPersonalization: true, marketAdultConfirmedAt: null });
    await open(s2, a1, day);
    await prisma.$executeRaw`INSERT INTO user_market_affinity ("userId","sourceWindowStart","sourceWindowEnd","expiresAt","updatedAt")
      VALUES (${s2}::uuid,statement_timestamp()-interval '1 day',statement_timestamp()-interval '1 second',statement_timestamp()+interval '90 days',statement_timestamp())`;
    // S3: chose "Don't personalise".
    const s3 = await makeUser({ marketPersonalization: false, marketAdultConfirmedAt: new Date() });
    await open(s3, a1, day);
    // S4: Market reset between an old and a new view.
    const s4 = await makeUser(adult);
    await open(s4, a2, ago(48 * HOUR));
    await prisma.personalizationReset.create({ data: { userId: s4, resetAt: ago(24 * HOUR), resetType: 'MARKET' } });
    await open(s4, c1, ago(12 * HOUR));

    const service = new MarketIntelligenceService(prisma);
    const first = await service.refreshAffinity();

    await check('one run builds eligible profiles and removes an ineligible one', async () => {
      assert.equal(first.status, 'completed');
      assert.equal(first.rows, 2, JSON.stringify(first));
      assert.equal(first.removed, 1, JSON.stringify(first));
    });

    const profile = await prisma.userMarketAffinity.findUnique({ where: { userId: s1 } });
    await check('the profile passes the table shape rules and ranks brands by decayed weight', async () => {
      assert.ok(profile, 'S1 profile written');
      const brands = profile.brands;
      assert.deepEqual(
        brands.map((entry) => entry.id),
        [brandA.id, brandB.id, brandC.id],
      );
      assert.equal(brands[0].w, 1);
      assert.ok(brands.every((entry) => entry.w > 0 && entry.w <= 1));
      assert.deepEqual(profile.categories.map((entry) => entry.id), [categoryId]);
      assert.deepEqual(profile.dimensions, []);
      assert.equal(profile.sourceCompleteness, 'PARTIAL');
      assert.ok(profile.expiresAt.getTime() - profile.computedAt.getTime() > 89 * 24 * HOUR);
    });

    await check('repeat opens of one product on one day count once; hard actions are counted', async () => {
      assert.equal(profile.recentOpens, 2);
      // wishlist + cart + paid order line + follow
      assert.equal(profile.hardActions, 4);
      assert.equal(profile.recentHardActions, 3, 'the 10-day-old follow is outside the 7-day window');
      assert.ok(!profile.recentBrands.some((entry) => entry.id === brandC.id));
    });

    await check('no profile for a shopper without 18+ confirmation or who opted out', async () => {
      assert.equal(await prisma.userMarketAffinity.count({ where: { userId: { in: [s2, s3] } } }), 0);
    });

    await check('activity before a Market reset is ignored', async () => {
      const reset = await prisma.userMarketAffinity.findUnique({ where: { userId: s4 } });
      assert.deepEqual(reset.brands.map((entry) => entry.id), [brandC.id]);
      assert.ok(reset.sourceWindowStart.getTime() > ago(25 * HOUR).getTime());
    });

    await check('the progress marker is stored and a quiet second run writes nothing', async () => {
      const marker = await prisma.systemConfig.findUnique({ where: { key: MARKET_AFFINITY_WATERMARK_KEY } });
      assert.ok(marker && JSON.parse(marker.value).id);
      const second = await service.refreshAffinity();
      assert.deepEqual(second, { status: 'completed', rows: 0, removed: 0 });
    });

    await check('personal sections are offered only in R2 to a qualified shopper', async () => {
      assert.deepEqual(await readPipelinePersonalState(prisma, { userId: s1 }, R1), {
        retentionHours: 24,
        personalEnabled: false,
        regionalEnabled: false,
      });
      assert.deepEqual(await readPipelinePersonalState(prisma, { userId: s1 }, R2), {
        retentionHours: 720,
        personalEnabled: true,
        personalViewerId: s1,
        regionalEnabled: false,
      });
      for (const viewer of [s2, s3])
        assert.equal((await readPipelinePersonalState(prisma, { userId: viewer }, R2)).personalEnabled, false);
    });

    const ids = async (input) => {
      const rows = await prisma.$queryRaw(
        Prisma.sql`SELECT p."_id" AS id FROM "Product" p WHERE ${marketProductSourceSql(input, new Date())} ORDER BY p."_id"`,
      );
      return rows.map((row) => row.id).sort();
    };
    await check('"Picked for you" matches liked brands and leaves out what was bought', async () => {
      assert.deepEqual(await ids({ kind: 'affinity', viewerId: s1 }), [a2, b1, c1].sort());
      assert.deepEqual(await ids({ kind: 'affinity', viewerId: s2 }), []);
    });

    await check('"Still thinking about these" hides views from before a reset and bought items', async () => {
      assert.deepEqual(await ids({ kind: 'recently_viewed', viewerId: s4 }), [c1]);
      assert.deepEqual(await ids({ kind: 'recently_viewed', viewerId: s1 }), [a2]);
      assert.deepEqual(await ids({ kind: 'followed_brands', viewerId: s1 }), [c1]);
    });

    await check('a reset waits for a running profile build, then removes the profile', async () => {
      const preferences = new FeedPreferencesService(prisma);
      let release;
      const held = new Promise((resolve) => (release = resolve));
      let locked;
      const isLocked = new Promise((resolve) => (locked = resolve));
      const build = prisma.$transaction(async (tx) => {
        await tx.$queryRaw(marketAffinityLockSql([s1]));
        locked();
        await held;
      }, { timeout: 15_000 });
      await isLocked;
      let done = false;
      const reset = preferences.resetFeedPreferences(s1, { resetType: 'MARKET' }).then((value) => {
        done = true;
        return value;
      });
      await new Promise((resolve) => setTimeout(resolve, 700));
      assert.equal(done, false, 'reset must wait for the build');
      release();
      await build;
      const value = await reset;
      assert.equal(value.resetPolicy.derivedProfileDeleted, true);
      assert.equal(await prisma.userMarketAffinity.count({ where: { userId: s1 } }), 0);
      // The next build sees the reset and keeps the pre-reset activity out.
      // Activity must settle for two minutes before the job reads it, so date
      // the reset ten minutes back and add one view after it.
      await prisma.$executeRaw`UPDATE system_config SET value='{}' WHERE key=${MARKET_AFFINITY_WATERMARK_KEY}`;
      await prisma.personalizationReset.updateMany({ where: { userId: s1 }, data: { resetAt: ago(10 * 60_000) } });
      const nothingYet = await service.refreshAffinity();
      assert.equal(await prisma.userMarketAffinity.count({ where: { userId: s1 } }), 0, JSON.stringify(nothingYet));
      await open(s1, c1, ago(3 * 60_000));
      await service.refreshAffinity();
      const rebuilt = await prisma.userMarketAffinity.findUnique({ where: { userId: s1 } });
      assert.deepEqual(rebuilt.brands.map((entry) => entry.id), [brandC.id]);
    });

    await check('the R2 sweep removes expired profiles and shoppers who opted out', async () => {
      await prisma.$executeRaw`UPDATE user_market_affinity SET "sourceWindowStart"=statement_timestamp()-interval '40 days',
        "sourceWindowEnd"=statement_timestamp()-interval '35 days',"recentWindowStart"=statement_timestamp()-interval '36 days',
        "recentWindowEnd"=statement_timestamp()-interval '35 days',"computedAt"=statement_timestamp()-interval '35 days',
        "expiresAt"=statement_timestamp()-interval '1 second' WHERE "userId"=${s4}::uuid`;
      await prisma.userProfile.update({ where: { userId: s1 }, data: { marketPersonalization: false } });
      for (const step of marketRetentionSteps('affinity', ago(720 * HOUR), 'R2')) await prisma.$executeRaw(step.delete);
      assert.equal(await prisma.userMarketAffinity.count({ where: { userId: { in: [s1, s4] } } }), 0);
    });

    console.log(`\n${results.length} checks passed`);
  } finally {
    if (prisma) await prisma.$disconnect();
    if (created) await admin.query('DROP DATABASE "' + database + '" WITH (FORCE)');
    await admin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
