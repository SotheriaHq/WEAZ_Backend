require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { AdminBrandsService } = require('../src/admin/brands/admin-brands.service');

async function main() {
  const url = new URL(process.env.ADMIN_BRAND_DISPUTES_TEST_URL);
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(url.hostname, 'localhost');
  assert.equal(url.pathname, '/postgres');
  assert.equal(url.password, 'ci-disposable-only');
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE TEMP TABLE "Order" ("_id" uuid, "brandId" uuid) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "CustomOrder" ("id" uuid, "brandId" uuid) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "Dispute" ("_id" uuid, "type" text, "status" text, "description" text, "targetType" text, "targetId" uuid, "resolution" text, "resolvedAt" timestamp, "createdAt" timestamp) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "CustomOrderDispute" ("id" uuid, "reasonType" text, "status" text, "customOrderId" uuid, "resolution" text, "resolvedAt" timestamp, "openedAt" timestamp) ON COMMIT DROP`;
      const brand = '10000000-0000-4000-8000-000000000001';
      const otherBrand = '10000000-0000-4000-8000-000000000002';
      const order = '10000000-0000-4000-8000-000000000003';
      const custom = '10000000-0000-4000-8000-000000000004';
      const otherOrder = '10000000-0000-4000-8000-000000000005';
      const openedCase = '10000000-0000-4000-8000-000000000006';
      const consentCase = '10000000-0000-4000-8000-000000000007';
      await tx.$executeRaw`INSERT INTO "Order" VALUES (${order}::uuid, ${brand}::uuid)`;
      await tx.$executeRaw`INSERT INTO "CustomOrder" VALUES (${custom}::uuid, ${brand}::uuid), (${otherOrder}::uuid, ${otherBrand}::uuid)`;
      await tx.$executeRaw`INSERT INTO "Dispute" SELECT gen_random_uuid(), 'PAYMENT', 'RESOLVED', 'Synthetic legacy case', 'ORDER', ${order}::uuid, null, null, NOW() FROM generate_series(1, 29)`;
      await tx.$executeRaw`INSERT INTO "CustomOrderDispute" VALUES
        (${openedCase}::uuid, 'UNREASONABLE_DELAY', 'OPEN', ${custom}::uuid, null, null, NOW() - INTERVAL '30 days'),
        (${consentCase}::uuid, 'UNREASONABLE_DELAY', 'AWAITING_PARTY_CONSENT', ${custom}::uuid, null, null, NOW() - INTERVAL '15 days'),
        (gen_random_uuid(), 'UNREASONABLE_DELAY', 'OPEN', ${otherOrder}::uuid, null, null, NOW())`;
      const empty = { findMany: async () => [] };
      const count = { count: async () => 0 };
      const service = new AdminBrandsService({
        brand: { findUnique: async () => ({
          id: brand, name: 'Fixture brand', currency: 'NGN', ownerId: 'fixture',
          createdAt: new Date(), owner: null, verificationStatus: 'APPROVED',
        }) },
        collection: count, product: count, post: count,
        order: empty, customOrder: empty, payout: empty, notification: empty,
        $queryRaw: (query) => tx.$queryRaw(query),
      }, {}, {}, {});
      const result = await service.getOverview(brand);
      assert.deepEqual(result.disputeCounts, { total: 31, open: 2 });
      assert.equal(result.disputes.length, 25);
      assert.deepEqual(new Set(result.disputes.slice(0, 2).map((row) => row.id)), new Set([openedCase, consentCase]));
      assert.ok(result.disputes.every((row) => row.targetId === custom || row.targetId === order));
      assert.ok(result.disputes.slice(0, 2).every((row) => row.isOpen && row.source === 'CUSTOM_ORDER'));
    });
    console.log('PASS disposable admin brand disputes: both sources, open-first order, exact totals and brand isolation');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
