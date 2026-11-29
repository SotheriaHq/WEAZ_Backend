// Proves WP12 "Popular in your state" against real PostgreSQL. Uses a new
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
const { MARKET_REGIONAL_REBUILT_KEY } = require('../src/market/intelligence/market-regional.sql');
const { readPipelinePersonalState } = require('../src/market/pipeline/market-pipeline.personal');
const { marketProductSourceSql } = require('../src/market/catalog/market-product-source.sql');

const R2 = { MARKET_PERSONAL_V1: 'true', MARKET_RAW_SIGNAL_RETENTION_HOURS: '720' };
const R2_REGIONAL = { ...R2, MARKET_REGIONAL_V1: 'true' };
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
  const database = 'aru_market_regional_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_regional_[a-f0-9]{32}$/.test(database));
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
    const shopper = (state, extra = {}) =>
      makeUser({ marketRegionalOptIn: true, marketAdultConfirmedAt: new Date(), state, ...extra });
    const makeBrand = async (ownerId) => {
      const owner = ownerId ?? (await makeUser(null));
      const id = randomUUID();
      await prisma.brand.create({ data: { id, name: 'Brand ' + id.slice(0, 6), ownerId: owner, isStoreOpen: true } });
      return { id, ownerId: owner };
    };
    const makeProduct = async (brandId) => {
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
        },
      });
      return id;
    };
    const open = (userId, productId, createdAt = ago(24 * HOUR)) =>
      prisma.userFeedSignal.create({
        data: { userId, targetType: 'PRODUCT', targetId: productId, signalType: 'OPEN', createdAt },
      });

    const brandA = await makeBrand();
    const p1 = await makeProduct(brandA.id);
    const p2 = await makeProduct(brandA.id);
    // A Lagos shopper who also owns a brand: their activity on their own
    // product is left out, on other brands' products it counts.
    const owner = await shopper('lagos');
    const brandO = await makeBrand(owner);
    const p3 = await makeProduct(brandO.id);

    // 20 Lagos shoppers (spelled three ways) open P1; the owner opens P1 too.
    const lagos = [];
    for (let i = 0; i < 20; i += 1)
      lagos.push(await shopper(i === 0 ? '  Lagos ' : i % 2 ? 'lagos' : 'LAGOS'));
    for (const id of lagos) await open(id, p1);
    await open(owner, p1);
    // Repeat opens on one day count once.
    await open(lagos[0], p1, new Date(ago(24 * HOUR).getTime() + 60_000));
    // Two Lagos shoppers save P2: stored, but below the 3-shopper serving bar.
    for (const id of lagos.slice(0, 2))
      await prisma.wishlistItem.create({ data: { id: randomUUID(), userId: id, productId: p2 } });
    // Only the owner touches P3.
    await prisma.cartItem.create({ data: { id: randomUUID(), userId: owner, productId: p3 } });
    // Shoppers who must not count: not opted in, no 18+ confirmation.
    const notOptedIn = await makeUser({ marketRegionalOptIn: false, marketAdultConfirmedAt: new Date(), state: 'lagos' });
    const noAdult = await makeUser({ marketRegionalOptIn: true, marketAdultConfirmedAt: null, state: 'lagos' });
    for (const id of [notOptedIn, noAdult]) await open(id, p2);
    // 19 Abuja shoppers: one short of the floor.
    for (let i = 0; i < 19; i += 1) await open(await shopper('Abuja'), p1);
    // Activity older than 28 days is out of the window.
    const late = await shopper('Kano');
    for (let i = 0; i < 25; i += 1) await open(await shopper('Kano'), p1, ago(29 * 24 * HOUR));
    await open(late, p1);

    const service = new MarketIntelligenceService(prisma);
    const first = await service.refreshRegional();
    const rows = await prisma.marketItemFeaturesRegional.findMany({ orderBy: [{ state: 'asc' }, { intent28d: 'desc' }] });

    await check('one run builds only states with at least 20 engaged shoppers', async () => {
      assert.equal(first.status, 'completed', JSON.stringify(first));
      assert.equal(first.states, 1, JSON.stringify(first));
      assert.deepEqual([...new Set(rows.map((row) => row.state))], ['lagos']);
    });

    await check('declared states are stored in one form whatever the spelling', async () => {
      assert.ok(rows.every((row) => row.state === 'lagos'));
    });

    await check('counts distinct shoppers, once per product per day, without the owner on their own item', async () => {
      const one = rows.find((row) => row.productId === p1);
      assert.equal(one.actors28d, 21);
      assert.equal(one.coverage.actors28d.completeness, 'COMPLETE');
      assert.equal(one.coverage.intent28d.reason, 'SOURCE_COMPLETE');
      const two = rows.find((row) => row.productId === p2);
      assert.equal(two.actors28d, 2, 'shoppers who did not opt in or confirm 18+ are not counted');
      assert.equal(rows.some((row) => row.productId === p3), false);
      assert.equal(first.rows, 2);
    });

    const ids = async (input) => {
      const found = await prisma.$queryRaw(
        Prisma.sql`SELECT p."_id" AS id FROM "Product" p WHERE ${marketProductSourceSql(input, new Date())} ORDER BY p."_id"`,
      );
      return found.map((row) => row.id);
    };
    await check('the section serves only products with at least 3 shoppers behind them', async () => {
      assert.deepEqual(await ids({ kind: 'regional', state: 'lagos' }), [p1]);
      assert.deepEqual(await ids({ kind: 'regional', state: 'abuja' }), []);
      assert.throws(() => marketProductSourceSql({ kind: 'regional', state: ' Lagos' }, new Date()), RangeError);
    });

    await check('a second run within the hour does nothing', async () => {
      const second = await service.refreshRegional();
      assert.deepEqual(second, { status: 'skipped', rows: 0, reason: 'NOT_DUE' });
      const marker = await prisma.systemConfig.findUnique({ where: { key: MARKET_REGIONAL_REBUILT_KEY } });
      assert.ok(Number.isFinite(Date.parse(JSON.parse(marker.value).at)));
    });

    await check('the viewer gets the regional section only with the flag, the opt-in and a state', async () => {
      // Personalisation is on by default, so the same 18+ shopper also gets
      // personal sections; regional needs its own flag and opt-in.
      assert.deepEqual(await readPipelinePersonalState(prisma, { userId: lagos[0] }, R2), {
        retentionHours: 720,
        personalEnabled: true,
        personalViewerId: lagos[0],
        regionalEnabled: false,
      });
      assert.deepEqual(await readPipelinePersonalState(prisma, { userId: lagos[0] }, R2_REGIONAL), {
        retentionHours: 720,
        personalEnabled: true,
        personalViewerId: lagos[0],
        regionalEnabled: true,
        regionalState: 'lagos',
        regionalStateLabel: 'Lagos',
      });
      for (const viewer of [notOptedIn, noAdult])
        assert.equal((await readPipelinePersonalState(prisma, { userId: viewer }, R2_REGIONAL)).regionalEnabled, false);
      // The flag without R2 never switches it on.
      assert.equal(
        (await readPipelinePersonalState(prisma, { userId: lagos[0] }, { MARKET_REGIONAL_V1: 'true' })).regionalEnabled,
        false,
      );
    });

    await check('rows from a stopped rebuild are not served after 6 hours', async () => {
      await prisma.$executeRaw`UPDATE market_item_features_regional SET "computedAt"=statement_timestamp()-interval '7 hours'`;
      assert.deepEqual(await ids({ kind: 'regional', state: 'lagos' }), []);
    });

    await check('a state that falls below the floor loses every row on the next run', async () => {
      await prisma.userProfile.updateMany({ where: { userId: { in: lagos.slice(0, 2) } }, data: { marketRegionalOptIn: false } });
      await prisma.$executeRaw`UPDATE system_config SET value=${JSON.stringify({ at: ago(2 * HOUR).toISOString() })} WHERE key=${MARKET_REGIONAL_REBUILT_KEY}`;
      const third = await service.refreshRegional();
      assert.equal(third.status, 'completed', JSON.stringify(third));
      assert.equal(third.states, 0);
      assert.equal(third.removed, 2);
      assert.equal(await prisma.marketItemFeaturesRegional.count(), 0);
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
