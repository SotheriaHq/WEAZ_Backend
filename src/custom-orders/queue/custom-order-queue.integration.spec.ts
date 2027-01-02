import { AdminQueueOwnership } from 'src/admin/queue-ownership';
import { AdminPayoutsService } from 'src/admin/payouts/admin-payouts.service';
import { BrandVerificationService } from 'src/brand-verification/brand-verification.service';
import { OptionalEnumPipe } from 'src/common/pipes/optional-enum.pipe';
import { AdminBrandsService } from 'src/admin/brands/admin-brands.service';
import { AdminUsersService } from 'src/admin/users/admin-users.service';
import { resolveDecisionDueAt } from '../custom-order-dispute-resolution.policy';
import { QueryDisputeQueueDto } from 'src/custom-order-admin/dto/custom-order-dispute-admin.dto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma, CustomOrderIssueType, CustomOrderProgressStage, CustomOrderStatus } from '@prisma/client';
import { LedgerService } from 'src/finance/ledger.service';
import { SettlementSnapshotService } from 'src/finance/settlement-snapshot.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { CustomOrderOpsCronService } from '../../custom-order-ops/custom-order-ops.cron.service';
import { CustomOrderSideEffectsService } from '../custom-order-side-effects.service';
import { CustomOrderQueueService } from './custom-order-queue.service';
import { CustomOrderQueueRefundsService } from './custom-order-queue-refunds.service';
import { CustomOrderDisputeService } from '../custom-order-dispute.service';
import { CustomOrderRefundService } from '../custom-order-refund.service';
import { CustomOrdersService } from '../custom-orders.service';
import { CustomOrderAccessService } from '../custom-order-access.service';
import { BrandPermissionService } from '../../brands/permissions/brand-permission.service';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { BrandCommerceAccessService } from '../../brands/brand-commerce-access.service';
import { BrandCustomersService } from '../../brands/brand-customers.service';

const databaseUrl = process.env.QUEUE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

