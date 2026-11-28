// Proves curated Market placements (WP10f) against real PostgreSQL. Uses a new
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
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { AdminFeaturedService } = require('../src/admin/featured/admin-featured.service');
const { FeaturedAutoRemovalService } = require('../src/admin/featured/featured-auto-removal.service');
const { HOME_FEATURED_PLACEMENT } = require('../src/admin/featured/featured-placements');

const req = { headers: {}, ip: '127.0.0.1', socket: {} };
const notifications = { create: async () => ({}), createEvents: async () => [] };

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

async function rejectsWith(promise, text) {
  try {
    await promise;
  } catch (error) {
    assert.ok(String(error?.message).includes(text), `expected "${text}", got: ${error?.message}`);
    return;
  }
  assert.fail(`expected "${text}", but the call succeeded`);
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['postgres:', 'postgresql:'].includes(source.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Requires a loopback PostgreSQL connection',
  );
  const database = 'aru_featured_placements_' + randomUUID().replaceAll('-', '');
  assert(/^aru_featured_placements_[a-f0-9]{32}$/.test(database));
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

    const actorId = randomUUID();
    await prisma.user.create({
      data: { id: actorId, username: 'placement-admin-' + actorId.slice(0, 8), email: actorId + '@example.invalid' },
    });
    const makeBrand = async () => {
      const ownerId = randomUUID();
      const brandId = randomUUID();
      await prisma.user.create({
        data: { id: ownerId, username: 'owner-' + ownerId.slice(0, 8), email: ownerId + '@example.invalid', status: 'ACTIVE' },
      });
      await prisma.brand.create({ data: { id: brandId, name: 'Brand ' + brandId.slice(0, 6), ownerId, isStoreOpen: true } });
      return brandId;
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

    const service = new AdminFeaturedService(prisma, notifications, undefined);
    const autoRemoval = new FeaturedAutoRemovalService(prisma, notifications);
    const brandA = await makeBrand();
    const brandB = await makeBrand();
    const productsA = [];
    for (let i = 0; i < 6; i += 1) productsA.push(await makeProduct(brandA));
    const productB = await makeProduct(brandB);
    const feature = (entityId, extra = {}) =>
      service.featureItem({ entityType: 'PRODUCT', entityId, ...extra }, actorId, req);
    const active = (placementKey) =>
      prisma.featuredItem.findMany({
        where: { placementKey, isActive: true },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      });

    await check('six concurrent curated picks get distinct, gap-free positions (advisory lock under the pg adapter)', async () => {
      const outcomes = await Promise.allSettled(
        productsA.map((id) => feature(id, { placementKey: 'STYLE_PICKS', durationDays: 14 })),
      );
      const failed = outcomes.filter((o) => o.status === 'rejected');
      assert.equal(failed.length, 0, failed.map((o) => o.reason?.message).join('; '));
      const rows = await active('STYLE_PICKS');
      assert.deepEqual(
        rows.map((row) => row.position),
        [0, 1, 2, 3, 4, 5],
      );
    });

    await check('curated picks leave the home flag, brand count and brand quota untouched', async () => {
      const brand = await prisma.brand.findUnique({ where: { id: brandA } });
      assert.equal(brand.featuredCount, 0);
      const flagged = await prisma.product.count({ where: { id: { in: productsA }, isFeatured: true } });
      assert.equal(flagged, 0);
      // Brand A already holds six curated picks; the one-per-brand home quota still admits it.
      const home = await feature(productsA[0]);
      assert.equal(home.placementKey, HOME_FEATURED_PLACEMENT);
      const product = await prisma.product.findUnique({ where: { id: productsA[0] } });
      assert.equal(product.isFeatured, true);
    });

    await check('the home quota still holds one item per brand', async () => {
      await rejectsWith(feature(productsA[1]), 'Brand already has 1');
    });

    await check('the same product cannot be picked twice into one curated section', async () => {
      await rejectsWith(feature(productsA[2], { placementKey: 'STYLE_PICKS' }), 'already');
    });

    await check('home featuring refuses a custom duration and curated refuses unknown keys', async () => {
      await rejectsWith(feature(productB, { durationDays: 3 }), 'always run 7 days');
      await rejectsWith(feature(productB, { placementKey: 'NOT_A_SECTION' }), 'Unknown placement');
    });

    await check('reordering moves one row, and admin order follows position', async () => {
      const rows = await active('STYLE_PICKS');
      const last = rows.at(-1);
      await service.updatePosition(last.id, 0, actorId, req);
      await service.updatePosition(rows[0].id, 9, actorId, req);
      const listed = await service.listActive('STYLE_PICKS');
      const ids = (listed.items ?? listed).map((item) => item.id);
      assert.equal(ids[0], last.id);
      assert.equal(ids.at(-1), rows[0].id);
      const audit = await prisma.adminAuditLog.count({
        where: { targetId: last.id, action: 'ADMIN_FEATURED_REORDER' },
      });
      assert.equal(audit, 1, 'one reorder entry');
    });

    await check('a reorder racing a removal never revives or moves the removed row', async () => {
      const [row] = await active('STYLE_PICKS');
      const outcomes = await Promise.allSettled([
        service.remove(row.id, actorId, req),
        service.updatePosition(row.id, 7, actorId, req),
      ]);
      assert.equal(outcomes[0].status, 'fulfilled', outcomes[0].reason?.message);
      const after = await prisma.featuredItem.findUnique({ where: { id: row.id } });
      assert.equal(after.isActive, false);
      if (outcomes[1].status === 'rejected')
        assert.match(outcomes[1].reason.message, /no longer active/);
    });

    await check('reordering refuses home items', async () => {
      const [home] = await active(HOME_FEATURED_PLACEMENT);
      await rejectsWith(service.updatePosition(home.id, 1, actorId, req), 'Home featured items have no order');
    });

    await check('placements report home and curated counts separately', async () => {
      const placements = await service.listPlacements();
      const home = placements.find((p) => p.placementKey === HOME_FEATURED_PLACEMENT);
      const picks = placements.find((p) => p.placementKey === 'STYLE_PICKS');
      assert.equal(home.activeCount, 1);
      assert.equal(picks.activeCount, 5);
      assert.equal(picks.sectionKey, 'style-picks-of-the-week');
    });

    await check('auto-removal pulls every placement, penalises only for the home row', async () => {
      await autoRemoval.onProductDeactivated(productsA[0], 'DELETED');
      const left = await prisma.featuredItem.count({ where: { entityId: productsA[0], isActive: true } });
      assert.equal(left, 0);
      const brand = await prisma.brand.findUnique({ where: { id: brandA } });
      assert.ok(brand.featuredPenaltyUntil > new Date(), 'home row pulled → penalty');

      await feature(productB, { placementKey: 'STYLE_PICKS' });
      await autoRemoval.onProductDeactivated(productB, 'DELETED');
      const brandBAfter = await prisma.brand.findUnique({ where: { id: brandB } });
      assert.equal(brandBAfter.featuredPenaltyUntil, null, 'curated-only pull → no penalty');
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
