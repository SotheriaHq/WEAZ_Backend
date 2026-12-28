import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  CustomOrderActorType,
  CustomOrderStatus,
  NotificationType,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { CustomOrderRefundService } from 'src/custom-orders/custom-order-refund.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CustomOrderSideEffectsService } from 'src/custom-orders/custom-order-side-effects.service';
import { CustomOrdersService } from 'src/custom-orders/custom-orders.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { CustomOrderAdminService } from './custom-order-admin.service';

describe('CustomOrderAdminService', () => {
  let service: CustomOrderAdminService;
  let prisma: any;
  let sideEffects: any;
  let refundService: any;
  let customOrdersService: any;
  let brandBalance: any;

  beforeEach(async () => {
    prisma = {
      customFabricRuleBasis: {
        findMany: jest.fn(),
        create: jest.fn(),
      },
      customOrder: {
        count: jest.fn(),
        groupBy: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      customOrderAnalyticsEvent: {
        findMany: jest.fn(),
      },
      customOrderDispute: {
        count: jest.fn(),
        groupBy: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      customOrderLedgerAllocation: {
        findMany: jest.fn(),
        count: jest.fn(),
        updateMany: jest.fn(),
      },
      customOrderProgressEvent: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      customOrderTimelineEvent: {
        create: jest.fn(),
        createMany: jest.fn(),
      },
      payout: {
        create: jest.fn(),
      },
      paymentAttempt: {
        findMany: jest.fn(),
      },
      paymentEvent: {
        findMany: jest.fn(),
      },
      brand: {
        findMany: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    sideEffects = {
      enqueueNotification: jest.fn(),
    };

    refundService = {
      initiateRefund: jest.fn(),
    };

    brandBalance = {
      getDebtSnapshot: jest.fn().mockResolvedValue({
        outstanding: 0,
        currency: 'NGN',
        count: 0,
        oldestAt: null,
        inDebt: false,
      }),
      raiseAdjustment: jest.fn().mockResolvedValue({ id: 'adj_1' }),
      payableFromRelease: jest
        .fn()
        .mockImplementation(
          async (_tx: unknown, params: { amount: string }) => ({
            payable: new Prisma.Decimal(params.amount),
            withheld: new Prisma.Decimal(0),
          }),
        ),
      reconcileRecoveries: jest.fn().mockResolvedValue({
        recovered: new Prisma.Decimal(0),
        outstanding: new Prisma.Decimal(0),
      }),
    };

    customOrdersService = {
      hydrateAdminOrderSnapshots: jest.fn(async (items: unknown[]) => items),
      hydrateAdminOrderSnapshot: jest.fn(async (order: unknown) => order),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomOrderAdminService,
        { provide: PrismaService, useValue: prisma },
        { provide: CustomOrderSideEffectsService, useValue: sideEffects },
        { provide: CustomOrderRefundService, useValue: refundService },
        { provide: CustomOrdersService, useValue: customOrdersService },
        {
          provide: BrandBalanceService,
          useValue: brandBalance,
        },
      ],
    }).compile();

    service = module.get<CustomOrderAdminService>(CustomOrderAdminService);
  });

  it('returns summary totals and brand risk counts', async () => {
    prisma.$transaction.mockResolvedValue([
      9,
      2,
      1,
      3,
      2,
      1,
      [{ customOrderId: 'co_1' }],
      [{ customOrderId: 'co_2', _count: 1 }],
      [{ brandId: 'brand_1', _count: 4 }],
    ]);
    prisma.customOrder.findMany
      .mockResolvedValueOnce([{ brandId: 'brand_1' }])
      .mockResolvedValueOnce([{ brandId: 'brand_1' }])
      .mockResolvedValueOnce([{ brandId: 'brand_1' }]);
    prisma.brand.findMany.mockResolvedValue([
      { id: 'brand_1', name: 'ARU Atelier' },
    ]);

    const result = await service.getSummary();

    expect(result.statusCode).toBe(200);
    expect(result.data.totals).toMatchObject({
      activeOrders: 9,
      staleOrders: 1,
      openDisputes: 3,
      refundInProgress: 2,
      acceptanceSlaRisk: 2,
      acceptanceTimeouts: 1,
    });
    expect(result.data.brandRisk).toEqual([
      {
        brandId: 'brand_1',
        brandName: 'ARU Atelier',
        stale: 1,
        disputes: 1,
        rejections: 1,
      },
    ]);
  });

  it('queues a manual brand reminder and records an admin escalation event', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_1',
      brandId: 'brand_1',
      brand: { id: 'brand_1', name: 'ARU Atelier', ownerId: 'owner_1' },
    });

    const result = await service.remindBrand(
      'co_1',
      { note: 'Please review within the hour.' },
      'admin_1',
    );

    expect(prisma.customOrderTimelineEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        customOrderId: 'co_1',
        actorType: CustomOrderActorType.ADMIN,
        actorId: 'admin_1',
        eventType: 'ADMIN_ESCALATED',
      }),
    });
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        customOrderId: 'co_1',
        recipientIds: ['owner_1'],
        notificationType: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
      }),
    );
    expect(result.data).toEqual({ customOrderId: 'co_1', brandId: 'brand_1' });
  });

  it('builds a risk dashboard from analytics, stale orders, and acceptance risk', async () => {
    prisma.customOrder.findMany
      .mockResolvedValueOnce([
        {
          id: 'co_1',
          brandId: 'brand_1',
          rushSelected: true,
          status: CustomOrderStatus.REFUND_IN_PROGRESS,
        },
        {
          id: 'co_2',
          brandId: 'brand_1',
          rushSelected: false,
          status: CustomOrderStatus.ACCEPTED,
        },
      ])
      .mockResolvedValueOnce([{ brandId: 'brand_1' }])
      .mockResolvedValueOnce([{ brandId: 'brand_1' }])
      .mockResolvedValueOnce([{ brandId: 'brand_1' }, { brandId: 'brand_1' }]);
    prisma.customOrderAnalyticsEvent.findMany.mockResolvedValue([
      {
        eventType: 'BRAND_REJECTED',
        customOrder: { brandId: 'brand_1', rushSelected: true },
      },
      {
        eventType: 'REFUND_INITIATED',
        customOrder: { brandId: 'brand_1', rushSelected: true },
      },
      {
        eventType: 'ADMIN_ESCALATED',
        customOrder: { brandId: 'brand_1', rushSelected: false },
      },
    ]);
    prisma.customOrderProgressEvent.findMany.mockResolvedValue([
      { customOrderId: 'co_2', customOrder: { brandId: 'brand_1' } },
    ]);
    prisma.brand.findMany.mockResolvedValue([
      { id: 'brand_1', name: 'ARU Atelier' },
    ]);

    const result = await service.getRiskDashboard({ days: 30, limit: 5 });

    expect(result.statusCode).toBe(200);
    expect(result.data.overview).toMatchObject({
      periodDays: 30,
      ordersPlaced: 2,
      rushOrders: 1,
      brandRejections: 1,
      refundsInitiated: 1,
      adminEscalations: 1,
      currentStaleOrders: 1,
      currentOpenDisputes: 2,
      currentAcceptanceSlaRisk: 1,
      currentAcceptanceTimeouts: 1,
      rushOrdersWithExceptions: 1,
    });
    expect(result.data.brandRisk).toEqual([
      expect.objectContaining({
        brandId: 'brand_1',
        brandName: 'ARU Atelier',
        ordersPlaced: 2,
        rushOrders: 1,
        brandRejections: 1,
        refundsInitiated: 1,
        adminEscalations: 1,
        staleOrders: 1,
        acceptanceSlaRisk: 1,
        acceptanceTimeouts: 1,
        currentOpenDisputes: 2,
        rushOrdersWithExceptions: 1,
      }),
    ]);
  });

  it('lists refund review items with latest payment attempt and refund event', async () => {
    prisma.$transaction.mockResolvedValue([
      [
        {
          id: 'co_1',
          status: CustomOrderStatus.REFUND_IN_PROGRESS,
          paymentStatus: 'REFUNDED',
          paymentReference: 'ref_1',
          sourceTitleSnapshot: 'Custom Jacket',
          sourceBrandNameSnapshot: 'ARU Atelier',
          createdAt: new Date('2026-03-12T10:00:00.000Z'),
          updatedAt: new Date('2026-03-12T11:00:00.000Z'),
          brand: {
            id: 'brand_1',
            name: 'ARU Atelier',
            ownerId: 'owner_1',
          },
          disputes: [{ id: 'dispute_1' }],
          issues: [{ id: 'issue_1' }],
          timelineEvents: [
            {
              eventType: 'REFUND_INITIATED',
              createdAt: new Date('2026-03-12T11:00:00.000Z'),
            },
          ],
        },
      ],
      1,
    ]);
    prisma.paymentAttempt.findMany.mockResolvedValue([
      {
        id: 'attempt_1',
        customOrderId: 'co_1',
        reference: 'ref_1',
        status: 'REFUNDED',
        provider: 'mockpay',
        amount: 1000,
        currency: 'NGN',
        confirmedAt: new Date('2026-03-12T10:30:00.000Z'),
        lastVerifiedAt: new Date('2026-03-12T10:45:00.000Z'),
        failureMessage: null,
        createdAt: new Date('2026-03-12T10:00:00.000Z'),
      },
    ]);
    prisma.paymentEvent.findMany.mockResolvedValue([
      {
        paymentAttemptId: 'attempt_1',
        type: 'REFUND_REQUESTED',
        source: 'custom-order-refund',
        payload: { reason: 'BRAND_REJECTED' },
        createdAt: new Date('2026-03-12T11:05:00.000Z'),
      },
    ]);

    const result = await service.listRefundReviews({ includeSettled: true });

    expect(result.statusCode).toBe(200);
    expect(result.data.total).toBe(1);
    expect(result.data.items).toEqual([
      expect.objectContaining({
        id: 'co_1',
        disputeCount: 1,
        issueCount: 1,
        latestPaymentAttempt: expect.objectContaining({
          id: 'attempt_1',
          reference: 'ref_1',
          status: 'REFUNDED',
          amount: 1000,
        }),
        latestRefundEvent: expect.objectContaining({
          type: 'REFUND_REQUESTED',
          source: 'custom-order-refund',
        }),
      }),
    ]);
  });

  it('rejects refund-review escalation from an ineligible status', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      status: CustomOrderStatus.COMPLETED,
    });

    await expect(
      service.escalateRefundReview(
        'co_1',
        { reason: 'Manual review' },
        'admin_1',
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('cancels a paid custom order from super admin and starts a full refund', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      status: CustomOrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
      sourceBrandNameSnapshot: 'ARU Atelier',
      brand: { ownerId: 'brand_owner_1' },
    });

    const tx = {
      customOrder: {
        update: jest.fn().mockResolvedValue({
          id: 'co_1',
          status: CustomOrderStatus.REFUND_IN_PROGRESS,
          paymentStatus: PaymentStatus.PAID,
        }),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.cancelPaidOrder(
      'co_1',
      {
        reason: 'Operational exception',
        note: 'Cancel and refund immediately.',
      },
      'admin_1',
    );

    expect(tx.customOrder.update).toHaveBeenCalledWith({
      where: { id: 'co_1' },
      data: expect.objectContaining({
        status: CustomOrderStatus.REFUND_IN_PROGRESS,
      }),
      select: expect.any(Object),
    });
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_1',
        status: {
          in: ['HELD', 'PAYOUT_ELIGIBLE'],
        },
      },
      data: {
        status: 'REVERSED',
        reversedAt: expect.any(Date),
        reversalReason: 'SUPER_ADMIN_CANCELLED',
      },
    });
    expect(refundService.initiateRefund).toHaveBeenCalledWith(tx, {
      customOrderId: 'co_1',
      reason: 'Operational exception',
      actorType: CustomOrderActorType.ADMIN,
      actorId: 'admin_1',
    });
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        customOrderId: 'co_1',
        recipientIds: ['buyer_1', 'brand_owner_1'],
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.data.status).toBe(CustomOrderStatus.REFUND_IN_PROGRESS);
  });

  it('throws when admin detail order does not exist', async () => {
    prisma.customOrder.findUnique.mockResolvedValue(null);

    await expect(service.getOrder('missing')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('names the buyer, the transaction, and the expected conclusion on admin detail', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_1',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      status: CustomOrderStatus.IN_PRODUCTION,
      paymentStatus: PaymentStatus.PAID,
      paymentMethod: 'CARD',
      paymentReference: 'wiez_ref_1',
      currency: 'NGN',
      sourceType: 'DESIGN',
      sourceId: 'design_1',
      sourceTitleSnapshot: 'Agbada set',
      sourceBrandNameSnapshot: 'ARU Atelier',
      sourcePrimaryMediaUrlSnapshot: null,
      configurationId: 'config_1',
      configurationVersionId: 'config_v1',
      matchedFabricRuleId: 'rule_1',
      unifiedCheckoutSessionId: 'session_1',
      checkoutIntentId: 'intent_1',
      idempotencyKey: 'idem_1',
      internalPriceBreakdownJson: { chartLock: { chartVersionId: 'chart_v1' } },
      buyerPriceSummaryJson: { grandTotal: 48000, currency: 'NGN' },
      measurementSnapshotJson: { chest: 101 },
      productionLeadDaysSnapshot: 7,
      deliveryMinDaysSnapshot: 2,
      deliveryMaxDaysSnapshot: 5,
      rushSelected: false,
      promisedDeliveryAt: new Date('2026-10-20T00:00:00.000Z'),
      buyerAcceptanceWindowEndsAt: null,
      completedAt: null,
      createdAt: new Date('2026-10-01T09:00:00.000Z'),
      updatedAt: new Date('2026-10-02T09:00:00.000Z'),
      contactInfoJson: {
        customerName: 'A. Shopper',
        email: 'checkout@example.com',
        phone: '+2348010000000',
      },
      buyer: {
        id: 'buyer_1',
        email: 'account@example.com',
        username: 'ada',
        status: 'ACTIVE',
        createdAt: new Date('2026-01-04T09:00:00.000Z'),
        userProfile: {
          firstName: 'Ada',
          lastName: 'Okafor',
          phoneNumber: '+2348020000000',
          city: 'Ikeja',
          state: 'Lagos',
          country: 'Nigeria',
        },
      },
      progressEvents: [{ id: 'progress_1', changedById: 'staff_stage' }],
      extensionRequests: [],
      timelineEvents: [
        { id: 'event_1', actorType: 'ADMIN', actorId: 'staff_admin' },
      ],
      issues: [],
      disputes: [],
      ledgerAllocations: [],
    });
    prisma.paymentAttempt.findMany.mockResolvedValue([
      {
        id: 'attempt_2',
        reference: 'wiez_ref_1',
        status: 'SUCCESS',
        provider: 'PAYSTACK',
        amount: 48000,
        currency: 'NGN',
        confirmedAt: new Date('2026-10-01T09:05:00.000Z'),
        lastVerifiedAt: new Date('2026-10-01T09:06:00.000Z'),
        failureMessage: null,
        createdAt: new Date('2026-10-01T09:04:00.000Z'),
      },
      {
        id: 'attempt_1',
        reference: 'wiez_ref_0',
        status: 'FAILED',
        provider: 'PAYSTACK',
        amount: 48000,
        currency: 'NGN',
        confirmedAt: null,
        lastVerifiedAt: null,
        failureMessage: 'Declined',
        createdAt: new Date('2026-10-01T09:01:00.000Z'),
      },
    ]);

    const result = await service.getOrder('co_1');

    expect(result.data.progressEvents).toEqual([
      { id: 'progress_1', changedById: 'staff_stage' },
    ]);
    expect(result.data.timelineEvents).toEqual([
      { id: 'event_1', actorType: 'ADMIN', actorId: 'staff_admin' },
    ]);

    expect(result.data.buyer).toEqual(
      expect.objectContaining({
        id: 'buyer_1',
        name: 'Ada Okafor',
        username: 'ada',
        email: 'account@example.com',
        phone: '+2348020000000',
        location: 'Ikeja, Lagos, Nigeria',
        accountStatus: 'ACTIVE',
      }),
    );
    expect(result.data.buyer.checkoutContact).toEqual({
      name: 'A. Shopper',
      email: 'checkout@example.com',
      phone: '+2348010000000',
    });
    expect(result.data.payment).toEqual(
      expect.objectContaining({
        status: PaymentStatus.PAID,
        method: 'CARD',
        provider: 'PAYSTACK',
        amount: 48000,
        attemptCount: 2,
        postedAt: new Date('2026-10-01T09:01:00.000Z'),
        confirmedAt: new Date('2026-10-01T09:05:00.000Z'),
      }),
    );
    expect(result.data.lifecycle.expectedConclusionAt).toEqual(
      new Date('2026-10-20T00:00:00.000Z'),
    );
    expect(result.data.references).toEqual(
      expect.objectContaining({
        checkoutSessionId: 'session_1',
        checkoutIntentId: 'intent_1',
        chartVersionId: 'chart_v1',
        matchedFabricRuleId: 'rule_1',
      }),
    );
  });

  it('falls back to the checkout contact when the buyer account is gone', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_2',
      brandId: 'brand_1',
      buyerId: 'buyer_2',
      status: CustomOrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      currency: 'NGN',
      internalPriceBreakdownJson: {},
      buyerPriceSummaryJson: { grandTotal: 1000 },
      measurementSnapshotJson: {},
      contactInfoJson: { customerName: 'A. Shopper', email: 'a@example.com' },
      buyer: null,
      completedAt: new Date('2026-09-30T00:00:00.000Z'),
      promisedDeliveryAt: new Date('2026-09-20T00:00:00.000Z'),
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      updatedAt: new Date('2026-09-30T00:00:00.000Z'),
      progressEvents: [],
      extensionRequests: [],
      timelineEvents: [],
      issues: [],
      disputes: [],
      ledgerAllocations: [],
    });
    prisma.paymentAttempt.findMany.mockResolvedValue([]);

    const result = await service.getOrder('co_2');

    expect(result.data.buyer.name).toBe('A. Shopper');
    expect(result.data.buyer.email).toBe('a@example.com');
    expect(result.data.buyer.accountStatus).toBeNull();
    expect(result.data.payment.attemptCount).toBe(0);
    expect(result.data.payment.confirmedAt).toBeNull();
    expect(result.data.lifecycle.expectedConclusionAt).toEqual(
      new Date('2026-09-30T00:00:00.000Z'),
    );
  });

  it('reads a unified checkout capture by the order payment reference', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_3',
      brandId: 'brand_1',
      buyerId: 'buyer_2',
      status: CustomOrderStatus.COMPLETED,
      paymentStatus: PaymentStatus.PAID,
      paymentReference: 'TH-UC-1',
      currency: 'NGN',
      internalPriceBreakdownJson: {},
      buyerPriceSummaryJson: { grandTotal: 1000 },
      measurementSnapshotJson: {},
      contactInfoJson: {},
      buyer: null,
      createdAt: new Date('2026-09-01T00:00:00.000Z'),
      updatedAt: new Date('2026-09-30T00:00:00.000Z'),
      progressEvents: [],
      extensionRequests: [],
      timelineEvents: [],
      issues: [],
      disputes: [],
      ledgerAllocations: [],
    });
    prisma.paymentAttempt.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'attempt_1',
          reference: 'TH-UC-1',
          status: 'PAID',
          provider: 'PAYSTACK',
          amount: 1020,
          currency: 'NGN',
          confirmedAt: new Date('2026-09-01T00:01:00.000Z'),
          lastVerifiedAt: null,
          failureMessage: null,
          createdAt: new Date('2026-09-01T00:00:00.000Z'),
        },
      ]);

    const result = await service.getOrder('co_3');

    expect(prisma.paymentAttempt.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { reference: 'TH-UC-1' } }),
    );
    expect(result.data.payment).toMatchObject({
      provider: 'PAYSTACK',
      amount: 1020,
      confirmedAt: new Date('2026-09-01T00:01:00.000Z'),
      attemptCount: 1,
    });
  });

  it('finds an order by the order number shown to admins', () => {
    const where = (service as any).buildAdminListSearchWhere('#CO-E21AF696');
    expect(where).toEqual({
      id: {
        gte: 'e21af696-0000-0000-0000-000000000000',
        lte: 'e21af696-ffff-ffff-ffff-ffffffffffff',
      },
    });
    expect((service as any).buildAdminListSearchWhere('e21af696')).toEqual(where);
  });

  it('lists ledger allocations with payout linkage for reconciliation', async () => {
    prisma.$transaction.mockResolvedValue([
      [
        {
          id: 'alloc_1',
          allocationType: 'FINAL_COMPLETION_PORTION',
          amount: 600,
          currency: 'NGN',
          status: 'PAYOUT_ELIGIBLE',
          paidOutAt: new Date('2026-03-12T12:00:00.000Z'),
          customOrder: {
            id: 'co_1',
            brandId: 'brand_1',
            buyerId: 'buyer_1',
            sourceTitleSnapshot: 'Custom Jacket',
            sourceBrandNameSnapshot: 'ARU Atelier',
            status: CustomOrderStatus.COMPLETED,
          },
          payout: {
            id: 'payout_1',
            status: 'PENDING',
            amount: 600,
            currency: 'NGN',
            reference: 'CO-brand_1-123',
            createdAt: new Date('2026-03-12T12:00:00.000Z'),
          },
        },
      ],
      1,
    ]);

    const result = await service.listLedgerAllocations({
      customOrderId: 'co_1',
    });

    expect(result.statusCode).toBe(200);
    expect(result.data.total).toBe(1);
    expect(result.data.items[0]).toEqual(
      expect.objectContaining({
        id: 'alloc_1',
        payout: expect.objectContaining({ id: 'payout_1', status: 'PENDING' }),
      }),
    );
  });

  it('releases payout-eligible allocations into payout batches through admin action', async () => {
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc_1',
        amount: 600,
        netBrandAmount: 540,
        currency: 'NGN',
        customOrderId: 'co_1',
        customOrder: { brandId: 'brand_1' },
      },
      {
        id: 'alloc_2',
        amount: 400,
        netBrandAmount: 360,
        currency: 'NGN',
        customOrderId: 'co_1',
        customOrder: { brandId: 'brand_1' },
      },
    ]);

    const tx = {
      brand: {
        findUnique: jest.fn().mockResolvedValue({
          verificationStatus: 'APPROVED',
          owner: { status: 'ACTIVE' },
        }),
      },
      customOrder: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      payout: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
      customOrderTimelineEvent: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.releaseEligibleLedgerAllocations(
      { customOrderId: 'co_1' },
      'admin_1',
    );

    expect(tx.payout.create).toHaveBeenCalledTimes(1);
    expect(brandBalance.payableFromRelease).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        brandId: 'brand_1',
        amount: '900.00',
        currency: 'NGN',
      }),
    );
    expect(brandBalance.reconcileRecoveries).toHaveBeenCalledWith(
      tx,
      'brand_1',
      'NGN',
      expect.anything(),
    );
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['alloc_1', 'alloc_2'] },
        }),
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.data.releasedBatches).toBe(1);
    expect(result.data.releasedAllocations).toBe(2);
    expect(prisma.customOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ['co_1'] },
          adminAttentionRequiredAt: { not: null },
        }),
      }),
    );
  });

  it('pays a brand debt off the top and writes no payout when it swallows the batch', async () => {
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc_9',
        amount: 500,
        netBrandAmount: 450,
        currency: 'NGN',
        customOrderId: 'co_9',
        customOrder: { brandId: 'brand_9' },
      },
    ]);
    brandBalance.payableFromRelease.mockResolvedValue({
      payable: new Prisma.Decimal(0),
      withheld: new Prisma.Decimal(450),
    });

    const tx = {
      brand: {
        findUnique: jest.fn().mockResolvedValue({
          verificationStatus: 'APPROVED',
          owner: { status: 'ACTIVE' },
        }),
      },
      customOrder: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      payout: { create: jest.fn() },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderTimelineEvent: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.releaseEligibleLedgerAllocations(
      { customOrderId: 'co_9' },
      'admin_1',
    );

    expect(tx.payout.create).not.toHaveBeenCalled();
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PAID_OUT',
          paidOutAt: expect.any(Date),
        }),
      }),
    );
    expect(result.data.appliedToBrandDebt).toBe(450);
  });

  it('never pays out an earning recorded in another currency at face value', async () => {
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc_usd',
        amount: 100,
        netBrandAmount: 90,
        currency: 'USD',
        customOrderId: 'co_usd',
        customOrder: { brandId: 'brand_usd' },
      },
    ]);

    const result = await service.releaseEligibleLedgerAllocations(
      { customOrderId: 'co_usd' },
      'admin_1',
    );

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(brandBalance.payableFromRelease).not.toHaveBeenCalled();
    expect(result.data.awaitingSettlementCurrency).toEqual([
      { brandId: 'brand_usd', currency: 'USD', amount: 90 },
    ]);
  });

  it('lists orders with server-side attention filter and attentionTotal', async () => {
    prisma.customOrder.findMany.mockResolvedValue([
      {
        id: 'co_flagged',
        brandId: 'brand_1',
        buyerId: 'buyer_1',
        status: CustomOrderStatus.IN_PRODUCTION,
        paymentStatus: PaymentStatus.PAID,
        currentProgressStage: null,
        sourceType: 'PRODUCT',
        sourceId: 'src_1',
        sourceTitleSnapshot: 'Flagged order',
        sourceBrandNameSnapshot: 'Brand',
        sourcePrimaryMediaUrlSnapshot: null,
        lastBrandProgressUpdateAt: null,
        buyerAcceptanceWindowEndsAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        currency: 'NGN',
        contactInfoJson: { customerName: 'Ada', email: 'ada@example.com' },
        buyerPriceSummaryJson: { grandTotal: 15000 },
        adminAttentionRequiredAt: new Date('2026-01-02T00:00:00.000Z'),
        adminAttentionReason: 'DISPUTE_OPENED',
        anonymizedAt: null,
        brand: { id: 'brand_1', name: 'Brand', ownerId: 'owner_1' },
      },
    ]);
    prisma.customOrder.count.mockResolvedValue(1);

    const result = await service.listOrders({
      attention: true,
      sort: 'attention',
      page: 1,
      limit: 30,
    });

    expect(result.statusCode).toBe(200);
    expect(result.data.total).toBe(1);
    expect(result.data.attentionTotal).toBe(1);
    expect(result.data.nextCursor).toBeNull();
    expect(result.data.items[0]).toEqual(
      expect.objectContaining({
        id: 'co_flagged',
        adminAttentionRequiredAt: expect.any(Date),
        adminAttentionReason: 'DISPUTE_OPENED',
        buyerPriceSummary: { grandTotal: 15000, currency: 'NGN' },
        buyer: expect.objectContaining({
          name: 'Ada',
          email: 'ada@example.com',
        }),
      }),
    );
    expect(prisma.customOrder.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          id: true,
          buyerPriceSummaryJson: true,
        }),
      }),
    );
  });

  it('shows the decision due date and overdue flag on open disputes in the order list', async () => {
    jest.useFakeTimers({ now: new Date('2027-01-06T09:00:00+01:00') });
    try {
      prisma.customOrder.findMany.mockResolvedValue([
        {
          id: 'co_disputed',
          brandId: 'brand_1',
          buyerId: 'buyer_1',
          status: CustomOrderStatus.DISPUTED,
          paymentStatus: PaymentStatus.PAID,
          currentProgressStage: null,
          sourceType: 'PRODUCT',
          sourceId: 'src_1',
          sourceTitleSnapshot: 'Disputed order',
          sourceBrandNameSnapshot: 'Brand',
          sourcePrimaryMediaUrlSnapshot: null,
          lastBrandProgressUpdateAt: null,
          buyerAcceptanceWindowEndsAt: null,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          updatedAt: new Date('2026-12-25T09:00:00.000Z'),
          currency: 'NGN',
          contactInfoJson: { customerName: 'Ada' },
          buyerPriceSummaryJson: { grandTotal: 15000 },
          adminAttentionRequiredAt: null,
          adminAttentionReason: null,
          anonymizedAt: null,
          brand: { id: 'brand_1', name: 'Brand', ownerId: 'owner_1' },
          disputes: [
            {
              id: 'd_claimed',
              status: 'ADMIN_REVIEW',
              reasonType: 'QUALITY',
              claimedByAdminId: 'admin_1',
              claimedAt: new Date('2026-12-25T10:00:00+01:00'),
              claimDueAt: new Date('2026-12-24T15:00:00+01:00'),
              decisionDueAt: null,
            },
          ],
        },
      ]);
      prisma.customOrder.count.mockResolvedValue(1);

      const result = await service.listOrders({ page: 1, limit: 30 });

      expect(result.data.items[0].openDisputes).toEqual([
        {
          id: 'd_claimed',
          reasonType: 'QUALITY',
          claimed: true,
          overdue: false,
          decisionDueAt: new Date('2027-01-05T10:00:00+01:00'),
          decisionOverdue: true,
        },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('flagRisk keeps attention raised and sends buyer-friendly copy', async () => {
    prisma.customOrder.findUnique.mockResolvedValue({
      id: 'co_1',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
    });
    prisma.customOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await service.flagRisk(
      'co_1',
      { reason: 'Suspicious measurements' },
      'admin_1',
    );

    expect(result.statusCode).toBe(200);
    expect(prisma.customOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'co_1',
          adminAttentionRequiredAt: null,
        }),
        data: expect.objectContaining({
          adminAttentionReason: 'FLAG_RISK',
        }),
      }),
    );
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientIds: ['buyer_1'],
        payload: expect.objectContaining({
          reason: 'FLAG_RISK',
          message: expect.stringContaining("don't need to do anything"),
        }),
      }),
    );
  });

  it('sets and clears retention holds for custom orders', async () => {
    prisma.customOrder.findUnique
      .mockResolvedValueOnce({
        id: 'co_1',
        retentionHoldType: null,
        retentionHoldReason: null,
        retentionHoldUntil: null,
      })
      .mockResolvedValueOnce({
        id: 'co_1',
        retentionHoldType: 'SUPPORT',
        retentionHoldReason: 'Buyer requested support hold',
        retentionHoldUntil: new Date('2026-04-01T00:00:00.000Z'),
      });
    prisma.customOrder.update
      .mockResolvedValueOnce({
        id: 'co_1',
        retentionHoldType: 'SUPPORT',
        retentionHoldReason: 'Buyer requested support hold',
        retentionHoldUntil: new Date('2026-04-01T00:00:00.000Z'),
        retentionHoldSetById: 'admin_1',
        retentionHoldSetAt: new Date('2026-03-12T12:00:00.000Z'),
      })
      .mockResolvedValueOnce({
        id: 'co_1',
        retentionHoldType: null,
        retentionHoldReason: null,
        retentionHoldUntil: null,
        retentionHoldSetById: 'admin_1',
        retentionHoldSetAt: new Date('2026-03-12T13:00:00.000Z'),
      });

    const applied = await service.updateRetentionHold(
      'co_1',
      {
        clear: false,
        holdType: 'SUPPORT' as any,
        reason: 'Buyer requested support hold',
        holdUntil: new Date('2026-04-01T00:00:00.000Z'),
      },
      'admin_1',
    );

    const cleared = await service.updateRetentionHold(
      'co_1',
      { clear: true },
      'admin_1',
    );

    expect(applied.statusCode).toBe(200);
    expect(applied.data.retentionHoldType).toBe('SUPPORT');
    expect(cleared.statusCode).toBe(200);
    expect(cleared.data.retentionHoldType).toBeNull();
    expect(prisma.customOrderTimelineEvent.create).toHaveBeenCalledTimes(2);
  });

  it('lists admin-visible global fabric rule bases', async () => {
    prisma.customFabricRuleBasis.findMany.mockResolvedValue([
      { id: 'basis_1', label: 'Women default', status: 'APPROVED_GLOBAL' },
    ]);

    const result = await service.listBases({});

    expect(prisma.customFabricRuleBasis.findMany).toHaveBeenCalledWith({
      where: { status: 'APPROVED_GLOBAL' },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
    });
    expect(result.statusCode).toBe(200);
    expect(result.data).toHaveLength(1);
  });

  it('creates a global admin fabric rule basis with trimmed unique keys', async () => {
    prisma.customFabricRuleBasis.create.mockResolvedValue({
      id: 'basis_2',
      label: 'Global women basis',
      measurementKeys: ['WOMEN_WAIST', 'WOMEN_HIP'],
      source: 'SYSTEM',
      status: 'APPROVED_GLOBAL',
    });

    const result = await service.createBasis(
      {
        label: '  Global women basis  ',
        measurementKeys: ['WOMEN_WAIST', ' WOMEN_HIP ', 'WOMEN_WAIST', ''],
      },
      'admin_1',
    );

    expect(prisma.customFabricRuleBasis.create).toHaveBeenCalledWith({
      data: {
        label: 'Global women basis',
        measurementKeys: ['WOMEN_WAIST', 'WOMEN_HIP'],
        source: 'SYSTEM',
        status: 'APPROVED_GLOBAL',
      },
    });
    expect(result.statusCode).toBe(201);
    expect(result.data.id).toBe('basis_2');
  });

  it('rejects admin basis creation when all measurement keys are empty', async () => {
    await expect(
      service.createBasis(
        {
          label: 'Invalid basis',
          measurementKeys: [' ', ''],
        },
        'admin_1',
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('blocks batch release for unsafe brands and excludes Paystack-disputed custom orders (CYCLE-B-B09-02)', async () => {
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc_safe',
        amount: 500,
        netBrandAmount: 450,
        currency: 'NGN',
        customOrderId: 'co_safe',
        customOrder: { brandId: 'brand_unsafe', paymentReference: 'TH-UC-safe' },
      },
      {
        id: 'alloc_disp',
        amount: 300,
        netBrandAmount: 270,
        currency: 'NGN',
        customOrderId: 'co_disp',
        customOrder: { brandId: 'brand_unsafe', paymentReference: 'TH-UC-disp' },
      },
    ]);
    prisma.paymentAttempt.findMany.mockResolvedValue([
      { reference: 'TH-UC-safe', responseSnapshot: {} },
      { reference: 'TH-UC-disp', responseSnapshot: { hasActivePaystackDispute: true } },
    ]);

    const tx = {
      brand: {
        findUnique: jest.fn().mockResolvedValue({
          verificationStatus: 'PENDING',
          owner: { status: 'ACTIVE' },
        }),
      },
      customOrder: { findMany: jest.fn() },
      payout: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    await expect(
      service.releaseEligibleLedgerAllocations({ brandId: 'brand_unsafe' }, 'admin_1'),
    ).rejects.toThrow(BadRequestException);
    expect(tx.payout.create).not.toHaveBeenCalled();

    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        id: 'alloc_disp',
        amount: 300,
        netBrandAmount: 270,
        currency: 'NGN',
        customOrderId: 'co_disp',
        customOrder: { brandId: 'brand_1', paymentReference: 'TH-UC-disp' },
      },
    ]);
    const disputedOnly = await service.releaseEligibleLedgerAllocations(
      { customOrderId: 'co_disp' },
      'admin_1',
    );
    expect(disputedOnly.data.releasedBatches).toBe(0);
  });
});