integration('paid queue PostgreSQL transaction integration', () => {
  let prisma: PrismaClient;
  let pool: Pool;
  let queue: CustomOrderQueueService;
  let finance: CustomOrderFinanceSyncService;
  let refunds: CustomOrderQueueRefundsService;
  const brandId = randomUUID(),
    ownerId = randomUUID(),
    buyerId = randomUUID();
  let configurationId: string, configurationVersionId: string;
  const attemptReference = `queue-integration-${randomUUID()}`;
  const originalFetch = global.fetch;
  const sandboxEnvironment: Record<string, string> = {
    PAYSTACK_DEPLOYMENT: 'test',
    PAYSTACK_MERCHANT_ID: 'fixture',
    PAYSTACK_SECRET_KEY: `sk_test_${'f'.repeat(40)}`,
    PAYSTACK_EXECUTION_SUSPENDED: 'false',
    PAYSTACK_REFUND_ENABLED: 'true',
  };
  const clearedKeys = ['PAYSTACK_SECRET', 'PAYSTACK_SECRET_API', 'PAYSTACK_TEST_SECRET_API', 'PAYSTACK_HISTORICAL_MERCHANT_ID', 'PAYSTACK_HISTORICAL_SECRET_KEY'];
  const originalPaystackEnvironment = Object.fromEntries(
    [...Object.keys(sandboxEnvironment), ...clearedKeys].map((key) => [key, process.env[key]]),
  );

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      !url.pathname.startsWith('/wiez_queue_validation_')
    )
      throw new Error(
        'QUEUE_TEST_DATABASE_URL must identify an isolated local queue validation database',
      );
    pool = new Pool({ connectionString: databaseUrl, max: 10 });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const ledger = new LedgerService(prisma as any);
    const calculator = {
      calculate: async (input: any) => ({
        ...input,
        orderId: null,
        commissionRuleId: null,
        commissionScope: null,
        commissionSource: null,
        commissionRate: 10,
        commissionAmount: input.grossAmount * 0.1,
        brandNetAmount: input.grossAmount * 0.9,
        settlementPolicyId: null,
        releaseMode: 'SPLIT_RELEASE',
        upfrontReleaseEnabled: true,
        upfrontReleasePercent: 60,
        upfrontReleaseGrossAmount: input.grossAmount * 0.6,
        upfrontReleaseCommissionAmount: input.grossAmount * 0.06,
        upfrontReleaseNetBrandAmount: input.grossAmount * 0.54,
        finalReleaseGrossAmount: input.grossAmount * 0.4,
        finalReleaseCommissionAmount: input.grossAmount * 0.04,
        finalReleaseNetBrandAmount: input.grossAmount * 0.36,
        settlementDelayHours: 48,
        autoReleaseDays: 7,
        finalReleaseTrigger: 'BUYER_CONFIRMATION',
        calculatedAt: new Date(),
      }),
    };
    finance = new CustomOrderFinanceSyncService(
      prisma as any,
      ledger,
      calculator as any,
      new SettlementSnapshotService(prisma as any),
    );
    queue = new CustomOrderQueueService(
      prisma as any,
      { assertPermission: async () => undefined } as any,
      finance,
      ledger,
      new BrandBalanceService(prisma as any),
    );
    refunds = new CustomOrderQueueRefundsService(prisma as any, ledger);
    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          username: `owner-${ownerId}`,
          email: `${ownerId}@example.invalid`,
          type: 'BRAND',
        },
        {
          id: buyerId,
          username: `buyer-${buyerId}`,
          email: `${buyerId}@example.invalid`,
          type: 'REGULAR',
        },
      ],
    });
    await prisma.brand.create({
      data: {
        id: brandId,
        name: 'Queue integration fixture',
        ownerId,
        verificationStatus: 'APPROVED',
        storePublishedAt: new Date('2026-10-01T00:00:00Z'),
        activeOrderCapOverride: 1,
        queueJumpEnabled: true,
      },
    });
    await prisma.brandSubscription.create({
      data: {
        brandId,
        tierKey: 'ARU',
        priceSnapshotNgn: 30000,
        status: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 86400000),
      },
    });
    const basis = await prisma.customFabricRuleBasis.create({
      data: { label: 'Queue fixture', brandId },
    });
    const configuration = await prisma.customOrderConfiguration.create({
      data: {
        brandId,
        sourceType: 'DESIGN',
        sourceId: randomUUID(),
        title: 'Queue fixture',
        fabricRuleBasisId: basis.id,
        baseProductionCharge: 1000,
        fabricCostPerYard: 0,
        productionLeadDays: 3,
        deliveryMinDays: 1,
        deliveryMaxDays: 2,
        deliveryScope: 'NG',
        revisionPolicy: 'Fixture',
        returnPolicy: 'Fixture',
        defectPolicy: 'Fixture',
        fabricSourcingMode: 'BRAND_SOURCED',
      },
    });
    configurationId = configuration.id;
    const version = await prisma.customOrderConfigurationVersion.create({
      data: {
        configurationId,
        version: 1,
        snapshotJson: {},
        createdById: ownerId,
      },
    });
    configurationVersionId = version.id;
    await prisma.paymentAttempt.create({
      data: {
        reference: attemptReference,
        provider: 'PAYSTACK',
        providerMode: 'test',
        paymentMethod: 'PAYSTACK',
        status: 'PAID',
        amount: 10000,
        currency: 'NGN',
        buyerId,
        subjectType: 'UNIFIED_CHECKOUT',
        paystackMerchantId: 'fixture',
        paystackEnvironment: 'test',
      },
    });
    for (const key of clearedKeys) delete process.env[key];
    Object.assign(process.env, sandboxEnvironment);
  }, 30000);

  afterAll(async () => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalPaystackEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('keeps saved customer criteria while paid access expires at the exact recorded boundary', async () => {
    let reads = 0;
    const commerce = new BrandCommerceAccessService({
      $queryRaw: (query: Prisma.Sql) => {
        reads++;
        return prisma.$queryRaw(query);
      },
    } as any);
    const agreement = await prisma.brandSubscription.findFirstOrThrow({
      where: { brandId },
    });
    const before = await commerce.get(brandId);
    expect(reads).toBe(1);
    expect(before).toMatchObject({
      tierKey: 'ARU',
      canConfigureCustomers: true,
      customerMinimumOrders: 3,
      effectiveMinimumOrders: 3,
    });
    expect(before.entitlementExpiresAt).toBe(
      agreement.currentPeriodEnd.toISOString(),
    );
    await prisma.brand.update({
      where: { id: brandId },
      data: { customerMinimumOrders: 4 },
    });
    try {
      expect(await commerce.get(brandId)).toMatchObject({
        effectiveMinimumOrders: 4,
      });
      expect(
        await commerce.get(brandId, agreement.currentPeriodEnd),
      ).toMatchObject({
        tierKey: 'FREE',
        canConfigureCustomers: false,
        customerMinimumOrders: 4,
        effectiveMinimumOrders: 1,
        entitlementExpiresAt: null,
      });
    } finally {
      await prisma.brand.update({
        where: { id: brandId },
        data: { customerMinimumOrders: 3 },
      });
    }
  });

  it('refuses a paid customer-setting write when the agreement expires after preflight', async () => {
    const preflight = { get: async () => ({ canConfigureCustomers: true }) };
    const customers = new BrandCustomersService(
      prisma as any,
      { assertBrandOwnerAndResolve: async () => ({ brandId }) } as any,
      {} as any,
      preflight as any,
    );
    const agreement = await prisma.brandSubscription.findFirstOrThrow({
      where: { brandId },
    });
    await prisma.brand.update({
      where: { id: brandId },
      data: { customerMinimumOrders: 3 },
    });
    try {
      await customers.updateSettings(ownerId, brandId, 4);
      expect(
        (await prisma.brand.findUniqueOrThrow({ where: { id: brandId } }))
          .customerMinimumOrders,
      ).toBe(4);
      await prisma.brandSubscription.update({
        where: { id: agreement.id },
        data: { currentPeriodEnd: new Date(Date.now() - 1000) },
      });
      await expect(
        customers.updateSettings(ownerId, brandId, 5),
      ).rejects.toThrow('Paid owner access expired or changed');
      expect(
        (await prisma.brand.findUniqueOrThrow({ where: { id: brandId } }))
          .customerMinimumOrders,
      ).toBe(4);
    } finally {
      await prisma.brandSubscription.update({
        where: { id: agreement.id },
        data: { currentPeriodEnd: agreement.currentPeriodEnd },
      });
      await prisma.brand.update({
        where: { id: brandId },
        data: { customerMinimumOrders: 3 },
      });
    }
  });

  it('keeps tier data private and serializes the shared login/Studio notice receipt', async () => {
    const buyerSummary = await queue.summary(brandId, buyerId);
    expect(buyerSummary.capacity).toEqual({});
    expect(JSON.stringify(buyerSummary)).not.toMatch(
      /ARU|IGWE|assignedTierKey|activeOrderCapOverride/,
    );
    const ownerSummary = await queue.summary(brandId, ownerId);
    expect(ownerSummary.capacity.tierKey).toBe('ARU');
    const subscriptions = new SubscriptionsService(
      prisma as any,
      { assertBrandOwnerAndResolve: async () => ({ brandId }) } as any,
      {} as any,
      {} as any,
    );
    const claims = await Promise.all(
      Array.from({ length: 6 }, () =>
        subscriptions.claimNotice(ownerId, brandId),
      ),
    );
    expect(claims.filter((result) => result.notice)).toHaveLength(1);
    expect(claims.find((result) => result.notice)?.notice?.tierKey).toBe(
      'IGWE',
    );
    expect(
      await prisma.subscriptionNoticeReceipt.count({
        where: { userId: ownerId, brandId },
      }),
    ).toBe(1);
    await subscriptions.dismissNotice(ownerId, brandId);
    expect(
      (await subscriptions.claimNotice(ownerId, brandId)).notice,
    ).toBeNull();
  });

  async function paidOrder(jump = 0, reference = attemptReference) {
    return prisma.customOrder.create({
      data: {
        brandId,
        buyerId,
        configurationId,
        configurationVersionId,
        sourceType: 'DESIGN',
        sourceId: randomUUID(),
        sourceTitleSnapshot: 'Queue fixture',
        paymentStatus: 'PAID',
        paymentMethod: 'PAYSTACK',
        paymentReference: reference,
        baseProductionChargeSnapshot: 1000,
        fabricCostPerYardSnapshot: 0,
        computedYards: 0,
        internalPriceBreakdownJson: {},
        buyerPriceSummaryJson: {
          outfitTotal: '1000.00',
          delivery: '50.00',
          queueJumpFee: jump.toFixed(2),
          grandTotal: (1050 + jump).toFixed(2),
        },
        measurementSnapshotJson: {},
        measurementConfirmedAt: new Date(),
        productionLeadDaysSnapshot: 3,
        deliveryMinDaysSnapshot: 1,
        deliveryMaxDaysSnapshot: 2,
      },
    });
  }

  it('serializes admission, preserves Up Next, holds the whole capture, and cancels only one sibling', async () => {
    const first = await paidOrder(),
      second = await paidOrder(),
      priority = await paidOrder(200),
      fourth = await paidOrder();
    await prisma.$transaction((tx) => queue.admitPaid(tx, first.id));
    await prisma.$transaction((tx) => queue.admitPaid(tx, second.id));
    await Promise.all(
      [priority, fourth].map((order) =>
        prisma.$transaction((tx) => queue.admitPaid(tx, order.id), {
          timeout: 15000,
        }),
      ),
    );
    expect(
      await prisma.customOrder.count({ where: { brandId, lane: 'ACTIVE' } }),
    ).toBe(1);
    expect(
      await prisma.customOrder.count({ where: { brandId, lane: 'UP_NEXT' } }),
    ).toBe(1);
    expect(
      (await prisma.customOrder.findUniqueOrThrow({ where: { id: second.id } }))
        .lane,
    ).toBe('UP_NEXT');
    expect(
      (
        await prisma.customOrder.findUniqueOrThrow({
          where: { id: priority.id },
        })
      ).lane,
    ).toBe('PENDING');
    expect(
      await prisma.customOrderLedgerAllocation.count({
        where: {
          customOrderId: priority.id,
          allocationType: {
            in: [
              'BRAND_ACCEPTANCE_PORTION',
              'FINAL_COMPLETION_PORTION',
              'JUMP_FEE',
            ],
          },
        },
      }),
    ).toBe(0);
    const capture = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: {
        idempotencyKey: `ledger:custom-order:${priority.id}:payment_received`,
      },
    });
    expect(Number(capture.totalAmount)).toBe(1250);

    await Promise.all([
      queue.cancel(buyerId, priority.id, 'Buyer cancellation'),
      queue.cancel(buyerId, priority.id, 'Buyer cancellation retry'),
    ]);
    expect(
      await prisma.customOrderQueueRefund.count({
        where: { customOrderId: priority.id },
      }),
    ).toBe(1);
    const refund = await prisma.customOrderQueueRefund.findFirstOrThrow({
      where: { customOrderId: priority.id },
    });
    expect(Number(refund.amount)).toBe(1130);
    expect(
      (
        await prisma.paymentAttempt.findUniqueOrThrow({
          where: { reference: attemptReference },
        })
      ).status,
    ).toBe('PAID');
    expect(
      (await prisma.customOrder.findUniqueOrThrow({ where: { id: first.id } }))
        .paymentStatus,
    ).toBe('PAID');

    global.fetch = jest.fn(async (url) => ({
      ok: true,
      json: async () => ({
        status: true,
        data: String(url).includes('/transaction/verify/')
          ? {
              id: 456,
              reference: attemptReference,
              amount: 1000000,
              currency: 'NGN',
              status: 'success',
            }
          : {
              id: 987654,
              transaction_reference: attemptReference,
              amount: 113000,
              currency: 'NGN',
              status: 'processed',
            },
      }),
    })) as any;
    await (refunds as any).processOne(refund.id);
    const settled = await prisma.customOrderQueueRefund.findUniqueOrThrow({
      where: { id: refund.id },
    });
    expect(settled.status).toBe('SETTLED');
    expect(
      (
        await prisma.customOrder.findUniqueOrThrow({
          where: { id: priority.id },
        })
      ).status,
    ).toBe('CLOSED');
    expect(
      (
        await prisma.paymentAttempt.findUniqueOrThrow({
          where: { reference: attemptReference },
        })
      ).status,
    ).toBe('PAID');
    const posts = await prisma.ledgerTransaction.findMany({
      where: { referenceId: priority.id },
      include: { entries: true },
    });
    for (const post of posts) {
      const debits = post.entries
        .filter((entry) => entry.direction === 'DEBIT')
        .reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
      const credits = post.entries
        .filter((entry) => entry.direction === 'CREDIT')
        .reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
      expect(debits.equals(credits)).toBe(true);
    }

    await prisma.$transaction((tx) =>
      queue.requestFullRefundInTransaction(
        tx,
        first.id,
        'Admin full refund',
        'ADMIN',
        ownerId,
      ),
    );
    const activeRefund = await prisma.customOrderQueueRefund.findFirstOrThrow({
      where: { customOrderId: first.id },
    });
    expect(Number(activeRefund.amount)).toBe(1050);
    expect(
      await prisma.brandBalanceAdjustment.count({
        where: { customOrderId: first.id, type: 'REFUND_CLAWBACK' },
      }),
    ).toBe(1);
    const activeReservation = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: {
        idempotencyKey: `ledger:custom-order:${first.id}:queue_refund_reserved`,
      },
      include: { entries: { include: { account: true } } },
    });
    expect(
      activeReservation.entries
        .find((entry) => entry.account.code === `BRAND_WALLET:${brandId}`)
        ?.amount.equals(567),
    ).toBe(true);
    global.fetch = jest.fn(async (url) => ({
      ok: true,
      json: async () => ({
        status: true,
        data: String(url).includes('/transaction/verify/')
          ? {
              id: 456,
              reference: attemptReference,
              amount: 1000000,
              currency: 'NGN',
              status: 'success',
            }
          : {
              id: 987655,
              transaction_reference: attemptReference,
              amount: 105000,
              currency: 'NGN',
              status: 'processed',
            },
      }),
    })) as any;
    await (refunds as any).processOne(activeRefund.id);
    expect(
      (
        await prisma.customOrderQueueRefund.findUniqueOrThrow({
          where: { id: activeRefund.id },
        })
      ).status,
    ).toBe('SETTLED');
    expect(
      (await prisma.customOrder.findUniqueOrThrow({ where: { id: second.id } }))
        .paymentStatus,
    ).toBe('PAID');
    expect(
      (
        await prisma.paymentAttempt.findUniqueOrThrow({
          where: { reference: attemptReference },
        })
      ).status,
    ).toBe('PAID');

    const waiting = await paidOrder();
    await prisma.$transaction((tx) => queue.admitPaid(tx, waiting.id));
    const expiry = new Date(Date.now() + 36 * 3600000);
    const retainable = await prisma.customOrder.update({
      where: { id: waiting.id },
      data: { queueExpiresAt: expiry },
    });
    const outcomes = await Promise.allSettled([
      queue.retain(buyerId, waiting.id, retainable.orderRevision),
      queue.retain(buyerId, waiting.id, retainable.orderRevision),
    ]);
    expect(
      outcomes.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const retained = await prisma.customOrder.findUniqueOrThrow({
      where: { id: waiting.id },
    });
    expect(retained.retainCount).toBe(1);
    expect(retained.queueExpiresAt?.getTime()).toBe(
      expiry.getTime() + 42 * 86400000,
    );
  }, 30000);

  it('reserves only the agreed partial amount, preserves the lane, and refunds the remainder despite a brand suspension', async () => {
    const order = await paidOrder();
    await prisma.brand.update({
      where: { id: brandId },
      data: { activeOrderCapOverride: 100 },
    });
    await prisma.$transaction((tx) => queue.admitPaid(tx, order.id));
    const before = await prisma.customOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(before.lane).toBe('ACTIVE');
    const disputeId = randomUUID();
    const [partial, replay] = await Promise.all(
      [1, 2].map(() =>
        prisma.$transaction(
          (tx) =>
            queue.requestPartialRefundInTransaction(
              tx,
              order.id,
              100,
              disputeId,
              'Agreed compensation',
              ownerId,
            ),
          { timeout: 15000 },
        ),
      ),
    );
    expect(replay.id).toBe(partial.id);
    expect(Number(partial.amount)).toBe(100);
    expect(
      await prisma.customOrderQueueRefund.count({
        where: { customOrderId: order.id },
      }),
    ).toBe(1);
    const continuing = await prisma.customOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(continuing.lane).toBe(before.lane);
    expect(continuing.status).toBe(before.status);
    expect(continuing.cancelledAt).toBeNull();
    const final = await prisma.customOrderLedgerAllocation.findFirstOrThrow({
      where: {
        customOrderId: order.id,
        allocationType: 'FINAL_COMPLETION_PORTION',
      },
    });
    expect(final.status).toBe('HELD');
    expect(Number(final.amount)).toBe(380);
    global.fetch = jest.fn(async (url) => ({
      ok: true,
      json: async () => ({
        status: true,
        data: String(url).includes('/transaction/verify/')
          ? {
              id: 456,
              reference: attemptReference,
              amount: 1000000,
              currency: 'NGN',
              status: 'success',
            }
          : {
              id: 987656,
              transaction_reference: attemptReference,
              amount: 10000,
              currency: 'NGN',
              status: 'processed',
            },
      }),
    })) as any;
    await (refunds as any).processOne(partial.id);
    const processed = await prisma.customOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(processed.lane).toBe('ACTIVE');
    expect(processed.paymentStatus).toBe('PAID');
    await prisma.$transaction((tx) =>
      queue.requestFullRefundInTransaction(
        tx,
        order.id,
        'Subsequent full remedy',
        'ADMIN',
        ownerId,
      ),
    );
    const records = await prisma.customOrderQueueRefund.findMany({
      where: { customOrderId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(records.map((refund) => Number(refund.amount))).toEqual([100, 950]);
    expect(records.map((refund) => refund.kind)).toEqual([
      'PARTIAL',
      'CANCELLATION',
    ]);
    expect(
      (
        await prisma.paymentAttempt.findUniqueOrThrow({
          where: { reference: attemptReference },
        })
      ).status,
    ).toBe('PAID');
    const debts = await prisma.brandBalanceAdjustment.findMany({
      where: { customOrderId: order.id, type: 'REFUND_CLAWBACK' },
      orderBy: { createdAt: 'asc' },
    });
    expect(debts.map((debt) => debt.sourceKey)).toEqual(
      records.map((refund) => `custom-order-refund:${refund.id}`),
    );
    expect(debts.reduce((sum, debt) => sum + Number(debt.amount), 0)).toBe(567);
    global.fetch = jest.fn(async (url) => ({
      ok: true,
      json: async () => ({
        status: true,
        data: String(url).includes('/transaction/verify/')
          ? {
              id: 456,
              reference: attemptReference,
              amount: 1000000,
              currency: 'NGN',
              status: 'success',
            }
          : {
              id: 987657,
              transaction_reference: attemptReference,
              amount: 95000,
              currency: 'NGN',
              status: 'processed',
            },
      }),
    })) as any;
    const actorId = randomUUID();
    await prisma.user.create({
      data: { id: actorId, username: 'refund-fixture-admin-' + actorId, email: actorId + '@example.invalid', type: 'REGULAR', role: 'SuperAdmin' },
    });
    const beforeSanction = await prisma.brand.findUniqueOrThrow({
      where: { id: brandId }, select: { isStoreOpen: true },
    });
    const adminBrands = new AdminBrandsService(prisma as any, {} as any, {} as any, {} as any);
    expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUND_IN_PROGRESS');
    try {
      await adminBrands.suspendBrand(brandId, 'Isolated order refund fixture', actorId, { socket: {}, headers: {} } as any);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: ownerId } })).status).toBe('SUSPENDED');
      expect((await prisma.brand.findUniqueOrThrow({ where: { id: brandId } })).isStoreOpen).toBe(false);
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('REFUND_IN_PROGRESS');
      await (refunds as any).processOne(records[1].id);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: ownerId } })).status).toBe('SUSPENDED');
    } finally {
      await prisma.brand.update({ where: { id: brandId }, data: beforeSanction });
      await prisma.user.update({ where: { id: ownerId }, data: { status: 'ACTIVE', adminSuspendedAt: null, adminSuspendedReason: null } });
    }
    expect(
      (await prisma.customOrder.findUniqueOrThrow({ where: { id: order.id } }))
        .status,
    ).toBe('CLOSED');
    expect(
      await prisma.customOrderQueueRefund.count({
        where: { customOrderId: order.id, status: 'SETTLED' },
      }),
    ).toBe(2);
  }, 30000);

  it('resolves a real production dispute into partial compensation and usable production status', async () => {
    const order = await paidOrder();
    await prisma.$transaction((tx) => queue.admitPaid(tx, order.id));
    await prisma.customOrder.update({
      where: { id: order.id },
      data: {
        status: 'DISPUTED',
        currentProgressStage: 'DESIGN_MODE',
        adminInterventionAt: new Date(),
      },
    });
    const dispute = await prisma.customOrderDispute.create({
      data: {
        customOrderId: order.id,
        openedById: buyerId,
        reasonType: 'OTHER',
        buyerStatement: 'Agreed partial compensation',
      },
    });
    const refundService = new CustomOrderRefundService(queue);
    const disputes = new CustomOrderDisputeService(
      prisma as any,
      refundService,
      { enqueueNotification: async () => undefined } as any,
    );
    await (disputes as any).applyResolution(
      dispute.id,
      ownerId,
      {
        resolution: 'PARTIAL_REFUND',
        refundAmount: 10,
        note: 'Agreed compensation; production continues',
      },
      new Date(),
    );
    const continuing = await prisma.customOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(continuing.status).toBe('IN_PRODUCTION');
    expect(continuing.lane).toBe('ACTIVE');
    expect(continuing.cancelledAt).toBeNull();
    expect(
      Number(
        (
          await prisma.customOrderQueueRefund.findFirstOrThrow({
            where: { customOrderId: order.id },
          })
        ).amount,
      ),
    ).toBe(10);
  }, 30000);
  it('ages only disposable queue fixtures through expiry, operational reminders, dispute escalation and completion holds', async () => {
    const originalFixtureFetch = global.fetch;
    global.fetch = jest.fn(async () => { throw new Error('External calls are forbidden in the deadline rehearsal'); }) as any;
    const hour = 3600000;
    const day = 24 * hour;
    const reference = `queue-deadline-fixture-${randomUUID()}`;
    const adminId = randomUUID();
    const ledger = new LedgerService(prisma as any);
    const effects = new CustomOrderSideEffectsService(prisma as any, {} as any);
    const cron = new CustomOrderOpsCronService(
      prisma as any, effects, new CustomOrderRefundService(queue),
      {} as any, {} as any, ledger, queue,
    );
    const timeAt = (offset: number) => new Date(Date.now() + offset);
    try {
      await prisma.user.create({ data: {
        id: adminId, username: `admin-${adminId}`,
        email: `${adminId}@example.invalid`, role: 'SuperAdmin',
      } });
      await prisma.paymentAttempt.create({ data: {
        reference, provider: 'PAYSTACK', providerMode: 'test',
        paymentMethod: 'PAYSTACK', status: 'PAID', amount: 20000,
        currency: 'NGN', buyerId, subjectType: 'UNIFIED_CHECKOUT',
        paystackMerchantId: 'fixture', paystackEnvironment: 'test',
      } });
      await prisma.brand.update({ where: { id: brandId }, data: { activeOrderCapOverride: 100 } });
      const [production, delivery, completed, disputed, awaitingConsent] = await Promise.all(
        Array.from({ length: 5 }, () => paidOrder(0, reference)),
      );
      for (const row of [production, delivery, completed, disputed, awaitingConsent]) {
        await prisma.$transaction(tx => queue.admitPaid(tx, row.id));
        const active = await prisma.customOrder.findUniqueOrThrow({ where: { id: row.id } });
        expect(active.lane).toBe('ACTIVE');
        expect(active.status).toBe('ACCEPTED');
        expect(active.promisedProductionAt?.getTime()).toBe(active.activatedAt!.getTime() + 3 * day);
        expect(active.promisedDeliveryAt?.getTime()).toBe(active.activatedAt!.getTime() + 5 * day);
      }

      await prisma.brand.update({ where: { id: brandId }, data: { activeOrderCapOverride: 0 } });
      const [upNext, pending, retained, early] = await Promise.all(
        Array.from({ length: 4 }, () => paidOrder(0, reference)),
      );
      for (const row of [upNext, pending, retained, early]) {
        await prisma.$transaction(tx => queue.admitPaid(tx, row.id));
      }
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: upNext.id } })).lane).toBe('UP_NEXT');
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: pending.id } })).lane).toBe('PENDING');
      const waitingIds = [upNext.id, pending.id, retained.id, early.id];
      expect(await prisma.customOrderLedgerAllocation.count({ where: {
        customOrderId: { in: waitingIds },
        allocationType: { in: ['BRAND_ACCEPTANCE_PORTION', 'FINAL_COMPLETION_PORTION'] },
      } })).toBe(0);
      const firstWaiting = await prisma.customOrder.findUniqueOrThrow({ where: { id: upNext.id } });
      expect(firstWaiting.queueExpiresAt!.getTime() - firstWaiting.queuedAt!.getTime()).toBe(42 * day);
      const reminderRows = await prisma.customOrderNotificationOutbox.findMany({
        where: { customOrderId: upNext.id, status: 'PENDING',
          OR: [48, 24, 5].map(h => ({ payloadJson: { path: ['stage'], equals: `QUEUE_EXPIRY_${h}` } })),
        },
      });
      expect(reminderRows).toHaveLength(6);
      for (const h of [48, 24, 5]) {
        expect(reminderRows.filter(row => +row.availableAt === +firstWaiting.queueExpiresAt! - h * hour)).toHaveLength(2);
      }
      const retainExpiry = timeAt(36 * hour);
      await prisma.customOrder.update({ where: { id: retained.id }, data: { queueExpiresAt: retainExpiry } });
      await queue.retain(buyerId, retained.id);
      const kept = await prisma.customOrder.findUniqueOrThrow({ where: { id: retained.id } });
      expect(kept.queueExpiresAt?.getTime()).toBe(+retainExpiry + 42 * day);
      expect(kept.retainCount).toBe(1);
      await expect(queue.retain(buyerId, retained.id)).rejects.toThrow('CUSTOM_ORDER_RETAIN_WINDOW_CLOSED');
      await prisma.customOrder.updateMany({ where: { id: { in: [upNext.id, pending.id] } }, data: { queueExpiresAt: timeAt(-hour) } });
      await prisma.customOrder.update({ where: { id: early.id }, data: { queueExpiresAt: timeAt(5 * hour) } });
      await expect(queue.retain(buyerId, early.id)).rejects.toThrow('CUSTOM_ORDER_RETAIN_WINDOW_CLOSED');
      await queue.sweep();
      await queue.sweep();
      for (const row of [upNext, pending]) {
        const expired = await prisma.customOrder.findUniqueOrThrow({ where: { id: row.id } });
        expect(expired.lane).toBe('TERMINAL');
        expect(expired.status).toBe('REFUND_IN_PROGRESS');
        expect(expired.cancellationActorType).toBe('SYSTEM');
        const requests = await prisma.customOrderQueueRefund.findMany({ where: { customOrderId: row.id } });
        expect(requests).toHaveLength(1);
        expect(Number(requests[0].amount)).toBe(950);
        expect(await prisma.customOrderNotificationOutbox.count({ where: {
          customOrderId: row.id, status: 'SKIPPED',
          OR: [48, 24, 5].map(h => ({ payloadJson: { path: ['stage'], equals: `QUEUE_EXPIRY_${h}` } })),
        } })).toBe(6);
      }
      for (const row of [retained, early]) {
        expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('QUEUED');
        expect(await prisma.customOrderQueueRefund.count({ where: { customOrderId: row.id } })).toBe(0);
      }

      const progressIds: string[] = [];
      for (const [row, status, stage] of [
        [production, 'IN_PRODUCTION', 'DESIGN_MODE'],
        [delivery, 'IN_TRANSIT', 'READY_FOR_DELIVERY'],
      ] as const) {
        await prisma.customOrder.update({ where: { id: row.id }, data: {
          status, lane: status === 'IN_TRANSIT' ? 'IN_DELIVERY' : 'ACTIVE',
          promisedProductionAt: timeAt(-3 * day), promisedDeliveryAt: timeAt(-day),
          lastBrandProgressUpdateAt: timeAt(-2 * day), currentProgressStage: stage,
        } });
        const event = await prisma.customOrderProgressEvent.create({ data: {
          customOrderId: row.id, stage, changedById: ownerId,
          changedAt: timeAt(-3 * day), staleThresholdAt: timeAt(-day),
        } });
        progressIds.push(event.id);
      }
      await cron.notifyOnStaleOperationalStatuses();
      await cron.notifyOnStaleOperationalStatuses();
      for (const row of [production, delivery]) {
        expect(await prisma.customOrderNotificationOutbox.count({ where: {
          customOrderId: row.id, recipientId: buyerId,
          notificationType: 'CUSTOM_ORDER_STALE_STAGE_WARNING',
        } })).toBe(1);
      }
      await cron.warnOnStaleProgressStages();
      expect(await prisma.customOrderProgressEvent.count({ where: {
        id: { in: progressIds }, staleBuyerWarnedAt: { not: null },
      } })).toBe(2);
      await prisma.customOrderProgressEvent.updateMany({ where: { id: { in: progressIds } }, data: { staleBuyerWarnedAt: timeAt(-25 * hour) } });
      await cron.escalatePersistentlyStaleStages();
      await cron.escalatePersistentlyStaleStages();
      expect(await prisma.customOrderProgressEvent.count({ where: {
        id: { in: progressIds }, adminEscalatedAt: { not: null },
      } })).toBe(2);
      for (const row of [production, delivery]) {
        expect(await prisma.customOrderTimelineEvent.count({ where: {
          customOrderId: row.id, eventType: 'ADMIN_ESCALATED',
          payloadJson: { path: ['reason'], equals: 'STALE_STAGE' },
        } })).toBe(1);
      }

      await prisma.customOrder.updateMany({ where: { id: { in: [completed.id, disputed.id, awaitingConsent.id] } }, data: {
        status: 'DELIVERED_PENDING_BUYER_CONFIRMATION', lane: 'IN_DELIVERY',
        deliveredAt: timeAt(-2 * day), buyerAcceptanceWindowEndsAt: timeAt(-hour),
      } });
      const dispute = await prisma.customOrderDispute.create({ data: {
        customOrderId: disputed.id, openedById: buyerId, reasonType: 'OTHER',
        buyerStatement: 'Synthetic unresolved delivery issue',
        openedAt: timeAt(-2 * day), claimDueAt: timeAt(-hour),
      } });
      await prisma.customOrderDispute.create({ data: {
        customOrderId: awaitingConsent.id, openedById: buyerId, reasonType: 'OTHER',
        buyerStatement: 'Synthetic mediation awaits consent',
        status: 'AWAITING_PARTY_CONSENT', openedAt: timeAt(-day),
      } });
      await cron.escalateUnclaimedDisputes();
      await cron.escalateUnclaimedDisputes();
      const escalated = await prisma.customOrderDispute.findUniqueOrThrow({ where: { id: dispute.id } });
      expect(escalated.escalationCount).toBe(1);
      expect(await prisma.customOrderNotificationOutbox.count({ where: {
        customOrderId: disputed.id, recipientId: adminId,
        notificationType: 'CUSTOM_ORDER_DISPUTE_UNCLAIMED',
      } })).toBe(1);
      await cron.autoCompleteExpiredAcceptanceWindows();
      await cron.autoCompleteExpiredAcceptanceWindows();
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: completed.id } })).status).toBe('COMPLETED');
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: disputed.id } })).status).toBe('DELIVERED_PENDING_BUYER_CONFIRMATION');
      expect((await prisma.customOrder.findUniqueOrThrow({ where: { id: awaitingConsent.id } })).status).toBe('DELIVERED_PENDING_BUYER_CONFIRMATION');
      for (const [row, expectedStatus] of [[completed, 'PAYOUT_ELIGIBLE'], [disputed, 'HELD'], [awaitingConsent, 'HELD']] as const) {
        const allocation = await prisma.customOrderLedgerAllocation.findFirstOrThrow({ where: {
          customOrderId: row.id, allocationType: 'FINAL_COMPLETION_PORTION',
        } });
        expect(allocation.status).toBe(expectedStatus);
        expect(allocation.payoutId).toBeNull();
        expect(allocation.paidOutAt).toBeNull();
      }
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFixtureFetch;
    }
  }, 120000);

  it('filters active dispute work before pagination without changing legacy queue or global counts', async () => {
    const order = await paidOrder();
    const marker = 'OPQueueFixture-' + randomUUID();
    await prisma.customOrder.update({ where: { id: order.id }, data: { sourceTitleSnapshot: marker } });
    const actor = randomUUID(), otherActor = randomUUID();
    const disputes = new CustomOrderDisputeService(prisma as any, new CustomOrderRefundService(queue),
      { enqueueNotification: async () => undefined } as any);
    const now = Date.now();
    const data = [
      ...Array.from({length: 21}, (_, index) => ({
        id: randomUUID(), customOrderId: order.id, openedById: buyerId,
        reasonType: 'OTHER' as const, status: index % 2 ? 'RESOLVED' as const : 'CLOSED' as const,
        openedAt: new Date(now - 10 * 86400000), claimDueAt: new Date(now - 9 * 86400000),
      })),
      { id: randomUUID(), customOrderId: order.id, openedById: buyerId, reasonType: 'OTHER' as const,
        status: 'OPEN' as const, openedAt: new Date(now - 20000), claimDueAt: new Date(now - 10000) },
      { id: randomUUID(), customOrderId: order.id, openedById: buyerId, reasonType: 'OTHER' as const,
        status: 'ADMIN_REVIEW' as const, claimedByAdminId: actor, openedAt: new Date(now - 10000), claimDueAt: new Date(now + 10000) },
      { id: randomUUID(), customOrderId: order.id, openedById: buyerId, reasonType: 'OTHER' as const,
        status: 'AWAITING_PARTY_CONSENT' as const, claimedByAdminId: otherActor, openedAt: new Date(now), claimDueAt: new Date(now + 20000) },
    ];
    await prisma.customOrderDispute.createMany({ data });
    try {
      const parse = (activeOnly: string) => plainToInstance(QueryDisputeQueueDto, {activeOnly});
      expect(validateSync(parse('true'))).toHaveLength(0);
      expect(parse('true').activeOnly).toBe(true);
      expect(parse('false').activeOnly).toBe(false);
      expect(validateSync(parse('yes')).some(error => error.property === 'activeOnly')).toBe(true);
      const legacy = (await disputes.listQueue({search: marker, limit: 20}, actor)).data;
      const explicitFalse = (await disputes.listQueue({search: marker, limit: 20, activeOnly: false}, actor)).data;
      expect(legacy.items).toHaveLength(20);
      expect(legacy.items.every(item => ['RESOLVED','CLOSED'].includes(item.status))).toBe(true);
      expect(legacy.total).toBe(24);
      expect(explicitFalse.total).toBe(legacy.total);
      expect(explicitFalse.items.every(item => ['RESOLVED','CLOSED'].includes(item.status))).toBe(true);
      const active = (await disputes.listQueue({search: marker, limit: 2, activeOnly: true}, actor)).data;
      expect(active.total).toBe(3);
      expect(active.items.map(item => item.id)).toEqual([data[21].id, data[22].id]);
      expect(active.counts).toEqual(legacy.counts);
      const pageTwo = (await disputes.listQueue({search: marker, page: 2, limit: 2, activeOnly: true}, actor)).data;
      expect(pageTwo.items.map(item => item.id)).toEqual([data[23].id]);
      const mine = (await disputes.listQueue({search: marker, ownership: 'mine', activeOnly: true}, actor)).data;
      expect(mine.items.map(item => item.id)).toEqual([data[22].id]);
      const overdue = (await disputes.listQueue({search: marker, ownership: 'overdue', activeOnly: true}, actor)).data;
      expect(overdue.items.map(item => item.id)).toEqual([data[21].id]);
      const terminal = (await disputes.listQueue({search: marker, status: 'RESOLVED', activeOnly: true}, actor)).data;
      expect(terminal.total).toBe(0);
      expect(terminal.items).toHaveLength(0);
      expect(await prisma.customOrderDispute.count({where:{customOrderId:order.id}})).toBe(24);
    } finally {
      await prisma.customOrderDispute.deleteMany({where:{customOrderId:order.id}});
      await prisma.customOrder.delete({where:{id:order.id}});
    }
  }, 30000);

  it('OP01: filters assigned, mine, others, unclaimed and overdue across tied disposable PostgreSQL pages', async () => {
    // Both existing mandatory CI steps migrate isolated queue databases:
    // verify-subscription-queue-postgres.cjs uses a random UUID + UTC option;
    // the later explicit integration step uses the exact CI run/attempt.
    const url = new URL(databaseUrl!);
    const source = new URL(process.env.DATABASE_URL ?? '');
    const expectedDatabase = `/wiez_queue_validation_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT}`;
    const randomHarness = /^\/wiez_queue_validation_[a-f0-9]{32}$/.test(url.pathname) &&
      [...url.searchParams.keys()].length === 1 &&
      url.searchParams.get('options') === '-c timezone=UTC' && source.href === url.href;
    const runHarness = url.pathname === expectedDatabase && !url.search &&
      source.pathname === '/postgres' && !source.search && !source.hash &&
      source.protocol === url.protocol && source.hostname === url.hostname &&
      source.port === url.port && source.username === url.username && source.password === url.password &&
      process.env.RUN_WAVE0_CONCURRENCY_PG_TESTS === '1';
    if (process.env.GITHUB_ACTIONS !== 'true' || process.env.THREADLY_PRISMA_SKIP_SEED !== 'true' ||
        url.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        !/^\/wiez_queue_validation_\d+_\d+$/.test(expectedDatabase) || url.hash ||
        url.username !== 'postgres' || url.password !== 'ci-disposable-only' || url.port !== '5432' ||
        !(randomHarness || runHarness)) {
      throw new Error('OP01 requires the dedicated migrated CI loopback queue database');
    }
    const actualDatabase = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database()::text AS name`;
    expect(actualDatabase).toEqual([{ name: url.pathname.slice(1) }]);
    const marker = 'OP01Ownership-' + randomUUID();
    const actor = randomUUID(), otherActor = randomUUID();
    const noSideEffects = new Proxy({}, { get() { throw new Error('No side effects permitted in worklist proof'); } });
    const disputes = new CustomOrderDisputeService(prisma as any, noSideEffects as any, noSideEffects as any);
    const previousFetch = global.fetch;
    const forbiddenFetch = jest.fn(async () => { throw new Error('Provider call forbidden in worklist proof'); });
    global.fetch = forbiddenFetch as any;
    let orderId: string | undefined;
    try {
      const order = await prisma.customOrder.create({ data: {
        brandId, buyerId, configurationId, configurationVersionId, sourceType: 'DESIGN',
        sourceId: randomUUID(), sourceTitleSnapshot: marker,
        baseProductionChargeSnapshot: 1000, fabricCostPerYardSnapshot: 0, computedYards: 0,
        internalPriceBreakdownJson: {}, buyerPriceSummaryJson: {}, measurementSnapshotJson: {},
        measurementConfirmedAt: new Date(), productionLeadDaysSnapshot: 3,
        deliveryMinDaysSnapshot: 1, deliveryMaxDaysSnapshot: 2,
      } });
      orderId = order.id;
      const now = Date.now(), day = 86400000;
      const oldClaim = new Date(now - 20 * day), recentClaim = new Date(now - day);
      const openedAt = new Date(now - 30 * day), claimDueAt = new Date(now - 29 * day);
      const pastDue = new Date(now - day), futureDue = new Date(now + 30 * day);
      const base = { customOrderId: order.id, openedById: buyerId, reasonType: 'OTHER' as const, openedAt, claimDueAt };
      const unclaimed = Array.from({length: 25}, () => ({...base, id: randomUUID(), status: 'OPEN' as const}));
      const mine = Array.from({length: 26}, (_, i) => ({
        ...base, id: randomUUID(), status: 'ADMIN_REVIEW' as const, claimedByAdminId: actor,
        claimedAt: oldClaim, decisionDueAt: i < 12 ? pastDue : futureDue,
      }));
      const others = Array.from({length: 23}, (_, i) => ({
        ...base, id: randomUUID(), status: 'AWAITING_PARTY_CONSENT' as const, claimedByAdminId: otherActor,
        claimedAt: i < 10 ? oldClaim : recentClaim, decisionDueAt: null,
      }));
      const terminal = Array.from({length: 5}, (_, i) => ({
        ...base, id: randomUUID(), status: i % 2 ? 'RESOLVED' as const : 'CLOSED' as const,
        claimedByAdminId: actor, claimedAt: oldClaim, decisionDueAt: pastDue,
      }));
      const allRows = [...unclaimed, ...mine, ...others, ...terminal];
      const baseline = (await disputes.listQueue({search: marker, activeOnly: true}, actor)).data;
      expect(baseline.total).toBe(0);
      await prisma.customOrderDispute.createMany({ data: allRows });
      const expectedCounts = {
        unclaimed: baseline.counts.unclaimed + 25,
        mine: baseline.counts.mine + 26,
        overdue: baseline.counts.overdue + 47,
      };
      const modes = [
        {ownership: undefined, rows: [...unclaimed, ...mine, ...others]},
        {ownership: 'assigned', rows: [...mine, ...others]},
        {ownership: 'mine', rows: mine},
        {ownership: 'others', rows: others},
        {ownership: 'unclaimed', rows: unclaimed},
        {ownership: 'overdue', rows: [...unclaimed, ...mine.slice(0, 12), ...others.slice(0, 10)]},
      ] as const;
      for (const {ownership, rows} of modes) {
        const expected = rows.map(row => row.id).sort();
        const actual: string[] = [];
        const dto = plainToInstance(QueryDisputeQueueDto, {activeOnly: 'true', ownership, page: '1', limit: '20'});
        expect(validateSync(dto)).toHaveLength(0);
        const pages = Math.ceil(expected.length / 20);
        for (let page = 1; page <= pages + 1; page++) {
          const result = (await disputes.listQueue({search: marker, activeOnly: true, ownership, page, limit: 20}, actor)).data;
          expect(result.total).toBe(expected.length);
          expect(result.counts).toEqual(expectedCounts);
          expect(result.page).toBe(page);
          expect(result.items.map(row => row.id)).toEqual(expected.slice((page - 1) * 20, page * 20));
          if (ownership === 'overdue') {
            expect(result.items.every(row => row.claimOverdue || row.decisionOverdue)).toBe(true);
          }
          actual.push(...result.items.map(row => row.id));
        }
        expect(actual).toEqual(expected);
        expect(new Set(actual).size).toBe(expected.length);
      }
      expect(validateSync(plainToInstance(QueryDisputeQueueDto, {ownership: 'invalid'})).some(error => error.property === 'ownership')).toBe(true);
      const terminalOnly = (await disputes.listQueue({search: marker, activeOnly: true, status: 'RESOLVED', ownership: 'assigned'}, actor)).data;
      expect(terminalOnly.items).toEqual([]);
      expect(terminalOnly.total).toBe(0);
      expect(await prisma.customOrderDispute.count({where:{customOrderId:order.id}})).toBe(79);
      expect(forbiddenFetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = previousFetch;
      if (orderId) {
        await prisma.customOrderDispute.deleteMany({where:{customOrderId:orderId}});
        await prisma.customOrder.delete({where:{id:orderId}});
      }
    }
  }, 30000);

  it('OP01: filters verification and payout ownership across tied disposable PostgreSQL pages without actions', async () => {
    // Both existing mandatory CI steps migrate isolated queue databases:
    // verify-subscription-queue-postgres.cjs uses a random UUID + UTC option;
    // the later explicit integration step uses the exact CI run/attempt.
    const url = new URL(databaseUrl!);
    const source = new URL(process.env.DATABASE_URL ?? '');
    const expectedDatabase = `/wiez_queue_validation_${process.env.GITHUB_RUN_ID}_${process.env.GITHUB_RUN_ATTEMPT}`;
    const randomHarness = /^\/wiez_queue_validation_[a-f0-9]{32}$/.test(url.pathname) &&
      [...url.searchParams.keys()].length === 1 &&
      url.searchParams.get('options') === '-c timezone=UTC' && source.href === url.href;
    const runHarness = url.pathname === expectedDatabase && !url.search &&
      source.pathname === '/postgres' && !source.search && !source.hash &&
      source.protocol === url.protocol && source.hostname === url.hostname &&
      source.port === url.port && source.username === url.username && source.password === url.password &&
      process.env.RUN_WAVE0_CONCURRENCY_PG_TESTS === '1';
    if (process.env.GITHUB_ACTIONS !== 'true' || process.env.THREADLY_PRISMA_SKIP_SEED !== 'true' ||
        url.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
        !/^\/wiez_queue_validation_\d+_\d+$/.test(expectedDatabase) || url.hash ||
        url.username !== 'postgres' || url.password !== 'ci-disposable-only' || url.port !== '5432' ||
        !(randomHarness || runHarness)) {
      throw new Error('OP01 requires the dedicated migrated CI loopback queue database');
    }
    const actualDatabase = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database()::text AS name`;
    expect(actualDatabase).toEqual([{ name: url.pathname.slice(1) }]);
    const marker = 'OP01VerificationPayout-' + randomUUID();
    const actor = randomUUID(), other = randomUUID();
    const noActions = new Proxy({}, { get() { throw new Error('No side effects permitted in read-only worklist proof'); } });
    const verification = new BrandVerificationService(prisma as any, noActions as any, noActions as any, noActions as any, noActions as any, noActions as any);
    const payouts = new AdminPayoutsService(prisma as any, noActions as any, noActions as any, noActions as any);
    const previousFetch = global.fetch;
    const forbiddenFetch = jest.fn(async () => { throw new Error('Provider calls forbidden in ownership proof'); });
    global.fetch = forbiddenFetch as any;
    const time = new Date('2026-09-01T10:00:00.000Z');
    const brandRows = [
      ...Array.from({length: 25}, () => ({status: 'PENDING' as const, reviewer: null, kind: 'unclaimed'})),
      ...Array.from({length: 26}, (_, i) => ({status: i % 2 ? 'IN_REVIEW' as const : 'ADDITIONAL_INFO_REQUESTED' as const, reviewer: actor, kind: 'mine'})),
      ...Array.from({length: 24}, (_, i) => ({status: i % 2 ? 'IN_REVIEW' as const : 'ADDITIONAL_INFO_REQUESTED' as const, reviewer: other, kind: 'others'})),
      {status: 'PENDING' as const, reviewer: actor, kind: 'unknown'},
      {status: 'IN_REVIEW' as const, reviewer: null, kind: 'unknown'},
      {status: 'APPROVED' as const, reviewer: actor, kind: 'terminal'},
    ].map(row => ({...row, id: randomUUID(), ownerId: randomUUID()}));
    const payoutBrand = brandRows[0].id;
    const payoutRows = (['PENDING_APPROVAL', 'RECONCILIATION_REVIEW'] as const).flatMap(status => [
      ...Array.from({length: 25}, () => ({status, reviewer: null, kind: 'unclaimed'})),
      ...Array.from({length: 26}, () => ({status, reviewer: actor, kind: 'mine'})),
      ...Array.from({length: 24}, () => ({status, reviewer: other, kind: 'others'})),
    ]).map(row => ({...row, id: randomUUID(), brandId: payoutBrand}));
    const extras = [
      {id: randomUUID(), brandId: payoutBrand, status: 'PAID' as const, reviewer: actor, kind: 'terminal'},
      {id: randomUUID(), brandId: brandId, status: 'PENDING_APPROVAL' as const, reviewer: actor, kind: 'foreign'},
    ];
    const allPayouts = [...payoutRows, ...extras];
    const expectedIds = (rows: Array<{id: string;kind: string}>, ownership: AdminQueueOwnership | undefined) => rows
      .filter(row => !ownership || (ownership === AdminQueueOwnership.Assigned ? ['mine','others'].includes(row.kind) : row.kind === ownership))
      .map(row => row.id).sort();
    const ownershipModes = [undefined, AdminQueueOwnership.Mine, AdminQueueOwnership.Others, AdminQueueOwnership.Assigned, AdminQueueOwnership.Unclaimed] as const;
    const verifyPages = async (expected: string[], fetchPage: (cursor?: string) => Promise<{items: Array<{id: string}>; nextCursor?: string}>) => {
      const actual: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < Math.max(1, Math.ceil(expected.length / 20)); page++) {
        const result = await fetchPage(cursor);
        const ids = expected.slice(page * 20, (page + 1) * 20);
        expect(result.items.map(row => row.id)).toEqual(ids);
        const next = expected.length > (page + 1) * 20 ? ids[ids.length - 1] : undefined;
        expect(result.nextCursor).toBe(next);
        actual.push(...result.items.map(row => row.id));
        cursor = result.nextCursor;
      }
      expect(actual).toEqual(expected);
      expect(new Set(actual).size).toBe(expected.length);
    };
    try {
      const initialPending = (await verification.getQueue({search: marker})).totalPending;
      await prisma.user.createMany({data: [
        ...[actor, other].map(id => ({id, username: id, email: id+'@example.invalid', role: 'Admin' as const})),
        ...brandRows.map(row => ({id: row.ownerId, username: row.ownerId, email: row.ownerId+'@example.invalid', type:'BRAND' as const})),
      ]});
      await prisma.brand.createMany({data: brandRows.map(row => ({
        id: row.id, ownerId: row.ownerId, name: marker, verificationStatus: row.status,
        verificationReviewedById: row.reviewer, verificationSubmittedAt: time,
      }))});
      await prisma.payout.createMany({data: allPayouts.map(row => ({
        id: row.id, brandId: row.brandId, status: row.status, assignedAdminId: row.reviewer, amount: 100, createdAt: time,
      }))});
      const active = brandRows.filter(row => row.kind !== 'terminal');
      for (const ownership of ownershipModes) {
        await verifyPages(expectedIds(active, ownership), async cursor => {
          const result = await verification.getQueue({search: marker, limit: 20, ownership, actorId: actor, cursor});
          expect(result.totalPending).toBe(initialPending + 26);
          return result;
        });
        for (const status of ['PENDING_APPROVAL','RECONCILIATION_REVIEW'] as const) {
          const rows = payoutRows.filter(row => row.status === status);
          await verifyPages(expectedIds(rows, ownership), cursor => payouts.list({brandId: payoutBrand, status, take: 20, ownership, actorId: actor, cursor}));
        }
      }
      await verifyPages([], cursor => verification.getQueue({search: marker, status: 'APPROVED', ownership: AdminQueueOwnership.Mine, actorId: actor, cursor, limit: 20}));
      await verifyPages([], cursor => verification.getQueue({search: marker+'-absent', ownership: AdminQueueOwnership.Assigned, actorId: actor, cursor, limit: 20}));
      await verifyPages([], cursor => payouts.list({brandId: randomUUID(), status:'PENDING_APPROVAL', ownership: AdminQueueOwnership.Assigned, actorId: actor, cursor, take: 20}));
      await expect(verification.getQueue({ownership: AdminQueueOwnership.Mine})).rejects.toThrow('Authenticated administrator required');
      await expect(payouts.list({ownership: AdminQueueOwnership.Mine})).rejects.toThrow('Authenticated administrator required');
      const pipe = new OptionalEnumPipe(AdminQueueOwnership);
      await expect(pipe.transform('invalid', {type:'query', data:'ownership'})).rejects.toThrow();
      expect(await prisma.brand.count({where:{id:{in:brandRows.map(row=>row.id)}}})).toBe(brandRows.length);
      expect(await prisma.payout.count({where:{id:{in:allPayouts.map(row=>row.id)}}})).toBe(allPayouts.length);
      expect(forbiddenFetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = previousFetch;
      await prisma.payout.deleteMany({where:{id:{in:allPayouts.map(row=>row.id)}}});
      await prisma.brand.deleteMany({where:{id:{in:brandRows.map(row=>row.id)}}});
      await prisma.user.deleteMany({where:{id:{in:[actor,other,...brandRows.map(row=>row.ownerId)]}}});
    }
  }, 30000);

  it('releases a paid priority fee once only when the protected queue slot activates, then holds the late delivery dispute without a separate jump refund', async () => {
    const priorityBrandId = randomUUID(), priorityOwnerId = randomUUID();
    const reference = `priority-activation-fixture-${randomUUID()}`;
    const previousFetch = global.fetch;
    const forbiddenFetch = jest.fn(async () => { throw new Error('External provider calls are forbidden in queue activation proof'); });
    global.fetch = forbiddenFetch as any;
    try {
      await prisma.user.create({ data: { id: priorityOwnerId, username: `owner-${priorityOwnerId}`,
        email: `${priorityOwnerId}@example.invalid`, type: 'BRAND' } });
      await prisma.brand.create({ data: { id: priorityBrandId, ownerId: priorityOwnerId,
        name: 'Priority activation fixture', verificationStatus: 'APPROVED',
        storePublishedAt: new Date('2026-10-01T00:00:00Z'), activeOrderCapOverride: 0, queueJumpEnabled: true } });
      await prisma.brandSubscription.create({ data: { brandId: priorityBrandId, tierKey: 'ARU',
        priceSnapshotNgn: 30000, status: 'ACTIVE', currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 86400000) } });
      const basis = await prisma.customFabricRuleBasis.create({ data: { label: 'Priority activation fixture', brandId: priorityBrandId } });
      const sourceId = randomUUID();
      const cfg = await prisma.customOrderConfiguration.create({ data: {
        brandId: priorityBrandId, sourceType: 'DESIGN', sourceId, title: 'Priority activation fixture',
        fabricRuleBasisId: basis.id, baseProductionCharge: 1000, fabricCostPerYard: 0,
        productionLeadDays: 3, deliveryMinDays: 1, deliveryMaxDays: 2, deliveryScope: 'NG',
        revisionPolicy: 'Fixture', returnPolicy: 'Fixture', defectPolicy: 'Fixture', fabricSourcingMode: 'BRAND_SOURCED',
      } });
      const version = await prisma.customOrderConfigurationVersion.create({ data: {
        configurationId: cfg.id, version: 1, snapshotJson: {}, createdById: priorityOwnerId,
      } });
      await prisma.paymentAttempt.create({ data: {
        reference, provider: 'PAYSTACK', providerMode: 'test', paymentMethod: 'PAYSTACK', status: 'PAID',
        amount: 2300, currency: 'NGN', buyerId, subjectType: 'UNIFIED_CHECKOUT',
        paystackMerchantId: 'fixture', paystackEnvironment: 'test',
      } });
      const make = (jump: number, paymentReference = reference) => prisma.customOrder.create({ data: {
        brandId: priorityBrandId, buyerId, configurationId: cfg.id, configurationVersionId: version.id,
        sourceType: 'DESIGN', sourceId, sourceTitleSnapshot: 'Priority activation fixture',
        paymentStatus: 'PAID', paymentMethod: 'PAYSTACK', paymentReference,
        baseProductionChargeSnapshot: 1000, fabricCostPerYardSnapshot: 0, computedYards: 0,
        internalPriceBreakdownJson: {}, buyerPriceSummaryJson: { outfitTotal: '1000.00', delivery: '50.00',
          queueJumpFee: jump.toFixed(2), grandTotal: (1050 + jump).toFixed(2) },
        measurementSnapshotJson: {}, measurementConfirmedAt: new Date(),
        productionLeadDaysSnapshot: 3, deliveryMinDaysSnapshot: 1, deliveryMaxDaysSnapshot: 2,
      } });
      const ordinary = await make(0), priority = await make(200);
      const find = (id: string) => prisma.customOrder.findUniqueOrThrow({ where: { id } });
      const jumpAllocations = () => prisma.customOrderLedgerAllocation.findMany({
        where: { customOrderId: priority.id, allocationType: 'JUMP_FEE' },
      });
      const jumpKey = `ledger:custom-order:${priority.id}:jump_release`;
      const jumpJournals = () => prisma.ledgerTransaction.findMany({
        where: { idempotencyKey: jumpKey }, include: { entries: { include: { account: true } } },
      });
      const assertHeld = async () => {
        expect(await jumpAllocations()).toHaveLength(0);
        expect(await jumpJournals()).toHaveLength(0);
        expect((await find(priority.id)).activatedAt).toBeNull();
      };
      const drain = () => prisma.$transaction(async tx => {
        const now = await queue.lockBrand(tx, priorityBrandId);
        await queue.drain(tx, priorityBrandId, now);
      }, { timeout: 15000 });
      await prisma.$transaction(tx => queue.admitPaid(tx, ordinary.id));
      await prisma.$transaction(tx => queue.admitPaid(tx, priority.id));
      expect((await find(ordinary.id)).lane).toBe('UP_NEXT');
      expect((await find(priority.id)).lane).toBe('PENDING');
      const capture = await prisma.ledgerTransaction.findUniqueOrThrow({
        where: { idempotencyKey: `ledger:custom-order:${priority.id}:payment_received` },
      });
      expect(Number(capture.totalAmount)).toBe(1250);
      await assertHeld();
      // Free one capacity slot in the disposable fixture: the protected ordinary slot goes first.
      await prisma.brand.update({ where: { id: priorityBrandId }, data: { activeOrderCapOverride: 1 } });
      await drain();
      expect((await find(ordinary.id)).lane).toBe('ACTIVE');
      expect((await find(priority.id)).lane).toBe('UP_NEXT');
      await assertHeld();
      // The next capacity slot becomes available. Contending workers share the same brand lock.
      await prisma.brand.update({ where: { id: priorityBrandId }, data: { activeOrderCapOverride: 2 } });
      await Promise.all([drain(), drain()]);
      const activated = await find(priority.id);
      expect(activated.lane).toBe('ACTIVE');
      expect(activated.status).toBe('ACCEPTED');
      expect(activated.activatedAt).not.toBeNull();
      expect(activated.promisedProductionAt!.getTime() - activated.activatedAt!.getTime()).toBe(3 * 86400000);
      expect(activated.promisedDeliveryAt!.getTime() - activated.activatedAt!.getTime()).toBe(5 * 86400000);
      await prisma.$transaction(tx => queue.admitPaid(tx, priority.id));
      await drain();
      const allocations = await jumpAllocations();
      expect(allocations).toHaveLength(1);
      expect(allocations[0].status).toBe('PAYOUT_ELIGIBLE');
      expect(Number(allocations[0].amount)).toBe(200);
      expect(Number(allocations[0].commissionAmount)).toBe(20);
      expect(Number(allocations[0].netBrandAmount)).toBe(180);
      const journals = await jumpJournals();
      expect(journals).toHaveLength(1);
      expect(Number(journals[0].totalAmount)).toBe(200);
      expect(journals[0].entries.map(e => [e.account.code, e.direction, Number(e.amount)]).sort()).toEqual([
        ['SYSTEM:CUSTOM_ORDER_ESCROW', 'DEBIT', 200],
        ['SYSTEM:PLATFORM_COMMISSION_REVENUE', 'CREDIT', 20],
        [`BRAND_WALLET:${priorityBrandId}`, 'CREDIT', 180],
      ].sort());
      expect((await find(priority.id)).activatedAt).toEqual(activated.activatedAt);
      expect(await prisma.customOrderQueueRefund.count({ where: { customOrderId: priority.id } })).toBe(0);

      // Continue the SAME paid-priority fixture through ordinary fulfillment. A paid jump
      // buys queue activation, not a separate post-activation refund or delivery guarantee.
      const db = prisma as any;
      const ledger = new LedgerService(db), balance = new BrandBalanceService(db);
      const notice = jest.fn(async () => undefined);
      const permission = new BrandPermissionService(db);
      const refundService = new CustomOrderRefundService(queue);
      const orders = new CustomOrdersService(db, null as any, { enqueueNotification: notice } as any,
        refundService, ledger, new CustomOrderAccessService(db, permission), null as any, balance,
        undefined, undefined, queue);
      const cron = new CustomOrderOpsCronService(db, { enqueueNotification: notice } as any,
        refundService, null as any, null as any, ledger, queue);
      const finalHeld = () => prisma.customOrderLedgerAllocation.findFirstOrThrow({
        where: { customOrderId: priority.id, allocationType: 'FINAL_COMPLETION_PORTION' },
      });
      const financialJournal = () => prisma.ledgerTransaction.findMany({
        where: { referenceId: priority.id }, orderBy: { id: 'asc' },
      });
      for (const stage of [
        CustomOrderProgressStage.FABRIC_AND_PIECE_PURCHASE_GATHERING,
        CustomOrderProgressStage.DESIGN_MODE,
        CustomOrderProgressStage.FINAL_TOUCHES_AND_PACKAGING,
        CustomOrderProgressStage.READY_FOR_DELIVERY,
      ]) await orders.updateBrandProgressStage(priorityOwnerId, priorityBrandId, priority.id, { stage });
      await orders.updateLifecycleStatus(priorityOwnerId, priorityBrandId, priority.id, { status: CustomOrderStatus.IN_TRANSIT });
      expect((await find(priority.id)).lane).toBe('IN_DELIVERY');
      const issue = { issueType: CustomOrderIssueType.NON_DELIVERY,
        description: 'Synthetic paid-priority order missed its delivery promise', evidenceJson: { photos: [] } };
      await expect(orders.reportIssue(buyerId, priority.id, issue)).rejects.toThrow('CUSTOM_ORDER_DELAY_DISPUTE_NOT_LATE_YET');

      // Age only this disposable order's delivery promise; never alter a live clock or record.
      const late = new Date(Date.now() - 3600000);
      await prisma.customOrder.update({ where: { id: priority.id }, data: { promisedDeliveryAt: late } });
      const beforeDispute = await financialJournal();
      expect((await finalHeld()).status).toBe('HELD');
      await expect(orders.reportIssue(ownerId, priority.id, issue)).rejects.toThrow('Custom order not found');
      await expect(orders.reportIssue(buyerId, priority.id, issue)).resolves.toMatchObject({ statusCode: 201 });
      await expect(orders.reportIssue(buyerId, priority.id, issue)).rejects.toThrow('CUSTOM_ORDER_DELAY_DISPUTE_ALREADY_DISPUTED');
      const held = await find(priority.id);
      expect(held).toMatchObject({ status: 'IN_TRANSIT', lane: 'IN_DELIVERY', paymentStatus: 'PAID',
        retentionHoldType: 'SUPPORT', adminInterventionReason: 'DELIVERY_OVERDUE', completedAt: null });
      expect(held.promisedDeliveryAt).toEqual(late);
      expect(await prisma.customOrderDispute.count({ where: { customOrderId: priority.id, reasonType: 'NON_DELIVERY' } })).toBe(1);
      expect(await prisma.customOrderIssue.count({ where: { customOrderId: priority.id, issueType: 'NON_DELIVERY' } })).toBe(1);
      expect(await prisma.customOrderTimelineEvent.count({ where: { customOrderId: priority.id,
        eventType: 'DISPUTE_CREATED', payloadJson: { path: ['basis'], equals: 'DELIVERY' },
      } })).toBe(1);
      expect(await financialJournal()).toEqual(beforeDispute);
      expect((await finalHeld()).status).toBe('HELD');

      // Rehearse a stale delivered projection while the same dispute is still open.
      // The real buyer confirmation and expiration sweep must both refuse completion.
      await prisma.customOrder.update({ where: { id: priority.id }, data: {
        status: 'DELIVERED_PENDING_BUYER_CONFIRMATION', lane: 'IN_DELIVERY',
        deliveredAt: new Date(Date.now() - 86400000), buyerAcceptanceWindowEndsAt: late,
      } });
      await expect(orders.confirmDelivery(buyerId, priority.id, {})).rejects.toThrow('CUSTOM_ORDER_ACTIVE_DISPUTE');
      await cron.autoCompleteExpiredAcceptanceWindows();
      await cron.autoCompleteExpiredAcceptanceWindows();
      const stillHeld = await find(priority.id);
      expect(stillHeld.status).toBe('DELIVERED_PENDING_BUYER_CONFIRMATION');
      expect(stillHeld.completedAt).toBeNull();
      expect((await finalHeld()).status).toBe('HELD');
      expect((await finalHeld()).paidOutAt).toBeNull();
      expect(await prisma.ledgerTransaction.count({ where: { idempotencyKey: `ledger:custom-order:${priority.id}:final_release` } })).toBe(0);
      expect(await prisma.customOrderQueueRefund.count({ where: { customOrderId: priority.id } })).toBe(0);
      expect(await jumpAllocations()).toEqual(allocations);
      const replayedJumpJournals = await jumpJournals();
      expect(replayedJumpJournals).toHaveLength(1);
      expect(replayedJumpJournals[0].id).toBe(journals[0].id);
      expect(replayedJumpJournals[0].entries.map(e => [e.account.code, e.direction, Number(e.amount)]).sort()).toEqual(
        journals[0].entries.map(e => [e.account.code, e.direction, Number(e.amount)]).sort(),
      );
      expect(await financialJournal()).toEqual(beforeDispute);

      // DISP-01: continue the exact live-method-created dispute, not a seeded
      // claimant or fabricated resolution. All actors and balances are disposable.
      const claimAdmin = randomUUID(), nextAdmin = randomUUID(), reviewerAdmin = randomUUID();
      await prisma.user.createMany({ data: [
        { id: claimAdmin, username: 'dispute-claim-'+claimAdmin, email: claimAdmin+'@example.invalid',
          type: 'REGULAR', status: 'ACTIVE', role: 'Admin' },
        { id: nextAdmin, username: 'dispute-next-'+nextAdmin, email: nextAdmin+'@example.invalid',
          type: 'REGULAR', status: 'ACTIVE', role: 'Admin' },
        { id: reviewerAdmin, username: 'dispute-review-'+reviewerAdmin, email: reviewerAdmin+'@example.invalid',
          type: 'REGULAR', status: 'ACTIVE', role: 'SuperAdmin' },
      ] });
      const issueCase = await prisma.customOrderDispute.findFirstOrThrow({
        where: { customOrderId: priority.id, reasonType: 'NON_DELIVERY' },
      });
      expect(issueCase.buyerStatement).toBe(issue.description);
      const recordedIssue = await prisma.customOrderIssue.findFirstOrThrow({
        where: { customOrderId: priority.id, issueType: 'NON_DELIVERY' },
      });
      expect(recordedIssue).toMatchObject({ openedById: buyerId, description: issue.description,
        evidenceJson: { photos: [], files: [], basis: 'DELIVERY' } });
      expect(issueCase.brandRespondByAt).not.toBeNull();
      expect(issueCase.claimDueAt).not.toBeNull();
      expect(issueCase.brandRespondByAt!.getTime() - issueCase.claimDueAt!.getTime()).toBe(19 * 3600000);
      const heldAllocation = await finalHeld();
      const assertDisputeFundsUnchanged = async () => {
        expect(await finalHeld()).toEqual(heldAllocation);
        expect(await financialJournal()).toEqual(beforeDispute);
        expect(await prisma.customOrderQueueRefund.count({ where: { customOrderId: priority.id } })).toBe(0);
        expect(await prisma.ledgerTransaction.count({ where: {
          idempotencyKey: `ledger:custom-order:${priority.id}:final_release`,
        } })).toBe(0);
        expect((await find(priority.id)).completedAt).toBeNull();
      };
      const realDisputes = new CustomOrderDisputeService(db, refundService, { enqueueNotification: notice } as any);
      await expect(orders.respondToBrandDispute(ownerId, priorityBrandId, priority.id, issueCase.id,
        { response: 'Unrelated maker cannot reply' })).rejects.toThrow();
      await orders.respondToBrandDispute(priorityOwnerId, priorityBrandId, priority.id, issueCase.id,
        { response: 'Synthetic maker response to the delivery concern' });
      await expect(orders.respondToBrandDispute(priorityOwnerId, priorityBrandId, priority.id, issueCase.id,
        { response: 'Duplicate response' })).rejects.toThrow('already submitted');
      await realDisputes.claim(issueCase.id, claimAdmin);
      await expect(realDisputes.claim(issueCase.id, nextAdmin)).rejects.toThrow('CUSTOM_ORDER_DISPUTE_CLAIMED_BY_ANOTHER_ADMIN');
      const claimed = await prisma.customOrderDispute.findUniqueOrThrow({ where: { id: issueCase.id } });
      expect(claimed.claimedByAdminId).toBe(claimAdmin);
      expect(claimed.decisionDueAt).toEqual(resolveDecisionDueAt(claimed.claimedAt!));
      expect((await realDisputes.getDispute(issueCase.id)).data.decisionDueAt).toEqual(claimed.decisionDueAt);
      await realDisputes.requestHandover(issueCase.id, claimAdmin, nextAdmin, 'Independent synthetic handover');
      await expect(realDisputes.decideHandover(issueCase.id, claimAdmin, { approve: true }))
        .rejects.toThrow('CUSTOM_ORDER_DISPUTE_HANDOVER_SELF_APPROVAL');
      await realDisputes.decideHandover(issueCase.id, reviewerAdmin, { approve: true });
      const assigned = await prisma.customOrderDispute.findUniqueOrThrow({ where: { id: issueCase.id } });
      expect(assigned).toMatchObject({ claimedByAdminId: nextAdmin, assignedAdminId: nextAdmin,
        handoverApprovedById: reviewerAdmin, decisionDueAt: claimed.decisionDueAt });
      await expect(realDisputes.proposeResolution(issueCase.id, claimAdmin,
        { resolution: 'NO_ACTION' }, { canRefund: false })).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NOT_YOURS');
      await expect(realDisputes.proposeResolution(issueCase.id, nextAdmin,
        { resolution: 'CANCEL_AND_REFUND' }, { canRefund: false })).rejects.toThrow('MISSING_PERMISSION_DISPUTES_REFUND');
      await assertDisputeFundsUnchanged();

      // Genuine service calls against a synthetic owner. Mail/token delivery
      // are stubbed; this is not a live authorization/MFA or device test.
      const request = { socket: {}, headers: {} } as any;
      const sanctions = new AdminBrandsService(db, {} as any, {} as any, {} as any);
      const localEmail = { getAppName: () => 'Synthetic test', send: jest.fn(async () => undefined) };
      const revoke = jest.fn(async () => undefined);
      const users = new AdminUsersService(db, {} as any, {} as any,
        { revokeAllRefreshTokens: revoke } as any, {} as any, localEmail as any);
      await sanctions.suspendBrand(priorityBrandId, 'Synthetic dispute suspension', reviewerAdmin, request);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: priorityOwnerId } })).status).toBe('SUSPENDED');
      expect((await prisma.brand.findUniqueOrThrow({ where: { id: priorityBrandId } })).isStoreOpen).toBe(false);
      await cron.autoCompleteExpiredAcceptanceWindows();
      await assertDisputeFundsUnchanged();
      await users.updateStatus(priorityOwnerId, 'ACTIVE', 'Synthetic dispute reactivation', reviewerAdmin, 'SuperAdmin', request);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: priorityOwnerId } })).status).toBe('ACTIVE');
      // Reactivation does not fabricate an operator's separate store reopen.
      expect((await prisma.brand.findUniqueOrThrow({ where: { id: priorityBrandId } })).isStoreOpen).toBe(false);
      await cron.autoCompleteExpiredAcceptanceWindows();
      await assertDisputeFundsUnchanged();
      expect(await prisma.adminAuditLog.count({ where: { actorUserId: reviewerAdmin,
        action: 'ADMIN_BRAND_SUSPEND', targetType: 'Brand', targetId: priorityBrandId } })).toBe(1);
      expect(await prisma.adminAuditLog.count({ where: { actorUserId: reviewerAdmin,
        action: 'ADMIN_USER_STATUS_UPDATE', targetType: 'User', targetId: priorityOwnerId } })).toBe(1);

      // Close the administrative review only, without releasing or refunding funds.
      await realDisputes.proposeResolution(issueCase.id, nextAdmin, { resolution: 'NO_ACTION',
        note: 'Synthetic non-money resolution; no provider' }, { canRefund: false });
      const outcome = await prisma.customOrderDispute.findUniqueOrThrow({ where: { id: issueCase.id } });
      expect(outcome).toMatchObject({ status: 'RESOLVED', resolution: 'NO_ACTION',
        resolvedByAdminId: nextAdmin, decisionDueAt: claimed.decisionDueAt });
      expect(outcome.resolvedAt).not.toBeNull();
      await expect(realDisputes.proposeResolution(issueCase.id, nextAdmin,
        { resolution: 'NO_ACTION' }, { canRefund: false })).rejects.toThrow('CUSTOM_ORDER_DISPUTE_NOT_ACTIVE');
      const audit = await prisma.adminAuditLog.findMany({ where: { targetType: 'CustomOrderDispute',
        targetId: issueCase.id } });
      expect(audit.map(row => [row.actorUserId, row.action, (row.metadata as any)?.step]).sort()).toEqual([
        [claimAdmin, 'ADMIN_DISPUTE_CLAIM', 'CLAIMED'],
        [claimAdmin, 'ADMIN_DISPUTE_ASSIGN', 'HANDOVER_REQUESTED'],
        [reviewerAdmin, 'ADMIN_DISPUTE_ASSIGN', 'HANDOVER_APPROVED'],
        [nextAdmin, 'ADMIN_DISPUTE_RESOLVE', 'RESOLVED'],
      ].sort());
      await assertDisputeFundsUnchanged();

      // Separate paid waiting cancellations are an internal request only. Each
      // has its own synthetic capture, no Paystack worker/dispatch or settlement.
      await prisma.brand.update({ where: { id: priorityBrandId }, data: { activeOrderCapOverride: 0 } });
      const permissionQueue = new CustomOrderQueueService(db, permission, finance, ledger, balance);
      const cancellationRows = [];
      for (const actor of ['BUYER','BRAND','SYSTEM'] as const) {
        const newReference = 'dispute-cancel-'+actor+'-'+randomUUID();
        const capture = await prisma.paymentAttempt.create({ data: {
          reference: newReference, provider: 'PAYSTACK', providerMode: 'test', paymentMethod: 'PAYSTACK',
          status: 'PAID', amount: 1050, currency: 'NGN', buyerId, subjectType: 'UNIFIED_CHECKOUT',
          paystackMerchantId: 'fixture', paystackEnvironment: 'test',
        } });
        const row = await make(0, newReference);
        await prisma.$transaction(tx => permissionQueue.admitPaid(tx, row.id));
        const waiting = await find(row.id);
        expect(['UP_NEXT','PENDING']).toContain(waiting.lane);
        expect(waiting.status).toBe('QUEUED');
        expect(await prisma.customOrderQueueRefund.count({ where: { customOrderId: row.id } })).toBe(0);
        const initialJournal = await prisma.ledgerTransaction.findMany({ where: { referenceId: row.id }, orderBy: { id: 'asc' } });
        await expect(permissionQueue.cancel(ownerId, row.id, 'Foreign brand')).rejects.toThrow();
        if (actor === 'SYSTEM') {
          await permissionQueue.cancel(undefined, row.id, 'Premature system expiry', undefined, 'SYSTEM');
          expect((await find(row.id)).status).toBe('QUEUED');
          // Age this exact disposable wait only; invoke the real scheduler.
          await prisma.customOrder.update({ where: { id: row.id }, data: { queueExpiresAt: late } });
          await permissionQueue.sweep();
          await permissionQueue.sweep();
        } else {
          const actorId = actor === 'BUYER' ? buyerId : priorityOwnerId;
          await permissionQueue.cancel(actorId, row.id, 'Synthetic '+actor+' cancellation');
          await permissionQueue.cancel(actorId, row.id, 'Synthetic repeated cancellation');
        }
        const cancelled = await find(row.id);
        expect(cancelled).toMatchObject({ lane: 'TERMINAL', status: 'REFUND_IN_PROGRESS',
          cancellationActorType: actor });
        const requested = await prisma.customOrderQueueRefund.findMany({ where: { customOrderId: row.id } });
        expect(requested).toHaveLength(1);
        expect(requested[0]).toMatchObject({ paymentAttemptId: capture.id,
          currency: 'NGN', status: 'REQUESTED', providerRefundId: null, attempts: 0 });
        expect(Number(requested[0].amount)).toBe(950); // 1050 captured - 100 disclosed garment charge
        expect(await prisma.customOrderLedgerAllocation.count({ where: { customOrderId: row.id,
          allocationType: 'PLACEMENT_CAPTURE', status: 'REVERSED' } })).toBe(1);
        expect((await prisma.paymentAttempt.findUniqueOrThrow({ where: { id: capture.id } })).status).toBe('PAID');
        expect(await prisma.ledgerTransaction.findMany({ where: { referenceId: row.id }, orderBy: { id: 'asc' } }))
          .toEqual(initialJournal);
        expect(await prisma.customOrderTimelineEvent.count({ where: { customOrderId: row.id,
          eventType: 'QUEUE_UPDATED', actorType: actor, payloadJson: { path: ['kind'], equals: 'QUEUE_CANCELLED' } } })).toBe(1);
        cancellationRows.push(row.id);
      }
      expect(new Set(cancellationRows).size).toBe(3);
      await assertDisputeFundsUnchanged();
      expect(forbiddenFetch).not.toHaveBeenCalled();
    } finally { global.fetch = previousFetch; }
  }, 90000);

});
