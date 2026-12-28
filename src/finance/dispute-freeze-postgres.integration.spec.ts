import { randomUUID } from 'crypto';
import { PrismaClient, Prisma, AdminAuditAction } from '@prisma/client';
import { CustomOrderAdminService } from 'src/custom-order-admin/custom-order-admin.service';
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
 * Enable only with RUN_DISPUTE_FREEZE_PG_TESTS=1 and the dedicated loopback
 * database `wiez_dispute_freeze_validation_<run>_<attempt>` created by CI.
 */
const integration =
  process.env.RUN_DISPUTE_FREEZE_PG_TESTS === '1' ? describe : describe.skip;

class Rollback extends Error {}

integration('dispute freeze on local PostgreSQL', () => {
  jest.setTimeout(60_000);
  let prisma: PrismaClient;

  beforeAll(() => {
    const source = new URL(process.env.DATABASE_URL ?? '');
    const expectedDatabase = `/wiez_dispute_freeze_validation_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT}`;
    if (process.env.GITHUB_ACTIONS !== 'true' || source.protocol !== 'postgresql:' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
        !/^\/wiez_dispute_freeze_validation_\d+_\d+$/.test(expectedDatabase) ||
        source.pathname !== expectedDatabase || source.search || source.hash) {
      throw new Error('Dispute freeze tests require the dedicated disposable loopback PostgreSQL database');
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
    skipUnrelatedForeignKeys = true,
  ) {
    await expect(
      prisma.$transaction(async (tx) => {
        // Seed only the columns this query reads; skip unrelated foreign keys.
        if (skipUnrelatedForeignKeys) {
          await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        }
        await work(tx);
        throw new Rollback();
      }, { timeout: 30_000 }),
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


  it('persists the actual service release and audit, with a reason, exactly once on real PostgreSQL', async () => {
    await inRolledBackTransaction(async (tx) => {
      const suffix = randomUUID();
      // Fully synthetic account/brand/configuration rows, with normal FK
      // enforcement. This is the actual service/database path, not a provider.
      const staff = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-admin-${suffix}`, email: `disp04-admin-${suffix}@example.invalid`, role: 'Admin' },
      });
      const buyer = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-buyer-${suffix}`, email: `disp04-buyer-${suffix}@example.invalid` },
      });
      const owner = await tx.user.create({
        data: { id: randomUUID(), username: `disp04-brand-${suffix}`, email: `disp04-brand-${suffix}@example.invalid`, type: 'BRAND' },
      });
      const brand = await tx.brand.create({
        data: { id: randomUUID(), name: 'Synthetic dispute release brand', ownerId: owner.id },
      });
      const basis = await tx.customFabricRuleBasis.create({
        data: { label: 'Synthetic basis', brandId: brand.id },
      });
      const sourceId = randomUUID();
      const configuration = await tx.customOrderConfiguration.create({
        data: {
          brandId: brand.id, sourceType: 'PRODUCT', sourceId, title: 'Synthetic configuration',
          fabricRuleBasisId: basis.id, baseProductionCharge: 55440, fabricCostPerYard: 0,
          productionLeadDays: 1, deliveryMinDays: 1, deliveryMaxDays: 1,
          deliveryScope: 'Synthetic', revisionPolicy: 'Synthetic', returnPolicy: 'Synthetic',
          defectPolicy: 'Synthetic', fabricSourcingMode: 'BRAND_SOURCED',
        },
      });
      const version = await tx.customOrderConfigurationVersion.create({
        data: { configurationId: configuration.id, version: 1, snapshotJson: {}, createdById: owner.id },
      });
      const order = await tx.customOrder.create({
        data: {
          brandId: brand.id, buyerId: buyer.id, sourceType: 'PRODUCT', sourceId,
          sourceTitleSnapshot: 'Synthetic frozen order', configurationId: configuration.id,
          configurationVersionId: version.id, status: 'DISPUTED', lane: 'ACTIVE',
          baseProductionChargeSnapshot: 55440, fabricCostPerYardSnapshot: 0, computedYards: 0,
          internalPriceBreakdownJson: {}, buyerPriceSummaryJson: {}, measurementSnapshotJson: {},
          measurementConfirmedAt: new Date(), productionLeadDaysSnapshot: 1,
          deliveryMinDaysSnapshot: 1, deliveryMaxDaysSnapshot: 1, currency: 'NGN',
        },
      });
      await tx.customOrderLedgerAllocation.create({
        data: { customOrderId: order.id, allocationType: 'BRAND_ACCEPTANCE_PORTION',
          amount: 55440, netBrandAmount: 55440, status: 'PAYOUT_ELIGIBLE', currency: 'NGN' },
      });
      const dispute = await tx.customOrderDispute.create({
        data: { customOrderId: order.id, openedById: buyer.id, status: 'ADMIN_REVIEW', reasonType: 'MATERIAL_DEFECT' },
      });
      const ledger = () => tx.customOrderLedgerAllocation.findMany({
        where: { customOrderId: order.id }, orderBy: { id: 'asc' },
        select: { id: true, amount: true, netBrandAmount: true, status: true, payoutId: true },
      });
      const beforeLedger = await ledger();
      const before = await loadBrandPosition(tx, brand.id, 'NGN');
      expect(before.frozenForDispute.toFixed(2)).toBe('55440.00');
      expect(before.withdrawable.toFixed(2)).toBe('0.00');
      const unusedDependency = new Proxy({}, {
        get() { throw new Error('No side effect, refund, payout, or provider dependency may be used in this test'); },
      }) as never;
      // The service starts its own security transaction. Adapt that one call
      // to the already-open real PostgreSQL transaction so every assertion,
      // release row, and audit row is rolled back together. The separate
      // mounted actual guard suite covers route permission/critical action.
      const service = new CustomOrderAdminService(
        { $transaction: (work: (client: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as never,
        unusedDependency, unusedDependency, unusedDependency, unusedDependency,
      );
      const releases = () => tx.customOrderDisputeFundsRelease.findMany({ where: { customOrderId: order.id } });
      const audits = () => tx.adminAuditLog.findMany({ where: { targetType: 'CustomOrder', targetId: order.id, action: AdminAuditAction.ADMIN_DISPUTE_FUNDS_RELEASE } });
      await expect(service.releaseDisputeFrozenFunds(order.id, { reason: '   ' }, staff.id))
        .rejects.toMatchObject({ response: expect.objectContaining({ code: 'DISPUTE_FUNDS_RELEASE_REASON_REQUIRED' }) });
      expect(await releases()).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
      expect((await loadBrandPosition(tx, brand.id, 'NGN')).frozenForDispute.toFixed(2)).toBe('55440.00');

      const reason = 'Synthetic reviewed evidence supports release';
      const result = await service.releaseDisputeFrozenFunds(order.id, { reason: `  ${reason}  ` }, staff.id);
      expect(result.statusCode).toBe(201);
      expect(result.data.created).toBe(true);
      const [record] = await releases();
      expect(record).toMatchObject({
        id: result.data.release.id, customOrderId: order.id, disputeId: dispute.id,
        releasedById: staff.id, reason, currency: 'NGN', revokedAt: null,
      });
      expect(record.amount.toFixed(2)).toBe('55440.00');
      expect(result.data.release).toMatchObject({ amount: 55440, reason, releasedById: staff.id });
      const [audit] = await audits();
      expect(audit).toMatchObject({
        actorUserId: staff.id, action: AdminAuditAction.ADMIN_DISPUTE_FUNDS_RELEASE,
        targetType: 'CustomOrder', targetId: order.id,
        metadata: { brandId: brand.id, disputeIds: [dispute.id], releaseIds: [record.id], amount: '55440.00', currency: 'NGN', reason },
        previousState: { frozenForDispute: '55440.00' },
        newState: { frozenForDispute: '0.00', released: true },
      });
      const after = await loadBrandPosition(tx, brand.id, 'NGN');
      expect(after.frozenForDispute.toFixed(2)).toBe('0.00');
      expect(after.withdrawable.toFixed(2)).toBe('55440.00');
      expect(after.ledgerPosition.toFixed(2)).toBe(before.ledgerPosition.toFixed(2));

      const retried = await service.releaseDisputeFrozenFunds(order.id, { reason: 'Synthetic retry must not change original reason' }, staff.id);
      expect(retried.statusCode).toBe(200);
      expect(retried.data).toMatchObject({ created: false, release: { id: record.id, reason } });
      expect(await releases()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
      expect(await ledger()).toEqual(beforeLedger);
      expect(await tx.payout.count({ where: { brandId: brand.id } })).toBe(0);
      expect(await tx.customOrderQueueRefund.count({ where: { customOrderId: order.id } })).toBe(0);
      expect((await tx.customOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('DISPUTED');
      expect((await tx.customOrderDispute.findUniqueOrThrow({ where: { id: dispute.id } })).status).toBe('ADMIN_REVIEW');
    }, false);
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
