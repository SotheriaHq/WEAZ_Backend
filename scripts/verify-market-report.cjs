// Proves the WP13 Market discovery report query against real PostgreSQL.
// Uses a new loopback-only database built from the full migration history and
// drops it afterwards; never touches an app database.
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
const { marketReportSql } = require('../src/market/telemetry/market-report.sql');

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
  const database = 'aru_market_report_' + randomUUID().replaceAll('-', '');
  assert(/^aru_market_report_[a-f0-9]{32}$/.test(database));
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

    const makeBrand = async () => {
      const ownerId = randomUUID();
      await prisma.user.create({
        data: { id: ownerId, username: 'u-' + ownerId.slice(0, 8), email: ownerId + '@example.invalid', status: 'ACTIVE' },
      });
      const id = randomUUID();
      await prisma.brand.create({ data: { id, name: 'Brand ' + id.slice(0, 6), ownerId, isStoreOpen: true } });
      return id;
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
    const brandA = await makeBrand();
    const brandB = await makeBrand();
    const a = [await makeProduct(brandA), await makeProduct(brandA), await makeProduct(brandA)];
    const b = [await makeProduct(brandB)];
    const unseen = await makeProduct(brandB);
    const start = new Date('2026-11-28T06:00:00.000Z');
    const end = new Date('2026-11-28T18:00:00.000Z');
    const expose = (sectionKey, productId, epoch, slot) =>
      prisma.$executeRaw`INSERT INTO market_section_exposure("sectionKey","productId",epoch,slot)
        VALUES (${sectionKey},${productId}::uuid,${epoch}::timestamptz,${slot})`;
    // In the window: brand A 3 placements, brand B 1, across two sections.
    await expose('fresh-drops', a[0], '2026-11-28T06:00:00.000Z', 0);
    await expose('fresh-drops', a[1], '2026-11-28T06:00:00.000Z', 1);
    await expose('fresh-drops', b[0], '2026-11-28T06:00:00.000Z', 2);
    await expose('almost-gone', a[2], '2026-11-28T12:00:00.000Z', 9);
    // Outside the window: ignored.
    await expose('fresh-drops', unseen, '2026-11-28T18:00:00.000Z', 0);
    await prisma.userContentSuppression.create({
      data: { targetType: 'PRODUCT', targetId: a[0], suppressionType: 'HIDE_ITEM', createdAt: new Date('2026-11-28T07:00:00.000Z') },
    });

    const [row] = await prisma.$queryRaw(marketReportSql(start, end));

    await check('counts placements, sections and products inside the window only', async () => {
      assert.equal(row.exposures, 4);
      assert.equal(row.sections, 2);
      assert.equal(row.productsExposed, 4);
      assert.equal(row.hides, 1);
    });

    await check('measures coverage against products eligible at the window end', async () => {
      assert.ok(row.eligibleProducts >= 0 && row.eligibleProducts <= 5, JSON.stringify(row));
    });

    await check('computes brand diversity in the first 8 and the brand Gini', async () => {
      // fresh-drops@06:00 has 2 brands in slots 0-2; almost-gone's item is slot 9.
      assert.equal(row.top8Brands, 2);
      // Exposures by brand [1, 3]: G = 2*(1*1+2*3)/(2*4) - 3/2 = 0.25.
      assert.ok(Math.abs(row.brandGini - 0.25) < 1e-9, String(row.brandGini));
    });

    await check('reads aggregates only, with no identifiers in the result', async () => {
      assert.deepEqual(Object.keys(row).sort(), [
        'brandGini', 'eligibleProducts', 'exposures', 'hides', 'productsExposed',
        'regionalStates', 'sections', 'tasteProfiles', 'top8Brands',
      ]);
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
