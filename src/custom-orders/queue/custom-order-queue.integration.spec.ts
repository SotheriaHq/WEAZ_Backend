import { issueTestRefundPermit, previewTestRefundPermit } from 'src/finance/sit-test-fee-refund-permit';
import { estimatePaystackLocalCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from 'src/payment/paystack-customer-fee';
import { AdminBrandsService } from 'src/admin/brands/admin-brands.service';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from '@prisma/client';
import { LedgerService } from 'src/finance/ledger.service';
import { SettlementSnapshotService } from 'src/finance/settlement-snapshot.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { CustomOrderQueueService } from './custom-order-queue.service';
import { CustomOrderQueueRefundsService } from './custom-order-queue-refunds.service';
import { CustomOrderDisputeService } from '../custom-order-dispute.service';
import { CustomOrderRefundService } from '../custom-order-refund.service';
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

  async function paidOrder(jump = 0) {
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
        paymentReference: attemptReference,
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

  it('admits exactly one owner-approved fresh TEST gross capture and posts only its net through the existing worker',async()=>{
    const saved=Object.fromEntries(['APP_ENV','PAYSTACK_DEPLOYMENT','PAYSTACK_SANDBOX_ACTOR_IDS','PAYSTACK_FEE_REFUND_TEST_REFERENCES'].map(key=>[key,process.env[key]]));
    const fetchBefore=global.fetch;
    try {
      Object.assign(process.env,{APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_SANDBOX_ACTOR_IDS:buyerId});
      delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
      const approverId=randomUUID(),claimantId=randomUUID();
      await prisma.user.createMany({data:[
        {id:approverId,username:'permit-approver-'+approverId,email:approverId+'@example.invalid',role:'SuperAdmin'},
        {id:claimantId,username:'permit-claimant-'+claimantId,email:claimantId+'@example.invalid',role:'Admin'},
      ]});
      await prisma.adminPermissionGrant.create({data:{id:randomUUID(),userId:claimantId,permissionCode:'disputes.refund',grantedById:approverId}});
      const reference='fixture-exact-permit-'+randomUUID();
      const providerTransactionId='987654321';
      const proof=estimatePaystackLocalCustomerFee(105000);
      const attempt=await prisma.paymentAttempt.create({data:{
        reference,provider:'PAYSTACK',providerMode:'test',providerTransactionId,paymentMethod:'PAYSTACK',status:'PAID',amount:1050,currency:'NGN',settlementCurrency:'NGN',settlementAmount:1050,
        buyerId,subjectType:'UNIFIED_CHECKOUT',paystackMerchantId:'fixture',paystackEnvironment:'test',
        requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:new Date().toISOString()},
        responseSnapshot:{providerVerificationCurrency:'NGN',providerVerificationAmount:proof.grossMinor/100,providerVerificationTransactionId:providerTransactionId,providerVerificationFeesMinor:proof.feeMinor,providerCustomerFeeBreakdown:{outcome:'PROVEN',...proof}},
      }});
      await prisma.paymentCaptureEvidence.create({data:{
        paymentAttemptId:attempt.id,provider:'PAYSTACK',environment:'test',paystackMerchantId:'fixture',providerTransactionId,
        reference,currency:'NGN',amountMinor:BigInt(proof.grossMinor),disposition:'APPLIED',discoverySource:'synthetic-unit-fixture',
      }});
      const order=await paidOrder();
      await prisma.customOrder.update({where:{id:order.id},data:{paymentReference:reference}});
      await prisma.brand.update({where:{id:brandId},data:{activeOrderCapOverride:100,verificationStatus:'APPROVED'}});
      await prisma.$transaction(tx=>queue.admitPaid(tx,order.id));
      await prisma.customOrder.update({where:{id:order.id},data:{status:'DISPUTED',adminInterventionAt:new Date()}});
      const dispute=await prisma.customOrderDispute.create({data:{
        customOrderId:order.id,openedById:buyerId,reasonType:'OTHER',buyerStatement:'Synthetic refund fixture',claimedByAdminId:claimantId,claimedAt:new Date(),claimDueAt:new Date(Date.now()+3600000),
      }});
      const args={reference,disputeId:dispute.id,netMinor:String(proof.orderNetMinor),grossMinor:String(proof.grossMinor),reason:'Fixture explicit approval'};
      const before=await prisma.$transaction(tx=>previewTestRefundPermit(tx,order.id,dispute.id,approverId,reference));
      expect(before.expectedRefundMinor).toBe(String(proof.orderNetMinor));
      expect(before.activePermit).toBe(false);
      await expect(prisma.$transaction(tx=>issueTestRefundPermit(tx,order.id,approverId,{...args,grossMinor:String(proof.grossMinor+1)}))).rejects.toThrow('RECONCILIATION');
      // This isolated integration calls the trusted transaction helper directly.
      // Public route requires the separate exact action-bound MFA guard.
      // Expired admissions cannot leak into the next action. A fresh explicit
      // owner approval can replace an unused expired record, never a used one.
      const expired=await prisma.paystackTestRefundPermit.create({data:{
        paymentAttemptId:attempt.id,customOrderId:order.id,disputeId:dispute.id,reference,
        transactionId:providerTransactionId,merchantId:'fixture',buyerId,claimedAdminId:claimantId,claimedAt:dispute.claimedAt!,claimedAdminAuthVersion:0,approvedById:approverId,approvedByAuthVersion:0,
        netMinor:BigInt(proof.orderNetMinor),grossMinor:BigInt(proof.grossMinor),feeMinor:BigInt(proof.feeMinor),reason:'Expired synthetic permit',
        issuedAt:new Date(Date.now()-120000),expiresAt:new Date(Date.now()-60000),
      }});
      expect((await prisma.$transaction(tx=>previewTestRefundPermit(tx,order.id,dispute.id,approverId,reference))).activePermit).toBe(false);
      const permit=await prisma.$transaction(tx=>issueTestRefundPermit(tx,order.id,approverId,args));
      expect(permit.status).toBe('ISSUED');
      expect((await prisma.paystackTestRefundPermit.findUniqueOrThrow({where:{id:expired.id}})).revokedAt).not.toBeNull();
      expect(await prisma.customOrderQueueRefund.count({where:{paymentAttemptId:attempt.id}})).toBe(0);
      await expect(prisma.$transaction(tx=>issueTestRefundPermit(tx,order.id,approverId,args))).rejects.toThrow('RECONCILIATION');
      const disputes=new CustomOrderDisputeService(prisma as any,new CustomOrderRefundService(queue),{enqueueNotification:async()=>undefined} as any);
      await (disputes as any).applyResolution(dispute.id,claimantId,{resolution:'FULL_REFUND',note:'Synthetic independently approved full net remedy'},new Date());
      const refund=await prisma.customOrderQueueRefund.findFirstOrThrow({where:{paymentAttemptId:attempt.id}});
      expect(refund.amount.toFixed(2)).toBe('1050.00');
      const posts:number[]=[];
      global.fetch=jest.fn(async(url,init)=>{
        const target=String(url);
        if(target.includes('/transaction/verify/')) return {ok:true,json:async()=>({status:true,data:{id:Number(providerTransactionId),reference,amount:proof.grossMinor,currency:'NGN',status:'success'}})} as Response;
        if(target.includes('/refund?')) return {ok:true,json:async()=>({status:true,data:[],meta:{page:1,pageCount:0,total:0,skipped:0}})} as Response;
        if(target.endsWith('/refund')&&init?.method==='POST') {
          posts.push(JSON.parse(String(init.body)).amount);
          return {ok:true,json:async()=>({status:true,data:{id:9876543210,amount:proof.orderNetMinor,currency:'NGN',status:'processed',transaction:{id:Number(providerTransactionId),reference}}})} as Response;
        }
        throw new Error('Unexpected synthetic provider request');
      }) as any;
      await (refunds as any).processOne(refund.id);
      expect(posts).toEqual([proof.orderNetMinor]);
      const consumed=await prisma.paystackTestRefundPermit.findUniqueOrThrow({where:{id:permit.id}});
      expect(consumed.consumedRefundId).toBe(refund.id);
      expect(consumed.consumedAt).not.toBeNull();
      expect((await prisma.customOrderQueueRefund.findUniqueOrThrow({where:{id:refund.id}})).status).toBe('SETTLED');
      await (refunds as any).processOne(refund.id);
      expect(posts).toHaveLength(1);
      await expect(prisma.$transaction(tx=>issueTestRefundPermit(tx,order.id,approverId,args))).rejects.toThrow('RECONCILIATION');
    } finally {
      global.fetch=fetchBefore;
      for(const [key,value] of Object.entries(saved)) {if(value===undefined)delete process.env[key];else process.env[key]=value;}
    }
  },30000);
});
