import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  BrandVerificationStatus,
  CustomOrderActorType,
  CustomOrderExtensionResponseStatus,
  CustomOrderIssueType,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  CustomOrderStatus,
  PaymentStatus,
} from '@prisma/client';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { LedgerService } from 'src/finance/ledger.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { CustomOrderPricingService } from 'src/custom-order-pricing/custom-order-pricing.service';
import { CustomOrderRefundService } from './custom-order-refund.service';
import { CustomOrderSideEffectsService } from './custom-order-side-effects.service';
import { CustomOrderAccessService } from './custom-order-access.service';
import { CustomOrdersService } from './custom-orders.service';
import { BagValidationService } from 'src/bagging/bag-validation.service';
import { clearActiveAdminIdsCache } from './custom-order-admin-attention';

describe('CustomOrdersService', () => {
  let service: CustomOrdersService;
  let prisma: any;
  let sideEffects: any;
  let refundService: any;
  let pricingService: any;
  let ledgerService: any;
  let customOrderAccessService: any;
  let brandBalance: any;

  it('restricts an order-again predecessor to the same buyer, brand, source and cancelled history', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(null);
    await expect(
      (service as any).assertOrderPredecessor('buyer_1', 'cancelled-order', {
        brandId: 'brand_1',
        sourceId: 'source_1',
        sourceType: 'DESIGN',
      }),
    ).rejects.toThrow('Cancelled source order not found');
    expect(prisma.customOrder.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'cancelled-order',
        buyerId: 'buyer_1',
        brandId: 'brand_1',
        sourceId: 'source_1',
        sourceType: 'DESIGN',
        cancelledAt: { not: null },
      },
      select: { id: true },
    });
    prisma.customOrder.findFirst.mockResolvedValue({ id: 'cancelled-order' });
    await expect(
      (service as any).assertOrderPredecessor('buyer_1', 'cancelled-order', {
        brandId: 'brand_1',
        sourceId: 'source_1',
        sourceType: 'DESIGN',
      }),
    ).resolves.toBeUndefined();
  });

  const buildOrder = (overrides: Record<string, unknown> = {}) => ({
    id: 'co_1',
    buyerId: 'buyer_1',
    brandId: 'brand_1',
    configurationId: 'configuration_1',
    status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
    paymentStatus: PaymentStatus.PAID,
    sourceType: 'PRODUCT',
    sourceId: 'product_1',
    sourceTitleSnapshot: 'Custom Jacket',
    sourceSlugSnapshot: 'custom-jacket',
    sourcePrimaryMediaUrlSnapshot: null,
    sourceBrandNameSnapshot: 'ARU Atelier',
    configurationVersionId: 'configuration_version_1',
    currency: 'NGN',
    rushSelected: false,
    shippingAddressJson: { city: 'Lagos' },
    buyerPriceSummaryJson: { grandTotal: 1500, currency: 'NGN' },
    internalPriceBreakdownJson: { subtotal: 1200 },
    measurementSnapshotJson: { chest: 102 },
    measurementConfirmedAt: new Date('2026-03-12T08:00:00.000Z'),
    currentProgressStage: 'DELIVERED',
    promisedProductionAt: new Date('2026-03-10T08:00:00.000Z'),
    promisedDispatchAt: new Date('2026-03-11T08:00:00.000Z'),
    promisedDeliveryAt: new Date('2026-03-12T08:00:00.000Z'),
    buyerAcceptanceWindowEndsAt: new Date('2026-03-15T08:00:00.000Z'),
    progressEvents: [],
    extensionRequests: [],
    issues: [],
    disputes: [],
    timelineEvents: [],
    createdAt: new Date('2026-03-12T07:00:00.000Z'),
    updatedAt: new Date('2026-03-12T07:00:00.000Z'),
    ...overrides,
  });

  beforeEach(async () => {
    process.env.CUSTOM_ORDER_CANCEL_WINDOW_MS = String(60 * 60 * 1000);
    clearActiveAdminIdsCache();

    prisma = {
      user: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      brand: {
        findUnique: jest.fn(),
      },
      customOrderConfiguration: {
        findUnique: jest.fn(),
      },
      product: {
        findUnique: jest.fn(),
      },
      design: {
        findUnique: jest.fn(),
      },
      collection: {
        findUnique: jest.fn(),
      },
      customOrderCheckoutIntent: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        upsert: jest.fn(),
      },
      customOrderCheckoutSession: {
        findMany: jest.fn(),
        upsert: jest.fn(),
      },
      measurementPoint: {
        findMany: jest.fn(),
      },
      userSizeFitProfile: {
        findUnique: jest.fn(),
      },
      customOrder: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderTimelineEvent: {
        count: jest.fn(),
      },
      $transaction: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction.mockImplementation(async (run) => run(prisma));

    pricingService = {
      buildPricePreview: jest.fn(),
      validateConfigurationRules: jest.fn(),
    };

    sideEffects = {
      enqueueNotification: jest.fn(),
      recordAnalyticsEvent: jest.fn(),
    };

    refundService = {
      initiateRefund: jest.fn(),
    };

    ledgerService = {
      postCustomOrderFinalRelease: jest.fn().mockResolvedValue(undefined),
    };
    customOrderAccessService = {
      assertCustomOrderBrandRead: jest.fn().mockResolvedValue(undefined),
      assertCustomOrderBrandUpdate: jest.fn().mockResolvedValue(undefined),
      assertBrandOrdersRead: jest
        .fn()
        .mockImplementation(
          async (_userId: string, brandId: string) => brandId,
        ),
      resolveBrandId: jest
        .fn()
        .mockImplementation(async (brandId: string) => brandId),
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
      applyEarningsToDebt: jest
        .fn()
        .mockResolvedValue({ recovered: 0, remaining: 0 }),
    };

    prisma.product.findUnique.mockResolvedValue({
      customMeasurementKeys: ['WOMEN_WAIST'],
      customFreeformPointIds: [],
      customGender: 'WOMEN',
      gender: 'WOMEN',
      categoryType: { slug: 'dresses' },
    });
    prisma.collection.findUnique.mockResolvedValue({
      customMeasurementKeys: ['WOMEN_WAIST'],
      customFreeformPointIds: [],
      customGender: 'WOMEN',
      type: 'WOMEN',
      categoryType: { slug: 'dresses' },
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomOrdersService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: CustomOrderPricingService,
          useValue: pricingService,
        },
        {
          provide: CustomOrderSideEffectsService,
          useValue: sideEffects,
        },
        {
          provide: CustomOrderRefundService,
          useValue: refundService,
        },
        {
          provide: LedgerService,
          useValue: ledgerService,
        },
        {
          provide: CustomOrderAccessService,
          useValue: customOrderAccessService,
        },
        BagValidationService,
        {
          provide: BrandBalanceService,
          useValue: brandBalance,
        },
      ],
    }).compile();

    service = module.get<CustomOrdersService>(CustomOrdersService);
    prisma.customOrderCheckoutSession.findMany.mockResolvedValue([]);
    prisma.customOrder.findMany.mockResolvedValue([]);
    prisma.customOrderConfiguration.findMany = jest.fn().mockResolvedValue([]);
    prisma.measurementPoint.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    delete process.env.CUSTOM_ORDER_CANCEL_WINDOW_MS;
  });

  describe('removeCheckoutBagLine', () => {
    const buildTx = () => ({
      $queryRaw: jest.fn().mockResolvedValue([]),
      paymentAttemptCheckoutIntentLink: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      paymentAttempt: { findFirst: jest.fn().mockResolvedValue(null) },
      checkoutSessionLine: { findFirst: jest.fn().mockResolvedValue(null) },
      customOrderCheckoutSession: {
        delete: jest.fn().mockResolvedValue({ id: 'ccs_1' }),
      },
      customOrder: { findFirst: jest.fn().mockResolvedValue(null) },
      customOrderCheckoutIntent: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    });

    beforeEach(() => {
      prisma.customOrderCheckoutSession.findFirst = jest
        .fn()
        .mockResolvedValue({
          id: 'ccs_1',
          customOrderId: null,
          checkoutIntentId: 'intent_1',
        });
    });

    it('removes a line whose payment attempts are all dead', async () => {
      const tx = buildTx();
      prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

      await expect(
        service.removeCheckoutBagLine('buyer_1', 'ccs_1'),
      ).resolves.toMatchObject({ data: { removed: true } });
      expect(tx.customOrderCheckoutSession.delete).toHaveBeenCalledWith({
        where: { id: 'ccs_1' },
      });
    });

    it('counts only live payments as a lock', async () => {
      const tx = buildTx();
      prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

      await service.removeCheckoutBagLine('buyer_1', 'ccs_1');

      const attemptWhere = tx.paymentAttempt.findFirst.mock.calls[0][0].where;
      expect(attemptWhere.status.in).toEqual(
        expect.arrayContaining([
          'PENDING',
          'REQUIRES_ACTION',
          'PROCESSING',
          'PAID',
        ]),
      );
      expect(attemptWhere.status.in).not.toContain('FAILED');
      expect(attemptWhere.status.in).not.toContain('CANCELLED');
      expect(attemptWhere.status.in).not.toContain('EXPIRED');

      const linkWhere =
        tx.paymentAttemptCheckoutIntentLink.findFirst.mock.calls[0][0].where;
      expect(linkWhere.status).toEqual({ not: 'RELEASED' });

      const lineWhere = tx.checkoutSessionLine.findFirst.mock.calls[0][0].where;
      expect(lineWhere.checkoutSession.status.in).not.toContain('FAILED');
      expect(lineWhere.checkoutSession.status.in).not.toContain('CANCELLED');
    });

    it('still refuses while a payment is genuinely in flight', async () => {
      const tx = buildTx();
      tx.paymentAttempt.findFirst.mockResolvedValue({
        id: 'pa_1',
        status: 'PROCESSING',
        subjectType: 'UNIFIED_CHECKOUT',
      });
      prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

      await expect(
        service.removeCheckoutBagLine('buyer_1', 'ccs_1'),
      ).rejects.toThrow('payment processing has started');
      expect(tx.customOrderCheckoutSession.delete).not.toHaveBeenCalled();
    });
  });

  it('uses a unique target for each custom-order bag notification', async () => {
    const notifications = {
      create: jest.fn().mockResolvedValue(null),
    };
    (service as any).notifications = notifications;

    await (service as any).notifyBuyerCustomOrderBagged({
      userId: 'buyer_1',
      checkoutSessionId: 'checkout_session_1',
      checkoutIntentId: 'checkout_intent_1',
      configurationId: 'configuration_1',
      configurationTitle: 'Bespoke Agbada',
      brandId: 'brand_1',
      sourceType: 'PRODUCT',
      sourceId: 'product_1',
    });
    await (service as any).notifyBuyerCustomOrderBagged({
      userId: 'buyer_1',
      checkoutSessionId: 'checkout_session_2',
      checkoutIntentId: 'checkout_intent_2',
      configurationId: 'configuration_2',
      configurationTitle: 'Custom Kaftan',
      brandId: 'brand_1',
      sourceType: 'PRODUCT',
      sourceId: 'product_2',
    });

    expect(notifications.create).toHaveBeenNthCalledWith(
      1,
      'buyer_1',
      'BAG_ITEM_ADDED',
      expect.objectContaining({
        target: {
          type: 'SYSTEM',
          id: 'custom-order-bag:checkout_session_1',
        },
      }),
    );
    expect(notifications.create).toHaveBeenNthCalledWith(
      2,
      'buyer_1',
      'BAG_ITEM_ADDED',
      expect.objectContaining({
        target: {
          type: 'SYSTEM',
          id: 'custom-order-bag:checkout_session_2',
        },
      }),
    );
  });

  it.each(['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW', 'AWAITING_PARTY_CONSENT'])(
    'denies buyer confirmation when %s is present at the locked read, even if the delivery status is stale',
    async (status) => {
      prisma.customOrder.findFirst.mockResolvedValue(buildOrder());
      const tx = {
        $queryRaw: jest.fn(),
        customOrder: {
          findUniqueOrThrow: jest.fn().mockImplementation(async ({ include }) => {
            // Exercise the actual filtered relation contract, not an unfiltered stub.
            const active = include.disputes.where.status.in;
            return buildOrder({ disputes: active.includes(status) ? [{ id: 'dispute_active' }] : [] });
          }),
          update: jest.fn(),
        },
        customOrderLedgerAllocation: { updateMany: jest.fn() },
      };
      prisma.$transaction.mockImplementation(async work => work(tx));
      await expect(service.confirmDelivery('buyer_1', 'co_1', {})).rejects.toThrow('CUSTOM_ORDER_ACTIVE_DISPUTE');
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.customOrder.findUniqueOrThrow.mock.invocationCallOrder[0]);
      expect(tx.customOrder.update).not.toHaveBeenCalled();
      expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();
      expect(ledgerService.postCustomOrderFinalRelease).not.toHaveBeenCalled();
    },
  );

  it('confirms delivery and releases the final completion payout allocation', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(buildOrder());

    const updatedOrder = buildOrder({
      status: CustomOrderStatus.COMPLETED,
      timelineEvents: [
        {
          actorType: CustomOrderActorType.BUYER,
          actorId: 'buyer_1',
          eventType: 'BUYER_CONFIRMED_DELIVERY',
          payloadJson: { note: 'Everything looks good.' },
        },
      ],
      completedAt: new Date('2026-03-12T09:00:00.000Z'),
      buyerAcceptedAt: new Date('2026-03-12T09:00:00.000Z'),
    });

    const tx = {
      customOrder: {
        findUniqueOrThrow: jest.fn().mockResolvedValue(buildOrder()),
        update: jest.fn().mockResolvedValue(updatedOrder),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue({
          amount: 600,
          commissionAmount: 60,
          netBrandAmount: 540,
          currency: 'NGN',
        }),
      },
    };

    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.confirmDelivery('buyer_1', 'co_1', {
      note: 'Everything looks good.',
    });

    expect(tx.customOrder.update).toHaveBeenCalledWith({
      where: { id: 'co_1' },
      data: expect.objectContaining({
        status: CustomOrderStatus.COMPLETED,
        timelineEvents: {
          create: expect.objectContaining({
            actorType: CustomOrderActorType.BUYER,
            actorId: 'buyer_1',
            eventType: 'BUYER_CONFIRMED_DELIVERY',
            payloadJson: { note: 'Everything looks good.' },
          }),
        },
      }),
      include: expect.any(Object),
    });
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_1',
        allocationType:
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
        status: CustomOrderLedgerAllocationStatus.HELD,
        eligibleAt: null,
        payoutId: null,
        paidOutAt: null,
        reversedAt: null,
        reversalReason: null,
      },
      data: {
        status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
        eligibleAt: expect.any(Date),
      },
    });
    expect(tx.customOrderLedgerAllocation.findFirst).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_1',
        allocationType:
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
        status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
        eligibleAt: expect.any(Date),
      },
      select: {
        amount: true,
        commissionAmount: true,
        netBrandAmount: true,
        currency: true,
      },
    });
    expect(ledgerService.postCustomOrderFinalRelease).toHaveBeenCalledWith(tx, {
      customOrderId: 'co_1',
      brandId: 'brand_1',
      currency: 'NGN',
      amount: 600,
      commissionAmount: 60,
      netBrandAmount: 540,
    });
    expect(result.statusCode).toBe(200);
    expect(result.data.status).toBe(CustomOrderStatus.COMPLETED);
    expect(result.data.timelineEvents).toHaveLength(1);
  });

  it('creates a dispute and marks the order disputed when a buyer rejects an extension request', async () => {
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'owner_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        extensionRequests: [
          {
            id: 'extension_1',
            requestedExtraDays: 3,
            targetType: 'DELIVERY',
            buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
          },
        ],
      }),
    );

    const updatedOrder = buildOrder({
      status: CustomOrderStatus.DISPUTED,
      extensionRequests: [
        {
          id: 'extension_1',
          requestedExtraDays: 3,
          targetType: 'DELIVERY',
          buyerResponseStatus: CustomOrderExtensionResponseStatus.REJECTED,
        },
      ],
      disputes: [
        {
          id: 'dispute_1',
          reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
        },
      ],
      timelineEvents: [
        {
          actorType: CustomOrderActorType.BUYER,
          actorId: 'buyer_1',
          eventType: 'EXTENSION_RESOLVED',
          payloadJson: {
            requestId: 'extension_1',
            response: CustomOrderExtensionResponseStatus.REJECTED,
            counterDays: null,
          },
        },
      ],
    });

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderExtensionRequest: {
        update: jest.fn().mockResolvedValue(undefined),
      },
      brand: prisma.brand,
      user: prisma.user,
      customOrderDispute: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrder: {
        findFirst: prisma.customOrder.findFirst,
        updateMany: prisma.customOrder.updateMany,
        update: jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(updatedOrder),
      },
    };

    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.respondToExtension(
      'buyer_1',
      'co_1',
      'extension_1',
      {
        response: CustomOrderExtensionResponseStatus.REJECTED,
      },
    );

    expect(tx.customOrderExtensionRequest.update).toHaveBeenCalledWith({
      where: {
        id: 'extension_1',
        customOrderId: 'co_1',
        buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
      },
      data: {
        buyerResponseStatus: CustomOrderExtensionResponseStatus.REJECTED,
        buyerCounterDays: null,
        buyerNote: null,
        appliedExtraDays: null,
        resolvedAt: expect.any(Date),
      },
    });
    expect(tx.customOrderDispute.create).toHaveBeenCalledWith({
      data: {
        customOrderId: 'co_1',
        openedById: 'buyer_1',
        reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
        buyerStatement: 'Buyer rejected brand extension request',
        brandRespondByAt: expect.any(Date),
        claimDueAt: expect.any(Date),
      },
    });
    {
      const disputeData = tx.customOrderDispute.create.mock.calls[0][0].data;
      expect(
        disputeData.brandRespondByAt.getTime() -
          disputeData.claimDueAt.getTime(),
      ).toBe(19 * 60 * 60 * 1000);
    }
    expect(tx.customOrder.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'co_1' },
      data: {
        status: CustomOrderStatus.DISPUTED,
        brandAdminNoticeAt: expect.any(Date),
        adminInterventionAt: expect.any(Date),
        adminInterventionReason: 'EXTENSION_REJECTED',
        adminInterventionResolvedAt: null,
        adminInterventionResolvedById: null,
      },
    });
    expect(tx.customOrder.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'co_1' },
      data: {
        timelineEvents: {
          create: {
            actorType: CustomOrderActorType.BUYER,
            actorId: 'buyer_1',
            eventType: 'EXTENSION_RESOLVED',
            payloadJson: {
              requestId: 'extension_1',
              response: CustomOrderExtensionResponseStatus.REJECTED,
              counterDays: null,
              grantedDays: null,
              note: null,
            },
          },
        },
      },
      include: expect.any(Object),
    });
    expect(result.statusCode).toBe(200);
    expect(result.data.status).toBe(CustomOrderStatus.DISPUTED);
    expect(result.data.disputes).toHaveLength(1);

    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationType: 'CUSTOM_ORDER_BUYER_REJECTED_EXTENSION',
      }),
      tx,
    );
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationType: 'CUSTOM_ORDER_EXTENSION_RESOLVED',
        actorId: null,
        payload: expect.objectContaining({
          message: expect.stringContaining('not cancelled'),
        }),
      }),
      tx,
    );
  });

  it('reports a buyer issue, opens a dispute, and forfeits the final allocation', async () => {
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'owner_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        buyerAcceptanceWindowEndsAt: new Date('2026-03-20T08:00:00.000Z'),
      }),
    );

    const updatedOrder = buildOrder({
      status: CustomOrderStatus.DELIVERY_ISSUE_REPORTED,
      issues: [
        {
          id: 'issue_1',
          reasonType: CustomOrderIssueType.MEASUREMENT_NON_COMPLIANCE,
          buyerStatement: 'The jacket sleeves are too short.',
        },
      ],
      disputes: [
        {
          id: 'dispute_1',
          reasonType: CustomOrderIssueType.MEASUREMENT_NON_COMPLIANCE,
        },
      ],
    });

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderIssue: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderDispute: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrder: {
        findFirst: jest.fn((args) => prisma.customOrder.findFirst(args)),
        update: jest.fn().mockResolvedValue(updatedOrder),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.reportIssue('buyer_1', 'co_1', {
      issueType: CustomOrderIssueType.MEASUREMENT_NON_COMPLIANCE,
      description: 'The jacket sleeves are too short.',
      evidenceJson: { photos: ['https://example.com/issue-1.jpg'] },
    });

    expect(tx.customOrderIssue.create).toHaveBeenCalledWith({
      data: {
        customOrderId: 'co_1',
        issueType: CustomOrderIssueType.MEASUREMENT_NON_COMPLIANCE,
        description: 'The jacket sleeves are too short.',
        evidenceJson: {
          photos: ['https://example.com/issue-1.jpg'],
          files: [],
        },
        openedById: 'buyer_1',
      },
    });
    expect(tx.customOrderDispute.create).toHaveBeenCalledWith({
      data: {
        customOrderId: 'co_1',
        openedById: 'buyer_1',
        reasonType: CustomOrderIssueType.MEASUREMENT_NON_COMPLIANCE,
        buyerStatement: 'The jacket sleeves are too short.',
        brandRespondByAt: expect.any(Date),
        claimDueAt: expect.any(Date),
      },
    });
    {
      const disputeData = tx.customOrderDispute.create.mock.calls[0][0].data;
      expect(
        disputeData.brandRespondByAt.getTime() -
          disputeData.claimDueAt.getTime(),
      ).toBe(19 * 60 * 60 * 1000);
    }
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_1',
        allocationType:
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
        status: {
          in: [
            CustomOrderLedgerAllocationStatus.HELD,
            CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          ],
        },
      },
      data: {
        status: CustomOrderLedgerAllocationStatus.FORFEITED,
      },
    });
    expect(sideEffects.enqueueNotification).toHaveBeenCalledTimes(2);
    expect(result.statusCode).toBe(200);
    expect(result.data.status).toBe(CustomOrderStatus.DELIVERY_ISSUE_REPORTED);

    await new Promise((resolve) => setImmediate(resolve));
    expect(prisma.customOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'co_1',
          adminAttentionRequiredAt: null,
        }),
        data: expect.objectContaining({
          adminAttentionReason: 'ISSUE_REPORTED',
        }),
      }),
    );
  });

  it('sets admin attention and notifies admins when a dispute/issue is opened', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
      }),
    );
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'owner_1' });
    prisma.user.findMany.mockResolvedValue([
      { id: 'admin_1' },
      { id: 'admin_2' },
    ]);

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderIssue: { create: jest.fn() },
      customOrderDispute: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      customOrder: {
        findFirst: jest.fn((args) => prisma.customOrder.findFirst(args)),
        update: jest
          .fn()
          .mockResolvedValue(
            buildOrder({ status: CustomOrderStatus.DELIVERY_ISSUE_REPORTED }),
          ),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await service.reportIssue('buyer_1', 'co_1', {
      issueType: CustomOrderIssueType.WRONG_ITEM,
      description: 'Wrong item delivered.',
      evidenceJson: { photos: ['https://example.com/p.jpg'] },
    });

    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (sideEffects.enqueueNotification.mock.calls.length >= 3) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(
            new Error(
              `admin fan-out did not run; calls=${sideEffects.enqueueNotification.mock.calls.length}`,
            ),
          );
          return;
        }
        setImmediate(tick);
      };
      tick();
    });

    expect(prisma.customOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          adminAttentionReason: 'ISSUE_REPORTED',
        }),
      }),
    );
    expect(sideEffects.enqueueNotification).toHaveBeenCalledTimes(3);
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        recipientIds: ['admin_1', 'admin_2'],
        payload: expect.objectContaining({
          reason: 'ISSUE_REPORTED',
        }),
      }),
    );
  });

  it('rejects issue reporting when the buyer acceptance window is not open', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.COMPLETED,
      }),
    );

    await expect(
      service.reportIssue('buyer_1', 'co_1', {
        issueType: CustomOrderIssueType.WRONG_ITEM,
        description: 'The delivered item is different from the approved order.',
        evidenceJson: { photos: ['https://example.com/proof.jpg'] },
      }),
    ).rejects.toThrow('CUSTOM_ORDER_DISPUTE_WINDOW_CLOSED');
  });

  it('enforces at least one photo on a complaint about the garment', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        buyerAcceptanceWindowEndsAt: new Date(Date.now() + 60 * 60 * 1000),
      }),
    );

    await expect(
      service.reportIssue('buyer_1', 'co_1', {
        issueType: CustomOrderIssueType.WRONG_ITEM,
        description: 'The delivered piece is not what I ordered.',
        evidenceJson: {},
      }),
    ).rejects.toThrow('Dispute evidence must include at least one photo');
  });

  it('does not create a second non-delay complaint or change the consent-pending order under lock', async () => {
    const order = buildOrder({ status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION });
    prisma.customOrder.findFirst.mockResolvedValue(order);
    const tx = {
      $queryRaw: jest.fn(),
      customOrder: { findFirst: jest.fn().mockResolvedValue({ ...order, disputes: [{ status: 'AWAITING_PARTY_CONSENT' }] }), update: jest.fn() },
      customOrderIssue: { create: jest.fn() },
      customOrderDispute: { create: jest.fn() },
      customOrderLedgerAllocation: { updateMany: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async work => work(tx));
    await expect(service.reportIssue('buyer_1', 'co_1', {
      issueType: CustomOrderIssueType.WRONG_ITEM, description: 'Synthetic garment concern',
      evidenceJson: { photos: ['https://example.invalid/proof.jpg'] },
    })).rejects.toThrow('CUSTOM_ORDER_ACTIVE_DISPUTE');
    expect(tx.customOrderIssue.create).not.toHaveBeenCalled();
    expect(tx.customOrderDispute.create).not.toHaveBeenCalled();
    expect(tx.customOrder.update).not.toHaveBeenCalled();
    expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();
  });

  it('blocks another delay case when the locked row is awaiting consent', async () => {
    const order = buildOrder({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: new Date(Date.now() - 36 * 3600000),
      disputes: [],
    });
    prisma.customOrder.findFirst.mockResolvedValue(order);
    const tx = {
      $queryRaw: jest.fn(),
      customOrder: { findFirst: jest.fn().mockResolvedValue({ ...order, disputes: [{ status: 'AWAITING_PARTY_CONSENT', resolvedAt: null }] }) },
      customOrderIssue: { create: jest.fn() },
      customOrderDispute: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async work => work(tx));
    await expect(service.reportIssue('buyer_1', 'co_1', {
      issueType: CustomOrderIssueType.UNREASONABLE_DELAY, description: 'Synthetic overdue production', evidenceJson: {},
    })).rejects.toThrow('CUSTOM_ORDER_DELAY_DISPUTE_');
    expect(tx.customOrderIssue.create).not.toHaveBeenCalled();
    expect(tx.customOrderDispute.create).not.toHaveBeenCalled();
  });

  it('rejects a garment complaint if completion won while its row lock was pending', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
      }),
    );
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrder: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            buildOrder({ status: CustomOrderStatus.COMPLETED }),
          ),
      },
      customOrderIssue: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (work) => work(tx));
    await expect(
      service.reportIssue('buyer_1', 'co_1', {
        issueType: CustomOrderIssueType.WRONG_ITEM,
        description: 'Wrong garment',
        evidenceJson: { photos: ['https://example.com/proof.jpg'] },
      }),
    ).rejects.toThrow('CUSTOM_ORDER_DISPUTE_WINDOW_CLOSED');
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.customOrder.findFirst.mock.invocationCallOrder[0],
    );
    expect(tx.customOrderIssue.create).not.toHaveBeenCalled();
  });

  it('rechecks open delay disputes after locking, preventing two simultaneous submissions', async () => {
    const order = buildOrder({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: new Date(Date.now() - 36 * 3600000),
      disputes: [],
    });
    prisma.customOrder.findFirst.mockResolvedValue(order);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrder: {
        findFirst: jest
          .fn()
          .mockResolvedValue({
            ...order,
            disputes: [{ status: 'OPEN', resolvedAt: null }],
          }),
      },
      customOrderIssue: { create: jest.fn() },
    };
    prisma.$transaction.mockImplementation(async (work) => work(tx));
    await expect(
      service.reportIssue('buyer_1', 'co_1', {
        issueType: CustomOrderIssueType.UNREASONABLE_DELAY,
        description: 'Overdue production',
        evidenceJson: {},
      }),
    ).rejects.toThrow('CUSTOM_ORDER_DELAY_DISPUTE_');
    expect(tx.customOrderIssue.create).not.toHaveBeenCalled();
  });

  it('takes a delay dispute with no photo once the promise has actually been missed', async () => {
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'owner_1' });
    const order = buildOrder({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: new Date(Date.now() - 36 * 60 * 60 * 1000),
      promisedDeliveryAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
      disputes: [],
    });
    prisma.customOrder.findFirst.mockResolvedValue(order);

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderIssue: { create: jest.fn() },
      customOrderDispute: { create: jest.fn() },
      customOrderExtensionRequest: { updateMany: jest.fn() },
      customOrder: {
        findFirst: jest.fn((args) => prisma.customOrder.findFirst(args)),
        update: jest.fn().mockResolvedValue(order),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.reportIssue('buyer_1', 'co_1', {
      issueType: CustomOrderIssueType.UNREASONABLE_DELAY,
      description: 'This is nearly two days past the date I was given.',
      evidenceJson: {},
    });

    expect(result.statusCode).toBe(201);
    const updateArgs = tx.customOrder.update.mock.calls[0][0];
    expect(updateArgs.data.status).toBeUndefined();
    expect(updateArgs.data.adminInterventionReason).toBe('PRODUCTION_OVERDUE');
    expect(updateArgs.data.retentionHoldType).toBe('SUPPORT');
    expect(tx.customOrderExtensionRequest.updateMany).toHaveBeenCalled();
  });

  it('refuses a delay dispute while the order is merely approaching its date', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        promisedProductionAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        promisedDeliveryAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
        disputes: [],
      }),
    );

    await expect(
      service.reportIssue('buyer_1', 'co_1', {
        issueType: CustomOrderIssueType.UNREASONABLE_DELAY,
        description: 'I think this is going to be late.',
        evidenceJson: {},
      }),
    ).rejects.toThrow('CUSTOM_ORDER_DELAY_DISPUTE_NOT_LATE_YET');
  });

  it('blocks a second extension request while one is still outstanding', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        extensionRequests: [
          {
            id: 'ext_1',
            buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
          },
        ],
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'DELIVERY' as any,
        requestedExtraDays: 2,
        reason: 'Unexpected tailoring complexity.',
      }),
    ).rejects.toThrow('CUSTOM_ORDER_EXTENSION_ALREADY_OUTSTANDING');
  });

  it('allows a second request after the first was granted, and refuses a third', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });

    prisma.$queryRaw.mockResolvedValue([{ id: 'brand_1' }]);


    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        approvedExtensionCount: 1,
        totalExtensionDaysGranted: 3,
        extensionRequests: [
          {
            id: 'ext_1',
            buyerResponseStatus: CustomOrderExtensionResponseStatus.ACCEPTED,
            appliedExtraDays: 3,
          },
        ],
      }),
    );
    prisma.customOrder.update.mockResolvedValue(
      buildOrder({
        extensionRequests: [
          {
            id: 'ext_2',
            buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
          },
        ],
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'DELIVERY' as any,
        requestedExtraDays: 3,
        reason: 'Fabric delivery slipped at the mill.',
      }),
    ).resolves.toEqual(expect.objectContaining({ statusCode: 201 }));

    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        approvedExtensionCount: 2,
        totalExtensionDaysGranted: 6,
        extensionRequests: [],
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'DELIVERY' as any,
        requestedExtraDays: 1,
        reason: 'One more delay at the mill.',
      }),
    ).rejects.toThrow('CUSTOM_ORDER_EXTENSION_LIMIT_REACHED');
  });

  it('refuses days beyond the six-day budget even when a request is still available', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        approvedExtensionCount: 1,
        totalExtensionDaysGranted: 5,
        extensionRequests: [],
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'DELIVERY' as any,
        requestedExtraDays: 3,
        reason: 'Needs three more days of finishing.',
      }),
    ).rejects.toThrow('CUSTOM_ORDER_EXTENSION_EXCEEDS_REMAINING_DAYS');
  });

  it('never grants an extension on an order the shopper paid a rush fee on', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        rushSelected: true,
        rushFeeSnapshot: 2500,
        extensionRequests: [],
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'PRODUCTION' as any,
        requestedExtraDays: 1,
        reason: 'Running slightly behind on the rush order.',
      }),
    ).rejects.toThrow('CUSTOM_ORDER_EXTENSION_BLOCKED_BY_RUSH_FEE');
  });

  it('records the original promise and the granted days when a buyer accepts', async () => {
    const originalDelivery = new Date('2026-04-10T10:00:00.000Z');
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        promisedProductionAt: new Date('2026-04-05T10:00:00.000Z'),
        promisedDeliveryAt: originalDelivery,
        extensionRequests: [
          {
            id: 'extension_1',
            requestedExtraDays: 3,
            targetType: 'PRODUCTION',
            buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
          },
        ],
      }),
    );

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderExtensionRequest: { update: jest.fn() },
      customOrderDispute: { create: jest.fn() },
      brand: prisma.brand,
      customOrder: {
        findFirst: prisma.customOrder.findFirst,
        findUnique: jest.fn().mockResolvedValue({
          id: 'co_1',
          promisedProductionAt: new Date('2026-04-05T10:00:00.000Z'),
          promisedDispatchAt: null,
          promisedDeliveryAt: originalDelivery,
          buyerAcceptanceWindowEndsAt: new Date('2026-04-17T10:00:00.000Z'),
          measurementRetentionUntil: new Date('2026-05-10T10:00:00.000Z'),
          originalPromisedDeliveryAt: null,
        }),
        update: jest
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(
            buildOrder({ status: CustomOrderStatus.IN_PRODUCTION }),
          ),
      },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await service.respondToExtension('buyer_1', 'co_1', 'extension_1', {
      response: CustomOrderExtensionResponseStatus.ACCEPTED,
      note: 'Fine, take the time.',
    });

    expect(tx.customOrderExtensionRequest.update).toHaveBeenCalledWith({
      where: {
        id: 'extension_1',
        customOrderId: 'co_1',
        buyerResponseStatus: CustomOrderExtensionResponseStatus.OPEN,
      },
      data: expect.objectContaining({
        buyerResponseStatus: CustomOrderExtensionResponseStatus.ACCEPTED,
        buyerNote: 'Fine, take the time.',
        appliedExtraDays: 3,
      }),
    });

    const grantUpdate = tx.customOrder.update.mock.calls[0][0];


    expect(grantUpdate.data.originalPromisedDeliveryAt).toEqual(
      originalDelivery,
    );
    expect(grantUpdate.data.promisedDeliveryAt).toEqual(
      new Date('2026-04-13T10:00:00.000Z'),
    );
    expect(grantUpdate.data.buyerAcceptanceWindowEndsAt).toEqual(
      new Date('2026-04-20T10:00:00.000Z'),
    );
    expect(grantUpdate.data.measurementRetentionUntil).toEqual(
      new Date('2026-05-13T10:00:00.000Z'),
    );
    expect(grantUpdate.data.totalExtensionDaysGranted).toEqual({
      increment: 3,
    });
    expect(grantUpdate.data.approvedExtensionCount).toEqual({ increment: 1 });
  });

  it('updates buyer measurements before acceptance when revalidated total is unchanged', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
        paymentStatus: PaymentStatus.PAID,
        createdAt: new Date(),
      }),
    );
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      brandId: 'brand_1',
      sourceType: 'PRODUCT',
      sourceId: 'product_1',
      notes: null,
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      rules: [],
      versions: [
        {
          id: 'configuration_version_1',
          snapshotJson: {
            baseProductionCharge: '1200',
            fabricCostPerYard: '300',
            rushEnabled: false,
            rushFee: null,
            requiredMeasurementKeys: ['WOMEN_WAIST'],
            requiredFreeformPointIds: [],
            rules: [],
            notes: null,
          },
        },
      ],
    });
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    pricingService.validateConfigurationRules.mockReturnValue([]);
    pricingService.buildPricePreview.mockReturnValue({
      computedYards: 2,
      matchedRule: { priority: 1, isFallback: true },
      buyerPriceSummary: { grandTotal: 1500, currency: 'NGN' },
    });

    const updatedOrder = buildOrder({
      status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
      measurementSnapshotJson: { WOMEN_WAIST: 75 },
    });
    prisma.customOrder.update.mockResolvedValue(updatedOrder);
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'owner_1' });

    const result = await service.updateBuyerMeasurementsBeforeAcceptance(
      'buyer_1',
      'co_1',
      {
        measurementValues: { WOMEN_WAIST: 75 },
        reason: 'Updated fit preference before acceptance.',
      },
    );

    expect(prisma.customOrder.update).toHaveBeenCalled();
    expect(result.statusCode).toBe(200);
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        customOrderId: 'co_1',
        recipientIds: ['owner_1'],
      }),
    );
  });

  it('a concurrent second accept writes nothing once the first committed (CYCLE-I-I13-01)', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
        paymentStatus: PaymentStatus.PAID,
        progressEvents: [],
      }),
    );
    const tx = {

      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'member_1' }])
        .mockResolvedValueOnce([{ id: 'brand_1' }])
        .mockResolvedValueOnce([]),
      customOrder: { update: jest.fn() },
      customOrderLedgerAllocation: { updateMany: jest.fn() },
    };
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await expect(
      service.acceptBrandOrder('owner_1', 'brand_1', 'co_1', {}),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'CUSTOM_ORDER_STATE_CHANGED' }),
    });
    expect(tx.$queryRaw.mock.calls[2][0].join('?')).toMatch(
      /"status" = \?::"CustomOrderStatus"\s+FOR UPDATE/,
    );
    expect(tx.customOrder.update).not.toHaveBeenCalled();
    expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();
    expect(sideEffects.enqueueNotification).not.toHaveBeenCalled();
  });

  it('accepts a paid custom order and releases the acceptance allocation', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
        paymentStatus: PaymentStatus.PAID,
        progressEvents: [],
      }),
    );

    const updatedOrder = buildOrder({
      status: CustomOrderStatus.ACCEPTED,
      currentProgressStage: 'ORDER_RECEIVED',
      acceptedAt: new Date('2026-03-12T10:00:00.000Z'),
    });

    const tx = {

      $queryRaw: jest.fn().mockResolvedValue([{ id: 'brand_1' }]),
      customOrder: {
        update: jest.fn().mockResolvedValue(updatedOrder),
      },
      customOrderLedgerAllocation: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    const result = await service.acceptBrandOrder(
      'owner_1',
      'brand_1',
      'co_1',
      {
        note: 'We can start production immediately.',
      },
    );

    expect(tx.customOrder.update).toHaveBeenCalledWith({
      where: { id: 'co_1' },
      data: expect.objectContaining({
        status: CustomOrderStatus.ACCEPTED,
        currentProgressStage: 'ORDER_RECEIVED',
        progressEvents: {
          create: expect.objectContaining({
            stage: 'ORDER_RECEIVED',
            note: 'We can start production immediately.',
            changedById: 'owner_1',
          }),
        },
      }),
      include: expect.any(Object),
    });
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_1',
        allocationType:
          CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
        status: CustomOrderLedgerAllocationStatus.HELD,
      },
      data: {
        status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
        eligibleAt: expect.any(Date),
      },
    });
    expect(sideEffects.enqueueNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        customOrderId: 'co_1',
        recipientIds: ['buyer_1'],
      }),
    );
    expect(result.statusCode).toBe(200);
    expect(result.data.status).toBe(CustomOrderStatus.ACCEPTED);
  });

  it('blocks extension requests when the order state is no longer eligible', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
      }),
    );

    await expect(
      service.createExtensionRequest('owner_1', 'brand_1', 'co_1', {
        targetType: 'PRODUCTION' as any,
        requestedExtraDays: 2,
        reason: 'Need more time to finish production.',
      }),
    ).rejects.toThrow('CUSTOM_ORDER_EXTENSION_NOT_ALLOWED_FOR_STATE');
  });

  it('blocks invalid lifecycle jumps for brand updates', async () => {
    prisma.brand.findUnique.mockResolvedValue({ id: 'brand_1' });
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.ACCEPTED,
      }),
    );

    await expect(
      service.updateLifecycleStatus('owner_1', 'brand_1', 'co_1', {
        status: CustomOrderStatus.CLOSED,
      }),
    ).rejects.toThrow('CUSTOM_ORDER_INVALID_STATE_TRANSITION');
  });

  it('only requires the brand-configured measurement keys for preview pricing', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      isActive: true,
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: ['WOMEN_WAIST'],
      requiredFreeformPointIds: [],
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.upsert.mockResolvedValue({
      id: 'intent_1',
      expiresAt: new Date('2026-03-16T12:00:00.000Z'),
    });

    pricingService.validateConfigurationRules.mockReturnValue([]);
    pricingService.buildPricePreview.mockReturnValue({
      computedYards: 3.5,
      matchedRule: { priority: 1, isFallback: true },
      buyerPriceSummary: { grandTotal: 121000, currency: 'NGN' },
    });

    await service.createPricePreview('buyer_1', {
      configurationId: 'configuration_1',
      configurationVersionId: 'configuration_version_1',
      measurementValues: {
        WOMEN_WAIST: 76,
      },
      rushSelected: false,
      shippingAddress: null,
    } as any);

    expect(pricingService.buildPricePreview).toHaveBeenCalledWith(
      expect.objectContaining({
        requiredMeasurementKeys: ['WOMEN_WAIST'],
      }),
    );
  });

  it('uses explicit Design measurement contracts for preview pricing before legacy collection fallback', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      brandId: 'brand_1',
      isActive: true,
      sourceType: 'DESIGN',
      sourceId: 'design_1',
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: [
        'WOMEN_CHEST_FULL_BUST',
        'WOMEN_WAIST',
        'WOMEN_HIP',
      ],
      requiredFreeformPointIds: [],
      notes: null,
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.collection.findUnique.mockResolvedValue({
      customMeasurementKeys: ['WOMEN_WAIST'],
      customFreeformPointIds: [],
      customGender: 'WOMEN',
      type: 'WOMEN',
      categoryType: { slug: 'eveningwear' },
    });
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.upsert.mockResolvedValue({
      id: 'intent_1',
      expiresAt: new Date('2026-03-16T12:00:00.000Z'),
    });
    pricingService.validateConfigurationRules.mockReturnValue([]);
    pricingService.buildPricePreview.mockReturnValue({
      computedYards: 3.5,
      matchedRule: { priority: 1, isFallback: true },
      buyerPriceSummary: { grandTotal: 121000, currency: 'NGN' },
    });

    await service.createPricePreview('buyer_1', {
      configurationId: 'configuration_1',
      configurationVersionId: 'configuration_version_1',
      measurementValues: {
        WOMEN_WAIST: 76,
      },
      rushSelected: false,
      shippingAddress: null,
    } as any);

    expect(prisma.collection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'design_1' } }),
    );
    expect(pricingService.buildPricePreview).toHaveBeenCalledWith(
      expect.objectContaining({
        requiredMeasurementKeys: ['WOMEN_WAIST'],
      }),
    );
  });

  it('keeps preview pricing available when chart-only measurements are missing', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      isActive: true,
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: ['WOMEN_WAIST'],
      requiredFreeformPointIds: [],
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.upsert.mockResolvedValue({
      id: 'intent_1',
      expiresAt: new Date('2026-03-16T12:00:00.000Z'),
    });
    pricingService.validateConfigurationRules.mockReturnValue([]);
    pricingService.buildPricePreview.mockReturnValue({
      computedYards: 3.5,
      matchedRule: { priority: 1, isFallback: true },
      buyerPriceSummary: { grandTotal: 121000, currency: 'NGN' },
    });

    const result = await service.createPricePreview('buyer_1', {
      configurationId: 'configuration_1',
      configurationVersionId: 'configuration_version_1',
      measurementValues: {
        WOMEN_WAIST: 76,
      },
      rushSelected: false,
      shippingAddress: null,
    } as any);

    expect(result.data.quoteStatus).toBe('AUTO_PRICED');
    expect(result.data.checkoutIntentId).toBe('intent_1');
    expect(result.data.computedSize).toBeNull();
    expect(result.data.conversionGuidance).toContain('bust/chest');
    expect(prisma.customOrderCheckoutIntent.upsert).toHaveBeenCalled();
    expect(pricingService.buildPricePreview).toHaveBeenCalled();
  });

  it('rejects preview pricing when a configured required measurement is missing without registry rows', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      isActive: true,
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: ['WOMEN_WAIST'],
      requiredFreeformPointIds: [],
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.findUnique.mockResolvedValue(null);
    pricingService.validateConfigurationRules.mockReturnValue([]);

    await expect(
      service.createPricePreview('buyer_1', {
        configurationId: 'configuration_1',
        configurationVersionId: 'configuration_version_1',
        measurementValues: {},
        rushSelected: false,
        shippingAddress: null,
      } as any),
    ).rejects.toThrow('Missing measurement value for WOMEN_WAIST');

    expect(prisma.customOrderCheckoutIntent.upsert).not.toHaveBeenCalled();
    expect(pricingService.buildPricePreview).not.toHaveBeenCalled();
  });

  it('blocks a new custom preview when the same source has a paid active order', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      isActive: true,
      sourceType: 'PRODUCT',
      sourceId: 'product_1',
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: ['WOMEN_WAIST'],
      requiredFreeformPointIds: [],
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'configuration_1' },
    ]);
    prisma.customOrder.findMany.mockResolvedValue([
      {
        id: 'order_1',
        status: CustomOrderStatus.IN_PRODUCTION,
        paymentStatus: PaymentStatus.PAID,
      },
    ]);

    await expect(
      service.createPricePreview('buyer_1', {
        configurationId: 'configuration_1',
        configurationVersionId: 'configuration_version_1',
        measurementValues: { WOMEN_WAIST: 76 },
        rushSelected: false,
        shippingAddress: null,
      } as any),
    ).rejects.toThrow('CUSTOM_ORDER_PAID_ACTIVE_DUPLICATE');
  });

  it('allows a new custom preview when the same source has only completed allowed orders', async () => {
    prisma.customOrderConfiguration.findUnique.mockResolvedValue({
      id: 'configuration_1',
      isActive: true,
      sourceType: 'PRODUCT',
      sourceId: 'product_1',
      baseProductionCharge: 100000,
      fabricCostPerYard: 6000,
      rushEnabled: false,
      rushFee: null,
      requiredMeasurementKeys: ['WOMEN_WAIST'],
      requiredFreeformPointIds: [],
      rules: [],
      brand: {
        currency: 'NGN',
        verificationStatus: BrandVerificationStatus.APPROVED,
      },
      versions: [{ id: 'configuration_version_1' }],
    });
    prisma.customOrderConfiguration.findMany.mockResolvedValue([
      { id: 'configuration_1' },
    ]);
    prisma.customOrder.findMany.mockResolvedValue([
      {
        id: 'order_1',
        status: CustomOrderStatus.COMPLETED,
        paymentStatus: PaymentStatus.PAID,
      },
    ]);
    prisma.measurementPoint.findMany.mockResolvedValue([]);
    prisma.userSizeFitProfile.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.findUnique.mockResolvedValue(null);
    prisma.customOrderCheckoutIntent.upsert.mockResolvedValue({
      id: 'intent_1',
      expiresAt: new Date('2026-03-16T12:00:00.000Z'),
    });
    pricingService.validateConfigurationRules.mockReturnValue([]);
    pricingService.buildPricePreview.mockReturnValue({
      computedYards: 3.5,
      matchedRule: { priority: 1, isFallback: true },
      buyerPriceSummary: { grandTotal: 121000, currency: 'NGN' },
    });

    const result = await service.createPricePreview('buyer_1', {
      configurationId: 'configuration_1',
      configurationVersionId: 'configuration_version_1',
      measurementValues: { WOMEN_WAIST: 76 },
      rushSelected: false,
      shippingAddress: null,
    } as any);

    expect(result.data.checkoutIntentId).toBe('intent_1');
  });

  it('stores only the chart subtree and returns the saved display preference', async () => {
    prisma.$executeRaw = jest.fn().mockResolvedValue(1);
    prisma.user.findUnique.mockResolvedValue({
      notificationSettings: {
        customOrders: {
          displayChartFamily: 'NIGERIA',
          displayChartUpdatedAtMs: 12345,
        },
      },
    });
    await service.updateDisplayChartPreference('buyer_1', {
      displayChartFamily: 'NIGERIA',
      updatedAtMs: 12345,
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    const sql = prisma.$executeRaw.mock.calls[0][0];
    expect(sql.text).toContain('jsonb_set');
    expect(sql.text).not.toContain('buyer_1');
    expect(sql.values).toEqual([
      JSON.stringify({
        displayChartFamily: 'NIGERIA',
        displayChartUpdatedAtMs: 12345,
      }),
      'buyer_1',
    ]);
    const result = await service.getDisplayChartPreference('buyer_1');
    expect(result.data.displayChartFamily).toBe('NIGERIA');
    expect(result.data.updatedAtMs).toBe(12345);
  });
  it('rejects a chart preference save for a missing account', async () => {
    prisma.$executeRaw = jest.fn().mockResolvedValue(0);
    await expect(
      service.updateDisplayChartPreference('buyer_1', {
        displayChartFamily: 'NIGERIA',
        updatedAtMs: 12345,
      }),
    ).rejects.toThrow('Account not found');
  });

  it.each([
    [CustomOrderStatus.DRAFT, PaymentStatus.PENDING],
    [CustomOrderStatus.PENDING_PAYMENT, PaymentStatus.PENDING],
    [CustomOrderStatus.PENDING_BRAND_ACCEPTANCE, PaymentStatus.FAILED],
    [CustomOrderStatus.ACCEPTED, PaymentStatus.REFUNDED],
  ])(
    'blocks updateBrandProgressStage for unpaid/refunded order (%s / %s)',
    async (status, paymentStatus) => {
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({ status, paymentStatus }),
      );

      await expect(
        service.updateBrandProgressStage('owner_1', 'brand_1', 'co_1', {
          stage: 'DESIGN_MODE' as any,
        }),
      ).rejects.toThrow('CUSTOM_ORDER_PAYMENT_REQUIRED');
      expect(prisma.customOrder.update).not.toHaveBeenCalled();
    },
  );

  it('rejects DRAFT or PENDING_PAYMENT progress updates even if marked PAID', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.PENDING_PAYMENT,
        paymentStatus: PaymentStatus.PAID,
      }),
    );

    await expect(
      service.updateBrandProgressStage('owner_1', 'brand_1', 'co_1', {
        stage: 'DESIGN_MODE' as any,
      }),
    ).rejects.toThrow('CUSTOM_ORDER_INVALID_STATE');
    expect(prisma.customOrder.update).not.toHaveBeenCalled();
  });

  it('blocks updateLifecycleStatus and confirmDelivery when paymentStatus is not PAID', async () => {
    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.READY_FOR_DISPATCH,
        paymentStatus: PaymentStatus.PENDING,
      }),
    );

    await expect(
      service.updateLifecycleStatus('owner_1', 'brand_1', 'co_1', {
        status: CustomOrderStatus.IN_TRANSIT,
      }),
    ).rejects.toThrow('CUSTOM_ORDER_PAYMENT_REQUIRED');

    prisma.customOrder.findFirst.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        paymentStatus: PaymentStatus.REFUNDED,
      }),
    );

    await expect(
      service.confirmDelivery('buyer_1', 'co_1', {}),
    ).rejects.toThrow('CUSTOM_ORDER_PAYMENT_REQUIRED');
    expect(prisma.customOrder.update).not.toHaveBeenCalled();
  });

  it('allows PAID accepted custom orders to progress and update lifecycle status', async () => {
    const paidAccepted = buildOrder({
      status: CustomOrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.PAID,
      lane: 'ACTIVE',
    });
    prisma.customOrder.findFirst.mockResolvedValue(paidAccepted);
    prisma.customOrder.findUniqueOrThrow = jest
      .fn()
      .mockResolvedValue(paidAccepted);
    prisma.customOrder.update.mockResolvedValue(
      buildOrder({
        status: CustomOrderStatus.IN_PRODUCTION,
        paymentStatus: PaymentStatus.PAID,
        currentProgressStage: 'DESIGN_MODE',
      }),
    );

    const res = await service.updateBrandProgressStage(
      'owner_1',
      'brand_1',
      'co_1',
      { stage: 'DESIGN_MODE' as any },
    );

    expect(res.statusCode).toBe(200);
    expect(prisma.customOrder.update).toHaveBeenCalledTimes(1);
  });

  describe('buyer and brand order detail', () => {
    const disputeRow = {
      id: 'dispute_1',
      customOrderId: 'co_1',
      openedById: 'buyer_1',
      status: 'AWAITING_PARTY_CONSENT',
      reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
      buyerStatement: 'It is late',
      brandResponse: 'Fabric arrived late',
      adminNotes: 'Staff only note',
      resolution: null,
      assignedAdminId: 'admin_assigned',
      openedAt: new Date('2026-03-12T09:00:00.000Z'),
      brandRespondByAt: new Date('2026-03-13T09:00:00.000Z'),
      resolvedAt: null,
      createdAt: new Date('2026-03-12T09:00:00.000Z'),
      updatedAt: new Date('2026-03-12T10:00:00.000Z'),
      claimedByAdminId: 'admin_claimed',
      claimedAt: new Date('2026-03-12T09:30:00.000Z'),
      claimDueAt: new Date('2026-03-12T13:00:00.000Z'),
      escalatedAt: null,
      escalationCount: 0,
      handoverToAdminId: 'admin_successor',
      handoverRequestedAt: new Date('2026-03-12T09:40:00.000Z'),
      handoverReason: 'Going on leave',
      handoverApprovedById: 'admin_super',
      handoverApprovedAt: null,
      handoverRejectedAt: null,
      handoverRejectReason: null,
      proposedResolution: 'MEDIATED_EXTENSION',
      proposedByAdminId: 'admin_claimed',
      proposedAt: new Date('2026-03-12T09:50:00.000Z'),
      proposalNote: 'Two more days',
      proposalExtraDays: 2,
      proposalRefundAmount: null,
      proposalConsentBy: 'BUYER',
      proposalRespondByAt: new Date('2026-03-14T09:00:00.000Z'),
      buyerConsentAt: null,
      buyerDeclinedAt: null,
      brandConsentAt: null,
      brandDeclinedAt: null,
      resolvedByAdminId: 'admin_resolver',
    };

    const staffDisputeKeys = [
      'adminNotes',
      'assignedAdminId',
      'claimedByAdminId',
      'claimedAt',
      'claimDueAt',
      'escalatedAt',
      'escalationCount',
      'handoverToAdminId',
      'handoverRequestedAt',
      'handoverReason',
      'handoverApprovedById',
      'handoverApprovedAt',
      'handoverRejectedAt',
      'handoverRejectReason',
      'proposedByAdminId',
      'resolvedByAdminId',
    ];

    const partyDisputeView = {
      id: 'dispute_1',
      customOrderId: 'co_1',
      openedById: 'buyer_1',
      status: 'AWAITING_PARTY_CONSENT',
      reasonType: CustomOrderIssueType.UNREASONABLE_DELAY,
      buyerStatement: 'It is late',
      brandResponse: 'Fabric arrived late',
      resolution: null,
      openedAt: disputeRow.openedAt,
      brandRespondByAt: disputeRow.brandRespondByAt,
      resolvedAt: null,
      createdAt: disputeRow.createdAt,
      updatedAt: disputeRow.updatedAt,
      proposedResolution: 'MEDIATED_EXTENSION',
      proposedAt: disputeRow.proposedAt,
      proposalNote: 'Two more days',
      proposalExtraDays: 2,
      proposalRefundAmount: null,
      proposalConsentBy: 'BUYER',
      proposalRespondByAt: disputeRow.proposalRespondByAt,
      buyerConsentAt: null,
      buyerDeclinedAt: null,
      brandConsentAt: null,
      brandDeclinedAt: null,
      proposal: {
        resolution: 'MEDIATED_EXTENSION',
        note: 'Two more days',
        extraDays: 2,
        refundAmount: null,
        consentBy: 'BUYER',
        respondByAt: disputeRow.proposalRespondByAt,
        buyerConsentAt: null,
        buyerDeclinedAt: null,
        brandConsentAt: null,
        brandDeclinedAt: null,
      },
    };

    const chartLock = {
      computedSize: 'M',
      resolverPolicy: 'STRICT',
      displayChartFamily: 'WOMEN_TOPS',
      pricingChartFamily: 'WOMEN_TOPS',
      noDirectMatch: false,
      quoteStatus: 'AUTO_PRICED',
    };

    const detailOrder = () =>
      buildOrder({
        status: CustomOrderStatus.DISPUTED,
        sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
        retentionHoldType: 'DISPUTE',
        retentionHoldReason: 'Open dispute',
        retentionHoldUntil: new Date('2026-06-12T08:00:00.000Z'),
        retentionHoldSetById: 'admin_hold',
        retentionHoldSetAt: new Date('2026-03-12T09:00:00.000Z'),
        internalPriceBreakdownJson: {
          source: 'UNIFIED_CHECKOUT',
          checkoutSessionId: 'checkout_session_1',
          checkoutSessionLineId: 'checkout_line_1',
          baseProductionCharge: '1000.00',
          fabricCostPerYard: '100.00',
          computedYards: '2.00',
          fabricCharge: 200,
          rushFee: 0,
          chartLock,
          measurementAttachmentMeta: {
            attachedAt: '2026-03-12T08:00:00.000Z',
            requiredMeasurementKeys: ['chest'],
            requiredMeasurementCount: 1,
          },
          requiredMeasurementSnapshot: { chest: 102 },
          exceptionReview: {
            status: 'REQUEST_MORE_INFO',
            rationale: 'Send the fabric invoice',
            updatedAt: '2026-03-12T09:10:00.000Z',
            updatedById: 'admin_review',
          },
          exceptionDecision: {
            decision: 'APPROVED',
            rationale: 'Quote matches the invoice',
            approvedQuoteTotal: 1500,
            decidedAt: '2026-03-12T09:20:00.000Z',
            decidedById: 'admin_decider',
          },
        },
        disputes: [disputeRow],
      });

    it('keeps staff ids, staff notes and checkout ids out of the buyer view', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(detailOrder());

      const result = await service.getBuyerOrder('buyer_1', 'co_1');
      const data = result.data as Record<string, any>;

      expect(data).not.toHaveProperty('internalPriceBreakdown');
      expect(data).not.toHaveProperty('retentionHoldSetById');
      expect(data.disputes).toEqual([partyDisputeView]);
      for (const key of staffDisputeKeys) {
        expect(data.disputes[0]).not.toHaveProperty(key);
      }
      expect(data.exceptionDecision).toEqual({
        decision: 'APPROVED',
        rationale: 'Quote matches the invoice',
        approvedQuoteTotal: 1500,
        decidedAt: '2026-03-12T09:20:00.000Z',
      });
      expect(JSON.stringify(data)).not.toMatch(
        /admin_(assigned|claimed|successor|super|resolver|hold|review|decider)|checkout_session_1|checkout_line_1|Staff only note|Going on leave/,
      );

      expect(data.chartLock).toEqual(chartLock);
      expect(data.quoteStatus).toBe('AUTO_PRICED');
      expect(data.retentionHoldType).toBe('DISPUTE');
      expect(data.retentionHoldReason).toBe('Open dispute');
      expect(data.retentionHoldSetAt).toEqual(
        new Date('2026-03-12T09:00:00.000Z'),
      );
      expect(data.delayDispute).toBeDefined();
    });

    it('keeps activity attribution ids out of buyer and brand details without changing event data', async () => {
      const changedAt = new Date('2026-03-12T10:00:00.000Z');
      const progress = {
        id: 'progress_1',
        customOrderId: 'co_1',
        stage: 'IN_PRODUCTION',
        note: 'Cutting started',
        changedAt,
        buyerNotifiedAt: changedAt,
        staleThresholdAt: null,
        staleBuyerWarnedAt: null,
        adminEscalatedAt: null,
      };
      const timeline = ['ADMIN', 'BRAND', 'BUYER', 'SYSTEM'].map(
        (actorType, index) => ({
          id: `event_${index}`,
          customOrderId: 'co_1',
          actorType,
          eventType: 'ADMIN_NOTICE_SENT',
          payloadJson: { audience: 'BOTH', note: 'Order update' },
          createdAt: changedAt,
        }),
      );
      const actorIds = ['staff_admin', 'staff_brand', 'buyer_1', null];
      const originalProgress = { ...progress, changedById: 'staff_stage' };
      const reviewPayload = {
        kind: 'EXCEPTION_REVIEW_REQUEST',
        status: 'APPROVED',
        decidedAt: changedAt.toISOString(),
        rationale: 'Quote matches the invoice',
        approvedQuoteTotal: 1500,
      };
      const reviewEvent = {
        id: 'event_review',
        customOrderId: 'co_1',
        actorType: 'ADMIN',
        eventType: 'ADMIN_ESCALATED',
        payloadJson: reviewPayload,
        createdAt: changedAt,
      };
      const originalReviewPayload = {
        ...reviewPayload,
        decidedById: 'staff_decider',
        updatedById: 'staff_reviewer',
      };
      const originalTimeline = [
        ...timeline.map((event, index) => ({
          ...event,
          actorId: actorIds[index],
        })),
        {
          ...reviewEvent,
          actorId: 'staff_admin',
          payloadJson: originalReviewPayload,
        },
      ];
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({
          sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
          progressEvents: [originalProgress],
          timelineEvents: originalTimeline,
        }),
      );

      const buyer = await service.getBuyerOrder('buyer_1', 'co_1');
      const brand = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      for (const result of [buyer, brand]) {
        expect(result.data.progressEvents).toEqual([progress]);
        expect(result.data.timelineEvents).toEqual([...timeline, reviewEvent]);
        expect(JSON.stringify(result.data)).not.toMatch(
          /staff_admin|staff_brand|staff_stage|staff_decider|staff_reviewer/,
        );
      }
      expect(originalProgress.changedById).toBe('staff_stage');
      expect(originalTimeline.map((event) => event.actorId)).toEqual([
        ...actorIds,
        'staff_admin',
      ]);
      expect(originalTimeline[4].payloadJson).toEqual({
        ...reviewPayload,
        decidedById: 'staff_decider',
        updatedById: 'staff_reviewer',
      });
    });

    it('keeps targeted admin notices visible only to their intended party', async () => {
      const event = (id: string, audience?: string) => ({
        id,
        customOrderId: 'co_1',
        actorType: 'ADMIN',
        actorId: 'staff_admin',
        eventType: 'ADMIN_NOTICE_SENT',
        payloadJson: { audience, note: `Notice ${id}` },
        createdAt: new Date('2026-03-12T10:00:00.000Z'),
      });
      const buyerNotice = event('buyer_notice', 'BUYER');
      const brandNotice = event('brand_notice', 'BRAND');
      const bothNotice = event('both_notice', 'BOTH');
      const unknownNotice = event('unknown_notice', 'UNKNOWN');
      const missingNotice = event('missing_notice');
      const originalTimeline = [
        buyerNotice,
        brandNotice,
        bothNotice,
        unknownNotice,
        missingNotice,
      ];
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({
          sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
          timelineEvents: originalTimeline,
        }),
      );

      const buyer = await service.getBuyerOrder('buyer_1', 'co_1');
      const brand = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const partyNotice = (notice: ReturnType<typeof event>) => ({
        id: notice.id,
        customOrderId: notice.customOrderId,
        actorType: notice.actorType,
        eventType: notice.eventType,
        payloadJson: notice.payloadJson,
        createdAt: notice.createdAt,
      });
      expect(buyer.data.timelineEvents).toEqual([
        partyNotice(buyerNotice),
        partyNotice(bothNotice),
      ]);
      expect(brand.data.timelineEvents).toEqual([
        partyNotice(brandNotice),
        partyNotice(bothNotice),
      ]);
      expect(originalTimeline).toEqual([
        event('buyer_notice', 'BUYER'),
        event('brand_notice', 'BRAND'),
        event('both_notice', 'BOTH'),
        event('unknown_notice', 'UNKNOWN'),
        event('missing_notice'),
      ]);
    });

    it('retains recorded ordinary extension rejection activity and the distinct mediated decline state for both parties', async () => {
      const declinedAt = new Date('2026-03-12T11:00:00.000Z');
      const ordinaryExtensionEvent = {
        id: 'ordinary_extension_event',
        customOrderId: 'co_1',
        actorType: 'BUYER',
        actorId: 'private_buyer_actor',
        eventType: 'EXTENSION_RESOLVED',
        payloadJson: {
          requestId: 'ordinary_extension_request',
          response: 'REJECTED',
          counterDays: null,
          grantedDays: null,
          note: 'Fixture declined the extra time',
        },
        createdAt: declinedAt,
      };
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({
          status: CustomOrderStatus.DISPUTED,
          sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
          disputes: [{ ...disputeRow, status: 'ADMIN_REVIEW', buyerDeclinedAt: declinedAt }],
          timelineEvents: [ordinaryExtensionEvent],
        }),
      );

      const buyer = await service.getBuyerOrder('buyer_1', 'co_1');
      const brand = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const { actorId, ...partyEvent } = ordinaryExtensionEvent;
      for (const result of [buyer, brand]) {
        const data = result.data as Record<string, any>;
        // A stored ordinary rejection is neither filtered nor converted into a
        // mediated extension grant. The mediated decline remains proposal data.
        expect(data.timelineEvents).toEqual([partyEvent]);
        expect(data.disputes[0].status).toBe('ADMIN_REVIEW');
        expect(data.disputes[0].proposal).toEqual(expect.objectContaining({
          resolution: 'MEDIATED_EXTENSION',
          buyerDeclinedAt: declinedAt,
          buyerConsentAt: null,
          brandConsentAt: null,
          brandDeclinedAt: null,
        }));
        expect(JSON.stringify(data)).not.toContain(actorId);
        for (const key of staffDisputeKeys) expect(data.disputes[0]).not.toHaveProperty(key);
      }
    });

    it('gives the buyer the settlement as a nested proposal the order screen reads', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(detailOrder());

      const result = await service.getBuyerOrder('buyer_1', 'co_1');
      const proposal = (result.data as Record<string, any>).disputes[0]
        .proposal;

      expect(proposal).toEqual(
        expect.objectContaining({
          resolution: 'MEDIATED_EXTENSION',
          note: 'Two more days',
          extraDays: 2,
          refundAmount: null,
          consentBy: 'BUYER',
          respondByAt: disputeRow.proposalRespondByAt,
          buyerConsentAt: null,
          buyerDeclinedAt: null,
        }),
      );
      expect(Object.keys(proposal).sort()).toEqual(
        [
          'brandConsentAt',
          'brandDeclinedAt',
          'buyerConsentAt',
          'buyerDeclinedAt',
          'consentBy',
          'extraDays',
          'note',
          'refundAmount',
          'resolution',
          'respondByAt',
        ].sort(),
      );
      expect(JSON.stringify(proposal)).not.toMatch(/admin_/);
    });

    it('sends a null proposal when no settlement has been put to the parties', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({
          status: CustomOrderStatus.DISPUTED,
          sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
          disputes: [
            {
              ...disputeRow,
              status: 'OPEN',
              proposedResolution: null,
              proposedByAdminId: null,
              proposedAt: null,
              proposalNote: null,
              proposalExtraDays: null,
              proposalConsentBy: null,
              proposalRespondByAt: null,
            },
          ],
        }),
      );

      const buyer = await service.getBuyerOrder('buyer_1', 'co_1');
      const brand = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');

      for (const result of [buyer, brand]) {
        const dispute = (result.data as Record<string, any>).disputes[0];
        expect(dispute).toHaveProperty('proposal', null);
        expect(dispute.proposedResolution).toBeNull();
      }
    });

    it('gives the brand its pricing breakdown without checkout ids or staff ids', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(detailOrder());

      const result = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const data = result.data as Record<string, any>;

      expect(data.internalPriceBreakdown).toEqual({
        source: 'UNIFIED_CHECKOUT',
        baseProductionCharge: '1000.00',
        fabricCostPerYard: '100.00',
        computedYards: '2.00',
        fabricCharge: 200,
        rushFee: 0,
        chartLock,
        measurementAttachmentMeta: {
          attachedAt: '2026-03-12T08:00:00.000Z',
          requiredMeasurementKeys: ['chest'],
          requiredMeasurementCount: 1,
        },
        requiredMeasurementSnapshot: { chest: 102 },
        exceptionReview: {
          status: 'REQUEST_MORE_INFO',
          rationale: 'Send the fabric invoice',
          updatedAt: '2026-03-12T09:10:00.000Z',
        },
        exceptionDecision: {
          decision: 'APPROVED',
          rationale: 'Quote matches the invoice',
          approvedQuoteTotal: 1500,
          decidedAt: '2026-03-12T09:20:00.000Z',
        },
      });
      expect(data).not.toHaveProperty('retentionHoldSetById');
      expect(data.disputes).toEqual([partyDisputeView]);
      expect(data.disputes[0].brandRespondByAt).toEqual(
        disputeRow.brandRespondByAt,
      );
      expect(JSON.stringify(data)).not.toMatch(
        /admin_(assigned|claimed|successor|super|resolver|hold|review|decider)|checkout_session_1|checkout_line_1|Staff only note|Going on leave/,
      );
      expect(data.chartLock).toEqual(chartLock);
    });

    it('leaves a missing breakdown and missing disputes as they were for the brand', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(
        buildOrder({
          sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
          internalPriceBreakdownJson: null,
          disputes: [],
        }),
      );

      const result = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const data = result.data as Record<string, any>;

      expect(data.internalPriceBreakdown).toBeNull();
      expect(data.disputes).toEqual([]);
      expect(data.exceptionDecision).toBeNull();
      expect(data.chartLock).toBeNull();
    });
  });

  describe('shopper contact before dispatch', () => {
    const contact = {
      customerName: 'Dami Ade',
      email: 'dami.ade@gmail.com',
      phone: '+2348012345678',
    };
    const address = {
      firstName: 'Dami',
      street: '12 Allen Avenue',
      city: 'Lagos',
      phone: '+2348012345678',
    };
    const contactOrder = (overrides: Record<string, unknown> = {}) =>
      buildOrder({
        sourcePrimaryMediaUrlSnapshot: 'https://cdn.example.com/jacket.jpg',
        contactInfoJson: contact,
        shippingAddressJson: address,
        lane: 'ACTIVE',
        deliveredAt: null,
        completedAt: null,
        ...overrides,
      });

    beforeEach(() => {
      prisma.customOrderCheckoutSession.findFirst = jest
        .fn()
        .mockResolvedValue(null);
    });

    const maskedContact = {
      customerName: 'Dami Ade',
      email: 'd\u2022\u2022\u2022@gmail.com',
      phone: '\u2022\u2022\u2022\u2022 5678',
    };
    const maskedAddress = {
      firstName: 'Dami',
      street: '12 Allen Avenue',
      city: 'Lagos',
      phone: '\u2022\u2022\u2022\u2022 5678',
    };
    const heldNote =
      'Phone and email stay hidden while a dispute, issue or refund is open on this order.';
    const endedNote =
      'Phone and email stay hidden because this order ended before it was ready for dispatch.';

    it.each([
      CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
      CustomOrderStatus.ACCEPTED,
      CustomOrderStatus.IN_PRODUCTION,
    ])(
      'masks email and phone for the brand while the order is %s',
      async (status) => {
        prisma.customOrder.findFirst.mockResolvedValue(
          contactOrder({ status }),
        );

        const result = await service.getBrandOrder(
          'owner_1',
          'brand_1',
          'co_1',
        );
        const data = result.data as Record<string, any>;

        expect(data.contactInfo).toEqual(maskedContact);
        expect(data.shippingAddress).toEqual(maskedAddress);
        expect(data.contactMasked).toBe(true);
        expect(data.contactMaskedUntil).toBe('DISPATCH');
        expect(data.phoneMasked).toBe(true);
        expect(data.emailMasked).toBe(true);
        expect(data.phoneVisibleFrom).toBe('READY_FOR_DISPATCH');
        expect(data.emailVisibleFrom).toBe('DISPATCH');
        expect(data.contactVisibilityNote).toBe(
          'Phone shown once the order is ready for dispatch. Email shown once you dispatch it.',
        );
        expect(JSON.stringify(data)).not.toMatch(/dami\.ade|2348012345678/);
      },
    );

    it.each([
      { status: CustomOrderStatus.READY_FOR_DISPATCH },
      {
        status: CustomOrderStatus.READY_FOR_DISPATCH,
        currentProgressStage: 'READY_FOR_DELIVERY',
      },
    ])(
      'shows the brand the full phone but a masked email at READY_FOR_DISPATCH (%o)',
      async (overrides) => {
        prisma.customOrder.findFirst.mockResolvedValue(contactOrder(overrides));

        const result = await service.getBrandOrder(
          'owner_1',
          'brand_1',
          'co_1',
        );
        const data = result.data as Record<string, any>;

        expect(data.contactInfo).toEqual({
          ...maskedContact,
          phone: '+2348012345678',
        });
        expect(data.shippingAddress).toEqual(address);
        expect(data.phoneMasked).toBe(false);
        expect(data.emailMasked).toBe(true);
        expect(data.phoneVisibleFrom).toBeNull();
        expect(data.emailVisibleFrom).toBe('DISPATCH');
        expect(data.contactMasked).toBe(true);
        expect(data.contactMaskedUntil).toBe('DISPATCH');
        expect(data.contactVisibilityNote).toBe(
          'Email shown once you dispatch the order.',
        );
        expect(JSON.stringify(data)).not.toMatch(/dami\.ade/);
      },
    );

    it('reveals ready-stage phone only to the order brand through the actual access boundary', async () => {
      prisma.customOrder.findUnique = jest.fn().mockResolvedValue({
        brandId: 'brand_1',
      });
      prisma.brand.findFirst = jest.fn(async ({ where }: any) => ({
        id: where.OR[0].id,
      }));
      const permissions = {
        assertPermission: jest.fn(async (userId: string, brandId: string) => {
          if (userId !== 'owner_1' || brandId !== 'brand_1') {
            throw new ForbiddenException('Synthetic unauthorized brand');
          }
        }),
      };
      const realAccess = new CustomOrderAccessService(prisma, permissions as any);
      (service as any).customOrderAccessService = realAccess;
      prisma.customOrder.findFirst.mockResolvedValue(contactOrder({
        status: CustomOrderStatus.READY_FOR_DISPATCH,
        currentProgressStage: 'READY_FOR_DELIVERY',
      }));

      const authorized = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const detail = authorized.data as Record<string, any>;
      expect(detail.contactInfo.phone).toBe(contact.phone);
      expect(detail.contactInfo.email).toBe(maskedContact.email);
      expect(detail.phoneMasked).toBe(false);
      expect(detail.emailMasked).toBe(true);
      expect(prisma.customOrder.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'co_1', brandId: 'brand_1' } }),
      );

      prisma.customOrder.findFirst.mockClear();
      await expect(service.getBrandOrder('owner_2', 'brand_2', 'co_1'))
        .rejects.toBeInstanceOf(NotFoundException);
      await expect(service.getBrandOrder('owner_2', 'brand_1', 'co_1'))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.customOrder.findFirst).not.toHaveBeenCalled();

      prisma.customOrder.findMany.mockClear();
      await expect(service.listBrandOrders('owner_2', 'brand_1', {}))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.customOrder.findMany).not.toHaveBeenCalled();
      expect(prisma.customOrder.update).not.toHaveBeenCalled();
      expect(prisma.customOrder.updateMany).not.toHaveBeenCalled();
    });

    it('keeps the phone shown for a dispute opened after READY_FOR_DISPATCH', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(
        contactOrder({
          status: CustomOrderStatus.DISPUTED,
          currentProgressStage: 'READY_FOR_DELIVERY',
        }),
      );

      const result = await service.getBrandOrder('owner_1', 'brand_1', 'co_1');
      const data = result.data as Record<string, any>;

      expect(data.contactInfo.phone).toBe('+2348012345678');
      expect(data.contactInfo.email).toBe('d\u2022\u2022\u2022@gmail.com');
      expect(data.phoneMasked).toBe(false);
      expect(data.emailMasked).toBe(true);
    });

    it.each([
      { status: CustomOrderStatus.DISPUTED, note: heldNote },
      { status: CustomOrderStatus.DELIVERY_ISSUE_REPORTED, note: heldNote },
      { status: CustomOrderStatus.REFUND_IN_PROGRESS, note: heldNote },
      { status: CustomOrderStatus.REJECTED_BY_BRAND, note: endedNote },
      { status: CustomOrderStatus.CLOSED, note: endedNote },
    ])(
      'keeps email and phone masked when the order is $status before READY_FOR_DISPATCH',
      async ({ status, note }) => {
        prisma.customOrder.findFirst.mockResolvedValue(
          contactOrder({ status, currentProgressStage: 'DESIGN_MODE' }),
        );

        const result = await service.getBrandOrder(
          'owner_1',
          'brand_1',
          'co_1',
        );
        const data = result.data as Record<string, any>;

        expect(data.contactInfo).toEqual(maskedContact);
        expect(data.shippingAddress).toEqual(maskedAddress);
        expect(data.contactMasked).toBe(true);
        expect(data.phoneMasked).toBe(true);
        expect(data.emailMasked).toBe(true);
        expect(data.phoneVisibleFrom).toBeNull();
        expect(data.emailVisibleFrom).toBeNull();
        expect(data.contactMaskedUntil).toBeNull();
        expect(data.contactVisibilityNote).toBe(note);
        expect(JSON.stringify(data)).not.toMatch(/dami\.ade|2348012345678/);
      },
    );

    it.each([
      { status: CustomOrderStatus.IN_TRANSIT, lane: 'IN_DELIVERY' },
      {
        status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
        lane: 'IN_DELIVERY',
        deliveredAt: new Date('2026-03-12T08:00:00.000Z'),
      },
      {
        status: CustomOrderStatus.COMPLETED,
        lane: 'TERMINAL',
        completedAt: new Date('2026-03-13T08:00:00.000Z'),
      },
      { status: CustomOrderStatus.DISPUTED, lane: 'IN_DELIVERY' },
      {
        status: CustomOrderStatus.CLOSED,
        lane: 'TERMINAL',
        completedAt: new Date('2026-03-13T08:00:00.000Z'),
      },
    ])(
      'shows the brand the full contact once the order is $status in lane $lane',
      async (overrides) => {
        prisma.customOrder.findFirst.mockResolvedValue(contactOrder(overrides));

        const result = await service.getBrandOrder(
          'owner_1',
          'brand_1',
          'co_1',
        );
        const data = result.data as Record<string, any>;

        expect(data.contactInfo).toEqual(contact);
        expect(data.shippingAddress).toEqual(address);
        expect(data.contactMasked).toBe(false);
        expect(data.contactMaskedUntil).toBeNull();
        expect(data.phoneMasked).toBe(false);
        expect(data.emailMasked).toBe(false);
        expect(data.contactVisibilityNote).toBeNull();
      },
    );

    it('shows the buyer their own contact in full before dispatch', async () => {
      prisma.customOrder.findFirst.mockResolvedValue(
        contactOrder({ status: CustomOrderStatus.ACCEPTED }),
      );

      const result = await service.getBuyerOrder('buyer_1', 'co_1');
      const data = result.data as Record<string, any>;

      expect(data.contactInfo).toEqual(contact);
      expect(data.shippingAddress).toEqual(address);
      expect(data).not.toHaveProperty('contactMasked');
    });

    it('masks the buyer row of the brand order list before dispatch only', async () => {
      prisma.$transaction.mockImplementation(async (arg: any) =>
        Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
      );
      prisma.customOrder.findMany.mockResolvedValue([
        contactOrder({ id: 'co_1', status: CustomOrderStatus.IN_PRODUCTION }),
        contactOrder({
          id: 'co_3',
          status: CustomOrderStatus.READY_FOR_DISPATCH,
        }),
        contactOrder({
          id: 'co_2',
          status: CustomOrderStatus.IN_TRANSIT,
          lane: 'IN_DELIVERY',
        }),
      ]);
      prisma.customOrder.count = jest.fn().mockResolvedValue(3);

      const brand = await service.listBrandOrders('owner_1', 'brand_1', {});
      const [early, ready, shipped] = (brand.data as any).items;

      expect(early.buyer).toEqual({
        name: 'Dami Ade',
        email: 'd\u2022\u2022\u2022@gmail.com',
        phone: '\u2022\u2022\u2022\u2022 5678',
      });
      expect(early.contactMasked).toBe(true);
      expect(early.contactMaskedUntil).toBe('DISPATCH');
      expect(early.phoneVisibleFrom).toBe('READY_FOR_DISPATCH');
      expect(ready.buyer).toEqual({
        name: 'Dami Ade',
        email: 'd\u2022\u2022\u2022@gmail.com',
        phone: '+2348012345678',
      });
      expect(ready.phoneMasked).toBe(false);
      expect(ready.emailMasked).toBe(true);
      expect(shipped.buyer).toEqual({
        name: 'Dami Ade',
        email: 'dami.ade@gmail.com',
        phone: '+2348012345678',
      });
      expect(shipped.contactMasked).toBe(false);

      const buyer = await service.listBuyerOrders('buyer_1', {});
      const [own] = (buyer.data as any).items;
      expect(own.buyer.email).toBe('dami.ade@gmail.com');
      expect(own).not.toHaveProperty('contactMasked');
    });
  });
});
