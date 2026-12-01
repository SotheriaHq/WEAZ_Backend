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
      // An approved, ready cover, so the product is in the renderable cohort.
      const ownerId = (await prisma.brand.findUnique({ where: { id: brandId }, select: { ownerId: true } })).ownerId;
      const fileId = randomUUID();
      await prisma.$executeRaw`INSERT INTO "FileUpload"("_id","userId","originalName","fileName","fileType","mimeType",size,"s3Key","s3Url","processingStatus","updatedAt")
        VALUES (${fileId}::uuid,${ownerId}::uuid,'a.jpg','a.jpg','POST_IMAGE','image/jpeg',10,${'uploads/' + fileId},${'fixtures/' + id + '.jpg'},'READY',now())`;
      await prisma.$executeRaw`INSERT INTO "ProductMedia"("_id","productId","fileUploadId","brandId","createdById","viewSlot","updatedAt")
        VALUES (gen_random_uuid(),${id}::uuid,${fileId}::uuid,${brandId}::uuid,${ownerId}::uuid,'FRONT',now())`;
      return id;
    };
    // Scenarios share one database; each opens only its own brands' stores,
    // which is exactly how the cohort changes in production.
    const allBrands = [];
    const only = (brands) =>
      prisma.$executeRaw`UPDATE "Brand" SET "isStoreOpen" = ("_id" = ANY(${brands}::uuid[]))
        WHERE "_id" = ANY(${allBrands}::uuid[])`;
    const report = async (from, to) => (await prisma.$queryRaw(marketReportSql(new Date(from), new Date(to))))[0];
    const brandA = await makeBrand();
    const brandB = await makeBrand();
    allBrands.push(brandA, brandB);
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

    await check('measures coverage against the cohort eligible at the window end', async () => {
      assert.equal(row.eligibleProducts, 5, JSON.stringify(row));
      assert.equal(row.eligibleBrands, 2);
      assert.equal(row.brandsExposed, 2);
    });

    await check('computes brand diversity in the first 8 and the brand Gini', async () => {
      // fresh-drops@06:00 has 2 brands in slots 0-2; almost-gone's item is slot 9.
      assert.equal(row.top8Brands, 2);
      // Exposures by brand [1, 3]: G = 2*(1*1+2*3)/(2*4) - 3/2 = 0.25.
      assert.ok(Math.abs(row.brandGini - 0.25) < 1e-9, String(row.brandGini));
    });

    await check('reads aggregates only, with no identifiers in the result', async () => {
      assert.deepEqual(Object.keys(row).sort(), [
        'brandGini', 'brandsExposed', 'eligibleBrands', 'eligibleProducts', 'exposures', 'hides',
        'productsExposed', 'regionalStates', 'sections', 'tasteProfiles', 'top8Brands',
      ]);
    });

    // 20 eligible brands, one product each.
    const many = [];
    for (let i = 0; i < 20; i++) {
      const brand = await makeBrand();
      allBrands.push(brand);
      many.push({ brand, product: await makeProduct(brand) });
    }
    const manyBrands = many.map((m) => m.brand);

    await check('a monopoly over 20 eligible brands breaches the 0.8 guardrail (0.95), not 0', async () => {
      await only(manyBrands);
      // Epochs are 6-hour boundaries and slots 0-11 (table check); vary the section.
      for (let i = 0; i < 10; i++)
        await expose('monopoly-' + i, many[0].product, '2026-11-20T00:00:00.000Z', 0);
      const r = await report('2026-11-20T00:00:00.000Z', '2026-11-20T06:00:00.000Z');
      assert.equal(r.eligibleBrands, 20);
      assert.equal(r.brandsExposed, 1);
      // Sorted [0 x19, n]: G = 2*20n/(20n) - 21/20 = 0.95.
      assert.ok(Math.abs(r.brandGini - 0.95) < 1e-9, String(r.brandGini));
      assert.ok(r.brandGini > 0.8);
    });

    await check('equal exposure across every eligible brand reads 0', async () => {
      await only(manyBrands);
      for (const [i, m] of many.entries()) {
        await expose('equal', m.product, '2026-11-21T00:00:00.000Z', i % 12);
        await expose('equal', m.product, '2026-11-21T06:00:00.000Z', i % 12);
      }
      const r = await report('2026-11-21T00:00:00.000Z', '2026-11-21T12:00:00.000Z');
      assert.equal(r.brandsExposed, 20);
      assert.ok(Math.abs(r.brandGini) < 1e-9, String(r.brandGini));
      assert.equal(r.productsExposed, 20);
      assert.equal(r.eligibleProducts, 20);
    });

    await check('no placements in the window: Gini undefined and coverage zero, never even', async () => {
      await only(manyBrands);
      const r = await report('2026-11-22T00:00:00.000Z', '2026-11-22T06:00:00.000Z');
      assert.equal(r.exposures, 0);
      assert.equal(r.productsExposed, 0);
      assert.equal(r.eligibleBrands, 20);
      assert.equal(r.brandGini, null);
    });

    await check('catalogue turnover cannot push coverage past 100%', async () => {
      // 20 products shown in the window, then 15 of their brands close.
      await only(manyBrands.slice(0, 5));
      const r = await report('2026-11-21T00:00:00.000Z', '2026-11-21T12:00:00.000Z');
      assert.equal(r.exposures, 40, 'placements still count every row');
      assert.equal(r.eligibleProducts, 5);
      assert.equal(r.productsExposed, 5, 'only cohort products count toward coverage');
      assert.ok(r.productsExposed <= r.eligibleProducts);
      assert.equal(r.eligibleBrands, 5);
      assert.ok(Math.abs(r.brandGini) < 1e-9, 'the remaining cohort was shown evenly');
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
