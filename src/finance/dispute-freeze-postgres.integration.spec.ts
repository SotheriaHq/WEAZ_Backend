import { randomUUID } from 'crypto';
import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { withUtcDatabaseUrl } from 'src/prisma/database-connection';
import {
  loadBrandPosition,
  loadDisputeFrozenByOrder,
  loadDisputeFrozenTotal,
} from './brand-position-query';

/**
 * Runs the frozen-for-dispute SQL against a local, fully migrated PostgreSQL
 * database. Every write happens inside one transaction that is rolled back.
 * Enable with RUN_DISPUTE_FREEZE_PG_TESTS=1 and a localhost DATABASE_URL.
 */
const integration =
  process.env.RUN_DISPUTE_FREEZE_PG_TESTS === '1' ? describe : describe.skip;

class Rollback extends Error {}

integration('dispute freeze on local PostgreSQL', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;

  beforeAll(() => {
    const source = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(source.hostname)) {
      throw new Error('Dispute freeze tests require local PostgreSQL');
    }
    prisma = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: withUtcDatabaseUrl(source.toString()),
      }),
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  async function inRolledBackTransaction(
    work: (tx: Prisma.TransactionClient) => Promise<void>,
  ) {
    await expect(
      prisma.$transaction(async (tx) => {
        // Seed only the columns this query reads; skip unrelated foreign keys.
        await tx.$executeRawUnsafe(
          `SET LOCAL session_replication_role = replica`,
        );
        await work(tx);
        throw new Rollback();
      }),
    ).rejects.toBeInstanceOf(Rollback);
  }

  async function seedOrder(
    tx: Prisma.TransactionClient,
    brandId: string,
    allocations: Array<{ type: string; net: number; status: string }>,
  ) {
    const orderId = randomUUID();
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrder" (id, "brandId", "buyerId", "sourceType", "sourceId", "sourceTitleSnapshot",
        "configurationId", "configurationVersionId", "baseProductionChargeSnapshot", "fabricCostPerYardSnapshot",
        "computedYards", "internalPriceBreakdownJson", "buyerPriceSummaryJson", "measurementSnapshotJson",
        "measurementConfirmedAt", "productionLeadDaysSnapshot", "deliveryMinDaysSnapshot", "deliveryMaxDaysSnapshot", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'PRODUCT', $4::uuid, 'Test', $5::uuid, $6::uuid, 0, 0, 0, '{}', '{}', '{}', now(), 1, 1, 1, now())`,
      orderId,
      brandId,
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    );
    for (const allocation of allocations) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "CustomOrderLedgerAllocation" (id, "customOrderId", "allocationType", amount, "netBrandAmount", status, "updatedAt")
         VALUES ($1::uuid, $2::uuid, $3::"CustomOrderLedgerAllocationType", $4, $4, $5::"CustomOrderLedgerAllocationStatus", now())`,
        randomUUID(),
        orderId,
        allocation.type,
        allocation.net,
        allocation.status,
      );
    }
    return orderId;
  }

  async function openDispute(
    tx: Prisma.TransactionClient,
    orderId: string,
    status = 'ADMIN_REVIEW',
  ) {
    const id = randomUUID();
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrderDispute" (id, "customOrderId", "openedById", status, "reasonType", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::"CustomOrderDisputeStatus", 'MATERIAL_DEFECT', now())`,
      id,
      orderId,
      randomUUID(),
      status,
    );
    return id;
  }

  async function release(
    tx: Prisma.TransactionClient,
    orderId: string,
    disputeId: string,
  ) {
    await tx.$executeRawUnsafe(
      `INSERT INTO "CustomOrderDisputeFundsRelease" (id, "customOrderId", "disputeId", "releasedById", reason, amount)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'Reviewed evidence, brand is owed this', 0)`,
      randomUUID(),
      orderId,
      disputeId,
      randomUUID(),
    );
  }

  it('freezes, unfreezes on release or resolution, and refreezes for a new dispute', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const disputed = await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 55440,
          status: 'PAYOUT_ELIGIBLE',
        },
        { type: 'FINAL_COMPLETION_PORTION', net: 10000, status: 'HELD' },
      ]);
      await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 20000,
          status: 'PAYOUT_ELIGIBLE',
        },
        { type: 'FINAL_COMPLETION_PORTION', net: 5000, status: 'PAID_OUT' },
      ]);

      let position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.position.toNumber()).toBe(80440);

      const first = await openDispute(tx, disputed);
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(55440);
      expect(position.released.toNumber()).toBe(80440);
      expect(position.withdrawable.toNumber()).toBe(25000);
      expect(position.position.toNumber()).toBe(25000);
      expect(position.ledgerPosition.toNumber()).toBe(80440);
      expect(
        (await loadDisputeFrozenByOrder(tx, [disputed]))
          .get(disputed)
          ?.toNumber(),
      ).toBe(55440);
      expect(
        (await loadDisputeFrozenTotal(tx, 'NGN')).toNumber(),
      ).toBeGreaterThanOrEqual(55440);

      await release(tx, disputed, first);
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.position.toNumber()).toBe(80440);

      await tx.$executeRawUnsafe(
        `UPDATE "CustomOrderDispute" SET status = 'RESOLVED' WHERE id = $1::uuid`,
        first,
      );
      const second = await openDispute(tx, disputed, 'AWAITING_PARTY_CONSENT');
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(55440);

      await tx.$executeRawUnsafe(
        `UPDATE "CustomOrderDispute" SET status = 'CLOSED' WHERE id = $1::uuid`,
        second,
      );
      position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
    });
  });

  it('never freezes money that was already paid out', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const order = await seedOrder(tx, brandId, [
        { type: 'BRAND_ACCEPTANCE_PORTION', net: 30000, status: 'PAID_OUT' },
      ]);
      await openDispute(tx, order, 'OPEN');
      const position = await loadBrandPosition(tx, brandId, 'NGN');
      expect(position.frozenForDispute.toNumber()).toBe(0);
      expect(position.released.toNumber()).toBe(30000);
    });
  });

  it('allows only one active release per dispute', async () => {
    await inRolledBackTransaction(async (tx) => {
      const brandId = randomUUID();
      const order = await seedOrder(tx, brandId, [
        {
          type: 'BRAND_ACCEPTANCE_PORTION',
          net: 1000,
          status: 'PAYOUT_ELIGIBLE',
        },
      ]);
      const dispute = await openDispute(tx, order);
      await release(tx, order, dispute);
      await tx.$executeRawUnsafe('SAVEPOINT duplicate_release');
      await expect(release(tx, order, dispute)).rejects.toThrow();
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT duplicate_release');
    });
  });
});
