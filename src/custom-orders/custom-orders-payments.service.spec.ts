import { Test, TestingModule } from '@nestjs/testing';
import {
  PaymentMethod,
  PaymentStatus,
  Prisma,
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementReleaseMode,
} from '@prisma/client';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import { LedgerService } from 'src/finance/ledger.service';
import { SettlementCalculatorService } from 'src/finance/settlement-calculator.service';
import { SettlementSnapshotService } from 'src/finance/settlement-snapshot.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { PaymentService } from 'src/payment/payment.service';
import { CustomOrderSideEffectsService } from './custom-order-side-effects.service';
import { CustomOrdersPaymentsService } from './custom-orders-payments.service';
import { CustomOrderThreadBootstrapService } from 'src/messaging/custom-order-thread-bootstrap.service';
import { CustomOrdersService } from './custom-orders.service';
import { CustomOrderQueueService } from './queue/custom-order-queue.service';

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function decimal(value: number) {
  return new Prisma.Decimal(value.toFixed(2));
}

function paymentOrderRow(order: any) {
  if (!order) return [];
  const { buyer, ...fields } = order;
  return [
    {
      ...fields,
      brandOwnerId: 'brand-owner-1',
      buyerUsername: buyer?.username ?? '',
      buyerEmail: buyer?.email ?? '',
      profileId: buyer?.userProfile ? 'profile' : null,
      buyerFirstName: buyer?.userProfile?.firstName ?? null,
      buyerLastName: buyer?.userProfile?.lastName ?? null,
    },
  ];
}

function paymentQueryMock(tx: any) {
  return jest.fn(async (query: TemplateStringsArray | Prisma.Sql) => {
    if (
      Array.isArray(query) &&
      query.join('').includes('"paymentReference", currency')
    ) {
      if (tx.claimRow !== undefined) return tx.claimRow ? [tx.claimRow] : [];
      const order = await tx.customOrder?.findUnique?.();
      return [
        {
          status: 'ACCEPTED',
          paymentStatus: 'PAID',
          paymentReference: null,
          currency: order?.currency ?? 'NGN',
          buyerPriceSummaryJson: order?.buyerPriceSummaryJson ?? null,
          cancelledAt: null,
        },
      ];
    }
    if (
      Array.isArray(query) &&
      query.join('').includes('status = \'PAID\' ORDER BY')
    ) {
      if (tx.winnerReference !== undefined)
        return tx.winnerReference ? [{ reference: tx.winnerReference }] : [];
      const attempt = await tx.paymentAttempt.findUnique();
      return attempt ? [{ reference: attempt.reference }] : [];
    }
    if (
      Array.isArray(query) &&
      query.join('').includes('"paymentStatus", currency, "buyerPriceSummaryJson"')
    ) {
      if (tx.orderLockRow !== undefined) return tx.orderLockRow ? [tx.orderLockRow] : [];
      const order = await tx.customOrder?.findUnique?.();
      return [
        {
          status: 'PENDING_PAYMENT',
          paymentStatus: 'PENDING',
          currency: order?.currency ?? 'NGN',
          buyerPriceSummaryJson: order?.buyerPriceSummaryJson ?? null,
          cancelledAt: null,
        },
      ];
    }
    if (
      Array.isArray(query) &&
      query.join('').includes('FROM "PaymentAttempt"')
    )
      return [await tx.paymentAttempt.findUnique()];
    if ((query as Prisma.Sql).sql?.includes('AS "buyerUsername"'))
      return paymentOrderRow(await tx.customOrder.findUnique());
    if ((query as Prisma.Sql).sql?.includes('FROM "CustomOrder" o')) {
      const order = await tx.customOrder.findUnique();
      return order
        ? [
            {
              ...order,
              brandVerificationStatus: 'APPROVED',
              ownerStatus: 'ACTIVE',
            },
          ]
        : [];
    }
    return [];
  });
}

function buildSettlementCalculation(
  input: {
    customOrderId: string;
    brandId: string;
    grossAmount: number;
    currency: string;
  },
  upfrontPercent: number,
  releaseMode: SettlementReleaseMode = SettlementReleaseMode.SPLIT_RELEASE,
) {
  const commissionAmount = roundMoney(input.grossAmount * 0.1);
  const brandNetAmount = roundMoney(input.grossAmount - commissionAmount);
  const effectiveUpfrontPercent =
    releaseMode === SettlementReleaseMode.SPLIT_RELEASE ? upfrontPercent : 0;
  const upfrontGross = roundMoney(
    (input.grossAmount * effectiveUpfrontPercent) / 100,
  );
  const upfrontCommission = roundMoney(
    (commissionAmount * effectiveUpfrontPercent) / 100,
  );
  const upfrontNet = roundMoney(upfrontGross - upfrontCommission);
  const finalGross = roundMoney(input.grossAmount - upfrontGross);
  const finalCommission = roundMoney(commissionAmount - upfrontCommission);
  const finalNet = roundMoney(finalGross - finalCommission);

  return {
    orderType: SettlementOrderType.CUSTOM_ORDER,
    orderId: null,
    customOrderId: input.customOrderId,
    brandId: input.brandId,
    grossAmount: input.grossAmount,
    currency: input.currency,
    commissionRuleId: 'commission_1',
    commissionScope: 'PLATFORM',
    commissionSource: 'RULE',
    commissionRate: 10,
    commissionAmount,
    brandNetAmount,
    settlementPolicyId:
      releaseMode === SettlementReleaseMode.SPLIT_RELEASE
        ? `policy_custom_${effectiveUpfrontPercent}`
        : 'policy_custom_hold',
    releaseMode,
    upfrontReleaseEnabled:
      releaseMode === SettlementReleaseMode.SPLIT_RELEASE &&
      effectiveUpfrontPercent > 0,
    upfrontReleasePercent: effectiveUpfrontPercent,
    upfrontReleaseGrossAmount: upfrontGross,
    upfrontReleaseCommissionAmount: upfrontCommission,
    upfrontReleaseNetBrandAmount: upfrontNet,
    finalReleaseGrossAmount: finalGross,
    finalReleaseCommissionAmount: finalCommission,
    finalReleaseNetBrandAmount: finalNet,
    settlementDelayHours: 48,
    autoReleaseDays: 7,
    finalReleaseTrigger: SettlementFinalReleaseTrigger.BUYER_CONFIRMATION,
    calculatedAt: new Date('2026-03-12T10:00:00.000Z'),
  };
}

function buildSnapshot(
  calculation: ReturnType<typeof buildSettlementCalculation>,
) {
  return {
    id: `snapshot_${calculation.customOrderId}`,
    ...calculation,
    grossAmount: decimal(calculation.grossAmount),
    commissionRate: decimal(calculation.commissionRate),
    commissionAmount: decimal(calculation.commissionAmount),
    brandNetAmount: decimal(calculation.brandNetAmount),
    upfrontReleasePercent: decimal(calculation.upfrontReleasePercent),
    upfrontReleaseGrossAmount: decimal(calculation.upfrontReleaseGrossAmount),
    upfrontReleaseCommissionAmount: decimal(
      calculation.upfrontReleaseCommissionAmount,
    ),
    upfrontReleaseNetBrandAmount: decimal(
      calculation.upfrontReleaseNetBrandAmount,
    ),
    finalReleaseGrossAmount: decimal(calculation.finalReleaseGrossAmount),
    finalReleaseCommissionAmount: decimal(
      calculation.finalReleaseCommissionAmount,
    ),
    finalReleaseNetBrandAmount: decimal(calculation.finalReleaseNetBrandAmount),
    createdAt: new Date('2026-03-12T10:00:00.000Z'),
  };
}

describe('CustomOrdersPaymentsService', () => {
  let service: CustomOrdersPaymentsService;
  let prisma: any;
  let paymentService: any;
  let settlementCalculatorService: any;
  let settlementSnapshotService: any;
  let ledgerService: any;
  let financialDocumentsService: any;


  describe('buyer order payment history', () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const row = {
      id: 'attempt', reference: 'TH-UC-test', status: 'PAID', provider: 'PAYSTACK',
      paymentMethod: 'PAYSTACK', subjectType: 'UNIFIED_CHECKOUT', amount: decimal(97500),
      currency: 'NGN', createdAt: now, confirmedAt: now, finalizedAt: now,
      requestSnapshot: { customerFeePolicy: 'PAYSTACK_NG_LOCAL_AUTO_PASS_V1' },
      responseSnapshot: { providerCustomerFeeBreakdown: { outcome: 'PROVEN', orderNetMinor: 9750000, grossMinor: 9908630, feeMinor: 158630 } },
    };

    it('finds the owned unified checkout even without a legacy intent and exposes verified checkout-wide figures', async () => {
      prisma.customOrder.findFirst.mockResolvedValue({ id: 'co', checkoutIntentId: null, unifiedCheckoutSessionId: 'session' });
      prisma.paymentAttempt.findMany = jest.fn().mockResolvedValue([row]);
      const result = await service.listBuyerPaymentAttempts('buyer', 'co');
      expect(prisma.customOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'co', buyerId: 'buyer' } }));
      expect(prisma.paymentAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { buyerId: 'buyer', OR: [{ customOrderId: 'co' }, { subjectType: 'UNIFIED_CHECKOUT', checkoutSessionId: 'session' }] },
      }));
      expect(result.data).toEqual([expect.objectContaining({ scope: 'CHECKOUT', amount: 97500, processingFee: 1586.3, totalCharged: 99086.3, status: 'PAID', underReview: false })]);
    });

    it('does not fetch another buyer’s attempts or publish an unproven fee', async () => {
      prisma.customOrder.findFirst.mockResolvedValueOnce(null);
      prisma.paymentAttempt.findMany = jest.fn();
      await expect(service.listBuyerPaymentAttempts('other', 'co')).rejects.toThrow('Custom order not found');
      expect(prisma.paymentAttempt.findMany).not.toHaveBeenCalled();
      prisma.customOrder.findFirst.mockResolvedValue({ id: 'co', checkoutIntentId: 'legacy', unifiedCheckoutSessionId: null });
      prisma.paymentAttempt.findMany.mockResolvedValue([{ ...row, status: 'PROCESSING', responseSnapshot: { recoveryAction: 'PAYMENT_UNDER_REVIEW' }, failureMessage: 'OVERPAID' }]);
      const result = await service.listBuyerPaymentAttempts('buyer', 'co');
      expect(prisma.paymentAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { buyerId: 'buyer', OR: [{ customOrderId: 'co' }, { checkoutIntentId: 'legacy' }, { checkoutIntentLinks: { some: { checkoutIntentId: 'legacy' } } }] },
      }));
      expect(result.data[0]).toMatchObject({ underReview: true, amount: 97500 });
      expect(result.data[0]).not.toHaveProperty('processingFee');
      expect(result.data[0]).not.toHaveProperty('failureMessage');
    });
  });

  beforeEach(async () => {
    prisma = {
      brand: {
        findUnique: jest.fn(),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      customOrder: {
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      paymentAttempt: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      paymentEvent: {
        create: jest.fn(),
      },
      customOrderTimelineEvent: {
        create: jest.fn(),
      },
      customOrderLedgerAllocation: {
        findMany: jest.fn(),
        createMany: jest.fn(),
        updateMany: jest.fn(),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderCheckoutIntent: {
        findUnique: jest.fn(),
      },
      $transaction: jest.fn(),
    };
    prisma.$queryRaw = jest.fn(async () =>
      paymentOrderRow(await prisma.customOrder.findFirst()),
    );

    const preparePaymentRequest = jest.fn();
    const preparePaymentGatewayRequest = jest.fn();
    const resolveCardValidationSessionForInitialize = jest.fn();
    const consumeCardValidationSessionForInitialize = jest.fn();
    const resolvePaymentCallbackUrl = jest.fn();
    const initializeGatewayForAttempt = jest.fn();
    const getAttemptProviderMode = jest.fn();
    const resolveAttemptVerification = jest.fn();
    const isAttemptTerminalStatus = jest.fn();

    preparePaymentRequest.mockImplementation(
      (_paymentMethod: PaymentMethod, paymentData?: Record<string, unknown>) =>
        paymentData ?? {},
    );
    preparePaymentGatewayRequest.mockImplementation(
      (_paymentMethod: PaymentMethod, paymentData?: Record<string, unknown>) =>
        paymentData ?? {},
    );
    resolveCardValidationSessionForInitialize.mockResolvedValue(null);
    consumeCardValidationSessionForInitialize.mockResolvedValue(undefined);
    resolvePaymentCallbackUrl.mockImplementation(
      (callbackUrl?: string) => callbackUrl ?? 'https://callback.test',
    );
    initializeGatewayForAttempt.mockResolvedValue({
      gateway: 'PAYSTACK',
      status: 'REQUIRES_ACTION',
      channel: 'CARD',
      callbackUrl: 'https://callback.test',
      authorizationUrl: 'https://authorize.test',
      nextAction: { type: 'REDIRECT' },
      bankAccount: null,
      responseSnapshot: { mockReturnStatus: 'success' },
    });
    getAttemptProviderMode.mockReturnValue('mock');
    resolveAttemptVerification.mockImplementation(
      (attempt: any, dto: { statusHint?: string }) => {
        const normalize = (value?: string | null) => {
          const normalized = String(value ?? '')
            .trim()
            .toUpperCase();
          if (!normalized) return undefined;
          if (normalized === 'SUCCESS' || normalized === 'PAID') return 'PAID';
          if (normalized === 'PENDING' || normalized === 'PROCESSING')
            return 'PENDING';
          if (normalized === 'FAILED' || normalized === 'FAIL') return 'FAILED';
          if (normalized === 'CANCELLED' || normalized === 'CANCEL')
            return 'CANCELLED';
          if (normalized === 'EXPIRED' || normalized === 'EXPIRE')
            return 'EXPIRED';
          return normalized;
        };

        const storedStatus = normalize(
          attempt?.responseSnapshot?.mockReturnStatus,
        );
        const hintedStatus = normalize(dto?.statusHint);
        if (storedStatus && hintedStatus && storedStatus !== hintedStatus) {
          throw new Error(
            'Payment verification payload does not match the provider-confirmed attempt status',
          );
        }

        const nextStatus =
          storedStatus ??
          hintedStatus ??
          normalize(attempt?.status) ??
          'PENDING';
        const awaitingProviderConfirmation =
          String(attempt?.providerMode || '')
            .trim()
            .toLowerCase() === 'live' && nextStatus === 'PENDING';

        return {
          nextStatus,
          awaitingProviderConfirmation,
          responseSnapshotPatch: awaitingProviderConfirmation
            ? {
                awaitingProviderConfirmation: true,
                recoveryAction: 'WAIT_FOR_PROVIDER_CONFIRMATION',
                recoveryMessage:
                  'Payment is still awaiting provider callback or webhook confirmation. Recheck in a moment or after returning from the gateway.',
              }
            : {},
        };
      },
    );

    paymentService = {
      validatePaymentRequest: jest.fn(),
      resolveCallbackBaseUrl: jest.fn(),
      initializeGateway: jest.fn(),
      getProviderMode: jest.fn(),
      resolveVerificationStatus: jest.fn(),
      isTerminalStatus: isAttemptTerminalStatus,
      preparePaymentRequest,
      preparePaymentGatewayRequest,
      resolveCardValidationSessionForInitialize,
      consumeCardValidationSessionForInitialize,
      resolvePaymentCallbackUrl,
      initializeGatewayForAttempt,
      getAttemptProviderMode,
      resolveAttemptVerification,
      isAttemptTerminalStatus,
      rememberVerifiedCheckoutCard: jest.fn().mockResolvedValue(null),
      recordCaptureWithoutObligation: jest.fn().mockResolvedValue(undefined),
    };

    settlementCalculatorService = {
      calculate: jest.fn().mockImplementation(async (input: any) => {
        return buildSettlementCalculation(
          {
            customOrderId: input.customOrderId,
            brandId: input.brandId,
            grossAmount: Number(input.grossAmount),
            currency: input.currency,
          },
          60,
        );
      }),
    };

    settlementSnapshotService = {
      createFromCalculation: jest
        .fn()
        .mockImplementation(async (calculation: any) =>
          buildSnapshot(calculation),
        ),
    };

    ledgerService = {
      postCustomOrderPaymentReceived: jest.fn().mockResolvedValue(undefined),
      postCustomOrderImmediateRelease: jest.fn().mockResolvedValue(undefined),
    };

    financialDocumentsService = {
      issueBuyerReceipt: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomOrdersPaymentsService,
        CustomOrderFinanceSyncService,
        {
          provide: CustomOrderQueueService,
          useValue: {
            admitPaid: jest.fn().mockResolvedValue(undefined),
            lockBrand: jest.fn().mockResolvedValue(new Date('2026-12-07T09:00:00.000Z')),
          },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: PaymentService, useValue: paymentService },
        {
          provide: CustomOrdersService,
          useValue: { buildPaidOrderCreateInput: jest.fn() },
        },
        { provide: LedgerService, useValue: ledgerService },
        {
          provide: FinancialDocumentsService,
          useValue: financialDocumentsService,
        },
        {
          provide: SettlementCalculatorService,
          useValue: settlementCalculatorService,
        },
        {
          provide: SettlementSnapshotService,
          useValue: settlementSnapshotService,
        },
        {
          provide: CustomOrderSideEffectsService,
          useValue: {
            enqueueNotification: jest.fn(),
            recordAnalyticsEvent: jest.fn(),
          },
        },
        {
          provide: CustomOrderThreadBootstrapService,
          useValue: {
            ensureOrderPlacedThread: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<CustomOrdersPaymentsService>(
      CustomOrdersPaymentsService,
    );
  });

  it.each<[Record<string, unknown>, string]>([
    [{ status: 'CANCELLED', paymentStatus: 'PENDING', cancelledAt: new Date() }, 'cancelled'],
    [{ status: 'ACCEPTED', paymentStatus: 'PAID', cancelledAt: null }, 'paid by another attempt'],
    [{ status: 'PENDING_PAYMENT', paymentStatus: 'PENDING', cancelledAt: null, buyerPriceSummaryJson: { grandTotal: 1500 } }, 'requoted'],
  ])('routes a capture to liability when the order was %s during verification (%s)', async (lockRow) => {
    const lockedAttempt = {
      id: 'attempt_race',
      buyerId: 'buyer_1',
      customOrderId: 'co_race',
      reference: 'TH-CO-race',
      status: 'PENDING',
      confirmedAt: null,
      finalizedAt: null,
      providerReference: null,
      providerChannel: null,
      channel: 'CARD',
      responseSnapshot: { mockReturnStatus: 'success' },
    };
    const tx: any = {
      orderLockRow: {
        currency: 'NGN',
        buyerPriceSummaryJson: { grandTotal: 1000 },
        ...lockRow,
      },
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue(lockedAttempt),
        update: jest.fn(async ({ data }) => ({ ...lockedAttempt, ...data })),
      },
      customOrder: { findUnique: jest.fn(), update: jest.fn() },
      paymentEvent: { create: jest.fn().mockResolvedValue(undefined) },
      customOrderTimelineEvent: { create: jest.fn() },
      customOrderLedgerAllocation: { createMany: jest.fn(), updateMany: jest.fn(), findMany: jest.fn() },
    };
    tx.$queryRaw = paymentQueryMock(tx);
    prisma.$transaction.mockImplementation(async (callback: any) => callback(tx));
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_race',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      currency: 'NGN',
      status: 'PENDING_PAYMENT',
      productionLeadDaysSnapshot: 5,
      deliveryMaxDaysSnapshot: 4,
      buyerPriceSummaryJson: { grandTotal: 1000 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      ...lockedAttempt,
      provider: 'mockpay',
      providerMode: 'mock',
      amount: 1000,
      currency: 'NGN',
    });
    paymentService.isTerminalStatus.mockReturnValue(false);

    await service.verifyPayment('buyer_1', 'co_race', {
      reference: 'TH-CO-race',
      gateway: 'mockpay',
      statusHint: 'success',
    });

    expect(tx.paymentAttempt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'CANCELLED',
          failureCode: 'CUSTOM_ORDER_STATE_CHANGED',
        }),
      }),
    );
    expect(tx.customOrder.update).not.toHaveBeenCalled();
    expect(tx.customOrderLedgerAllocation.createMany).not.toHaveBeenCalled();
    expect(financialDocumentsService.issueBuyerReceipt).not.toHaveBeenCalled();
    expect(paymentService.recordCaptureWithoutObligation).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'TH-CO-race', status: 'CANCELLED' }),
      expect.objectContaining({ nextStatus: 'PAID' }),
      'custom-order-verify',
    );
    expect(paymentService.rememberVerifiedCheckoutCard).not.toHaveBeenCalled();
  });

  it('keeps a cancelled order cancelled when verification is still pending', async () => {
    const lockedAttempt = {
      id: 'attempt_pending_race',
      buyerId: 'buyer_1',
      customOrderId: 'co_pending_race',
      reference: 'TH-CO-pending-race',
      status: 'PENDING',
      confirmedAt: null,
      finalizedAt: null,
      channel: 'CARD',
      responseSnapshot: { mockReturnStatus: 'pending' },
    };
    const tx: any = {
      orderLockRow: {
        status: 'CANCELLED',
        paymentStatus: 'PENDING',
        currency: 'NGN',
        buyerPriceSummaryJson: { grandTotal: 1000 },
        cancelledAt: new Date(),
      },
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue(lockedAttempt),
        update: jest.fn(async ({ data }) => ({ ...lockedAttempt, ...data })),
      },
      customOrder: { findUnique: jest.fn(), update: jest.fn() },
      paymentEvent: { create: jest.fn().mockResolvedValue(undefined) },
    };
    tx.$queryRaw = paymentQueryMock(tx);
    prisma.$transaction.mockImplementation(async (callback: any) => callback(tx));
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_pending_race',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      currency: 'NGN',
      status: 'PENDING_PAYMENT',
      buyerPriceSummaryJson: { grandTotal: 1000 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      ...lockedAttempt,
      provider: 'mockpay',
      providerMode: 'mock',
      amount: 1000,
      currency: 'NGN',
    });
    paymentService.isTerminalStatus.mockReturnValue(false);

    await service.verifyPayment('buyer_1', 'co_pending_race', {
      reference: 'TH-CO-pending-race',
      gateway: 'mockpay',
      statusHint: 'pending',
    });

    expect(tx.customOrder.update).not.toHaveBeenCalled();
    expect(paymentService.recordCaptureWithoutObligation).not.toHaveBeenCalled();
  });

  describe('webhook settlement claim', () => {
    const paidAttempt = {
      id: 'attempt_claim',
      buyerId: 'buyer_1',
      customOrderId: 'co_claim',
      checkoutIntentId: null,
      reference: 'TH-CO-claim',
      subjectType: 'CUSTOM_ORDER',
      status: 'PAID',
      amount: 1000,
      currency: 'NGN',
      finalizedAt: null,
      providerTransactionId: 'ptx-claim',
      responseSnapshot: {
        providerVerificationAmount: 1000,
        providerVerificationCurrency: 'NGN',
      },
    };

    function claimTx(overrides: Record<string, unknown>) {
      const tx: any = {
        $queryRaw: jest.fn(),
        paymentAttempt: {
          findUnique: jest.fn().mockResolvedValue(paidAttempt),
          update: jest.fn(async ({ data }: any) => ({ ...paidAttempt, ...data })),
        },
        customOrder: {
          findUnique: jest.fn().mockResolvedValue({ brandId: 'brand_1' }),
          update: jest.fn(),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        paymentEvent: { create: jest.fn().mockResolvedValue(undefined) },
        ...overrides,
      };
      tx.$queryRaw = paymentQueryMock(tx);
      prisma.$transaction.mockImplementation(
        async (callback: (innerTx: unknown) => Promise<unknown>) => callback(tx),
      );
      prisma.paymentAttempt.findUnique.mockResolvedValue(paidAttempt);
      return tx;
    }

    const pendingRow = {
      status: 'PENDING_PAYMENT',
      paymentStatus: 'PENDING',
      paymentReference: null,
      currency: 'NGN',
      buyerPriceSummaryJson: { grandTotal: 1000 },
      cancelledAt: null,
    };

    it.each<[string, Record<string, unknown>]>([
      [
        'cancelled before settlement',
        { claimRow: { ...pendingRow, status: 'CANCELLED_BY_BUYER_PRE_ACCEPTANCE', cancelledAt: new Date() } },
      ],
      [
        'requoted before settlement',
        { claimRow: { ...pendingRow, buyerPriceSummaryJson: { grandTotal: 1500 } } },
      ],
      [
        'paid by an earlier attempt',
        { claimRow: { ...pendingRow, paymentStatus: 'PAID', status: 'ACCEPTED' }, winnerReference: 'TH-CO-first' },
      ],
      [
        'bound to another capture',
        { claimRow: { ...pendingRow, paymentStatus: 'PAID', status: 'ACCEPTED', paymentReference: 'TH-CO-first' } },
      ],
    ])('records a capture without obligation when the order was %s', async (_label, overrides) => {
      const tx = claimTx(overrides);

      const result = await service.reconcilePaidAttemptByReference('TH-CO-claim');

      expect(result.reconciled).toBe(false);
      expect(tx.paymentAttempt.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'attempt_claim' },
          data: expect.objectContaining({
            status: 'CANCELLED',
            failureCode: 'CUSTOM_ORDER_STATE_CHANGED',
          }),
        }),
      );
      expect(tx.paymentEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: 'CUSTOM_ORDER_STATE_CHANGED_BEFORE_SETTLEMENT',
          source: 'settlement',
        }),
      });
      expect(tx.customOrder.update).not.toHaveBeenCalled();
      expect(tx.customOrder.updateMany).not.toHaveBeenCalled();
      expect(paymentService.recordCaptureWithoutObligation).toHaveBeenCalledWith(
        expect.objectContaining({ reference: 'TH-CO-claim', status: 'CANCELLED' }),
        expect.objectContaining({ providerTransactionId: 'ptx-claim' }),
        'custom-order-settlement',
      );
    });

    it('locks the payment attempt, then the brand, then the custom order during settlement', async () => {
      const tx = claimTx({
        claimRow: { ...pendingRow, status: 'CANCELLED_BY_BUYER_PRE_ACCEPTANCE', cancelledAt: new Date() },
      });
      const sequence: string[] = [];
      const lockQuery = tx.$queryRaw;
      tx.$queryRaw = jest.fn(async (query: any, ...values: unknown[]) => {
        const text = Array.isArray(query) ? query.join('?') : String(query?.sql ?? query);
        if (text.includes('FROM "PaymentAttempt" WHERE reference')) sequence.push('PaymentAttempt');
        if (text.includes('FROM "CustomOrder" WHERE id')) sequence.push('CustomOrder');
        return lockQuery(query, ...values);
      });
      const queue = (service as any).queue;
      queue.lockBrand.mockImplementation(async () => {
        sequence.push('Brand');
        return new Date();
      });

      await service.reconcilePaidAttemptByReference('TH-CO-claim');

      expect(sequence.slice(0, 3)).toEqual(['PaymentAttempt', 'Brand', 'CustomOrder']);
    });

    it('leaves a paid order that was later cancelled untouched on replay', async () => {
      const tx = claimTx({
        claimRow: {
          ...pendingRow,
          status: 'REFUND_IN_PROGRESS',
          paymentStatus: 'PAID',
          paymentReference: 'TH-CO-claim',
          cancelledAt: new Date(),
        },
      });

      const result = await service.reconcilePaidAttemptByReference('TH-CO-claim');

      expect(result.reconciled).toBe(false);
      expect(tx.paymentAttempt.update).not.toHaveBeenCalled();
      expect(tx.customOrder.update).not.toHaveBeenCalled();
      expect(paymentService.recordCaptureWithoutObligation).not.toHaveBeenCalled();
    });

    it.each<[string, Record<string, unknown>, string | undefined]>([
      ['an order still awaiting this exact amount', pendingRow, undefined],
      ['a replay of the winning capture', { ...pendingRow, status: 'ACCEPTED', paymentStatus: 'PAID' }, 'TH-CO-claim'],
    ])('settles %s', async (_label, claimRow, winnerReference) => {
      const tx = claimTx({ claimRow, winnerReference });

      await expect(
        (service as any).claimCustomOrderCapture(tx, paidAttempt, 'co_claim'),
      ).resolves.toBe('SETTLE');
    });
  });

  it('verifies a successful payment and creates ledger allocations once', async () => {
    const { sideEffects } = service as any;
    const updatedAttempt = {
      id: 'attempt_2',
      buyerId: 'buyer_1',
      customOrderId: 'co_2',
      reference: 'TH-CO-paid',
      amount: 1000,
      currency: 'NGN',
      status: 'PAID',
      confirmedAt: new Date('2026-03-12T10:00:00.000Z'),
      channel: 'CARD',
      failureMessage: null,
    };
    const tx = {
      $queryRaw: jest.fn(),
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'attempt_2',
          buyerId: 'buyer_1',
          customOrderId: 'co_2',
          reference: 'TH-CO-paid',
          status: 'PENDING',
          confirmedAt: null,
          finalizedAt: null,
          providerReference: null,
          providerTransactionId: null,
          providerAccessCode: null,
          providerChannel: null,
          channel: 'CARD',
          responseSnapshot: { mockReturnStatus: 'success' },
          settlementCurrency: 'NGN',
          settlementAmount: 1000,
        }),
        update: jest.fn().mockResolvedValue(updatedAttempt),
      },
      customOrder: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'ACCEPTED',
          lane: 'ACTIVE',
          queuePolicyVersion: 1,
          activatedAt: new Date(),
          cancelledAt: null,
          buyerPriceSummaryJson: { grandTotal: 1000 },
          jumpFeeAmount: decimal(0),
        }),
        update: jest.fn().mockResolvedValue(undefined),
      },
      paymentEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderTimelineEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderLedgerAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderCheckoutIntent: {
        findUnique: jest.fn(),
      },
    };
    tx.$queryRaw = paymentQueryMock(tx);
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_2',
      buyerId: 'buyer_1',
      brandId: 'brand_1',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      buyer: { username: 'shopper', email: 'buyer-login@example.invalid' },
      productionLeadDaysSnapshot: 5,
      deliveryMaxDaysSnapshot: 4,
      buyerPriceSummaryJson: { grandTotal: 1000 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_2',
      buyerId: 'buyer_1',
      customOrderId: 'co_2',
      reference: 'TH-CO-paid',
      provider: 'mockpay',
      providerMode: 'mock',
      amount: 1000,
      currency: 'NGN',
      status: 'PENDING',
      responseSnapshot: { mockReturnStatus: 'success' },
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
    });
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand-owner-1' });
    paymentService.isTerminalStatus.mockReturnValue(false);

    const result = await service.verifyPayment('buyer_1', 'co_2', {
      reference: 'TH-CO-paid',
      gateway: 'mockpay',
      statusHint: 'success',
    });

    expect(tx.customOrder.update).toHaveBeenCalledWith({
      where: { id: 'co_2' },
      data: expect.objectContaining({
        paymentStatus: PaymentStatus.PAID,
        status: 'ACCEPTED',
        currentProgressStage: 'ORDER_RECEIVED',
      }),
    });
    expect(tx.customOrderLedgerAllocation.createMany).toHaveBeenCalledTimes(1);
    expect(tx.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith({
      where: {
        customOrderId: 'co_2',
        allocationType: 'BRAND_ACCEPTANCE_PORTION',
        status: 'HELD',
      },
      data: {
        status: 'PAYOUT_ELIGIBLE',
        eligibleAt: expect.any(Date),
      },
    });
    const createManyArg =
      tx.customOrderLedgerAllocation.createMany.mock.calls[0][0];
    expect(createManyArg.data).toHaveLength(2);
    expect(createManyArg.data[0]).toMatchObject({
      customOrderId: 'co_2',
      allocationType: 'BRAND_ACCEPTANCE_PORTION',
      currency: 'NGN',
      status: 'HELD',
    });
    expect(createManyArg.data[1]).toMatchObject({
      customOrderId: 'co_2',
      allocationType: 'FINAL_COMPLETION_PORTION',
      currency: 'NGN',
      status: 'HELD',
    });
    expect(String(createManyArg.data[0].amount)).toBe('600');
    expect(String(createManyArg.data[0].commissionRate)).toBe('10');
    expect(String(createManyArg.data[0].commissionAmount)).toBe('60');
    expect(String(createManyArg.data[0].netBrandAmount)).toBe('540');
    expect(String(createManyArg.data[1].amount)).toBe('400');
    expect(String(createManyArg.data[1].commissionRate)).toBe('10');
    expect(String(createManyArg.data[1].commissionAmount)).toBe('40');
    expect(String(createManyArg.data[1].netBrandAmount)).toBe('360');
    expect(settlementCalculatorService.calculate).toHaveBeenCalledWith(
      expect.objectContaining({
        brandId: 'brand_1',
        currency: 'NGN',
        orderType: SettlementOrderType.CUSTOM_ORDER,
        customOrderId: 'co_2',
        grossAmount: 1000,
      }),
    );
    expect(
      settlementSnapshotService.createFromCalculation,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        customOrderId: 'co_2',
        upfrontReleaseGrossAmount: 600,
        finalReleaseGrossAmount: 400,
      }),
      tx,
    );
    expect(ledgerService.postCustomOrderPaymentReceived).toHaveBeenCalledWith(
      tx,
      {
        customOrderId: 'co_2',
        totalAmount: 1000,
        currency: 'NGN',
      },
    );
    expect(ledgerService.postCustomOrderImmediateRelease).toHaveBeenCalledWith(
      tx,
      {
        customOrderId: 'co_2',
        brandId: 'brand_1',
        currency: 'NGN',
        amount: 600,
        commissionAmount: 60,
        netBrandAmount: 540,
      },
    );
    expect(financialDocumentsService.issueBuyerReceipt).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        paymentAttemptId: 'attempt_2',
        customOrderId: 'co_2',
        currency: 'NGN',
        grossAmount: 1000,
      }),
    );
    expect(paymentService.rememberVerifiedCheckoutCard).toHaveBeenCalledTimes(
      1,
    );
    expect(paymentService.rememberVerifiedCheckoutCard).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'attempt_2' }),
      undefined,
    );
    expect(result).toEqual({
      success: true,
      status: 'PAID',
      paymentAttemptId: 'attempt_2',
      reference: 'TH-CO-paid',
      amount: 1000,
      currency: 'NGN',
      paidAt: '2026-03-12T10:00:00.000Z',
      channel: 'CARD',
      failureMessage: undefined,
      customOrderId: 'co_2',
    });
    const notificationTo = (recipientId: string) =>
      sideEffects.enqueueNotification.mock.calls
        .map(([event]: any[]) => event)
        .find((event: any) => event.recipientIds[0] === recipientId);
    expect(notificationTo('buyer_1').payload.buyerEmail).toBe(
      'buyer-login@example.invalid',
    );
    expect(notificationTo('brand-owner-1').payload).not.toHaveProperty(
      'buyerEmail',
    );
  });

  it('returns terminal payment attempts without mutating state', async () => {
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_3',
      buyerId: 'buyer_1',
      brandId: 'brand_2',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      buyerPriceSummaryJson: { grandTotal: 825 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_3',
      buyerId: 'buyer_1',
      customOrderId: 'co_3',
      reference: 'TH-CO-failed',
      provider: 'mockpay',
      providerMode: 'mock',
      amount: 825,
      currency: 'NGN',
      status: 'FAILED',
      responseSnapshot: { mockReturnStatus: 'failed' },
      confirmedAt: null,
      channel: 'BANK_TRANSFER',
      failureMessage: 'Mock payment marked as failed.',
    });
    paymentService.isTerminalStatus.mockReturnValue(true);

    const result = await service.verifyPayment('buyer_1', 'co_3', {
      reference: 'TH-CO-failed',
      gateway: 'mockpay',
      statusHint: 'failed',
    });

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(paymentService.rememberVerifiedCheckoutCard).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      status: 'FAILED',
      paymentAttemptId: 'attempt_3',
      reference: 'TH-CO-failed',
      amount: 825,
      currency: 'NGN',
      paidAt: undefined,
      channel: 'BANK_TRANSFER',
      failureMessage: 'Mock payment marked as failed.',
      customOrderId: 'co_3',
    });
  });

  it('rejects verification when the gateway does not match the initialized payment attempt', async () => {
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_9',
      buyerId: 'buyer_1',
      brandId: 'brand_2',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      buyerPriceSummaryJson: { grandTotal: 825 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_9',
      buyerId: 'buyer_1',
      customOrderId: 'co_9',
      reference: 'TH-CO-mismatch',
      amount: 825,
      currency: 'NGN',
      status: 'PENDING',
      provider: 'paystack',
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
    });

    await expect(
      service.verifyPayment('buyer_1', 'co_9', {
        reference: 'TH-CO-mismatch',
        gateway: 'flutterwave',
        statusHint: 'success',
      }),
    ).rejects.toThrow(
      'Payment verification gateway does not match the initialized payment attempt',
    );
  });

  it('rejects verification when the provided status hint conflicts with the stored provider result', async () => {
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_conflict',
      buyerId: 'buyer_1',
      brandId: 'brand_2',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      buyerPriceSummaryJson: { grandTotal: 825 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_conflict',
      buyerId: 'buyer_1',
      customOrderId: 'co_conflict',
      reference: 'TH-CO-conflict',
      amount: 825,
      currency: 'NGN',
      status: 'PENDING',
      provider: 'paystack',
      providerMode: 'mock',
      responseSnapshot: { mockReturnStatus: 'success' },
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
    });
    paymentService.isTerminalStatus.mockReturnValue(false);

    await expect(
      service.verifyPayment('buyer_1', 'co_conflict', {
        reference: 'TH-CO-conflict',
        gateway: 'paystack',
        statusHint: 'failed',
      }),
    ).rejects.toThrow(
      'Payment verification payload does not match the provider-confirmed attempt status',
    );
  });

  it('returns a recoverable pending state for live payments awaiting provider confirmation', async () => {
    const updatedAttempt = {
      id: 'attempt_live_pending',
      buyerId: 'buyer_1',
      customOrderId: 'co_live_pending',
      reference: 'TH-CO-live-pending',
      amount: 825,
      currency: 'NGN',
      status: 'PENDING',
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
      responseSnapshot: {
        awaitingProviderConfirmation: true,
        recoveryAction: 'WAIT_FOR_PROVIDER_CONFIRMATION',
        recoveryMessage:
          'Payment is still awaiting provider callback or webhook confirmation. Recheck in a moment or after returning from the gateway.',
      },
    };
    const tx = {
      $queryRaw: jest.fn(),
      orderLockRow: {
        status: 'PENDING_PAYMENT',
        paymentStatus: 'PENDING',
        currency: 'NGN',
        buyerPriceSummaryJson: { grandTotal: 825 },
        cancelledAt: null,
      },
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'attempt_live_pending',
          buyerId: 'buyer_1',
          customOrderId: 'co_live_pending',
          reference: 'TH-CO-live-pending',
          status: 'PENDING',
          confirmedAt: null,
          finalizedAt: null,
          providerReference: null,
          providerTransactionId: null,
          providerAccessCode: null,
          providerChannel: null,
          channel: 'CARD',
          responseSnapshot: null,
          settlementCurrency: 'NGN',
          settlementAmount: 825,
        }),
        update: jest.fn().mockResolvedValue(updatedAttempt),
      },
      customOrder: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue(undefined),
      },
      paymentEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderTimelineEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderLedgerAllocation: {
        findMany: jest.fn(),
        createMany: jest.fn(),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderCheckoutIntent: {
        findUnique: jest.fn(),
      },
    };
    tx.$queryRaw = paymentQueryMock(tx);
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_live_pending',
      buyerId: 'buyer_1',
      brandId: 'brand_2',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      productionLeadDaysSnapshot: 5,
      deliveryMaxDaysSnapshot: 4,
      buyerPriceSummaryJson: { grandTotal: 825 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_live_pending',
      buyerId: 'buyer_1',
      customOrderId: 'co_live_pending',
      reference: 'TH-CO-live-pending',
      amount: 825,
      currency: 'NGN',
      status: 'PENDING',
      provider: 'paystack',
      providerMode: 'live',
      responseSnapshot: null,
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
    });
    paymentService.isTerminalStatus.mockReturnValue(false);

    const result = await service.verifyPayment('buyer_1', 'co_live_pending', {
      reference: 'TH-CO-live-pending',
      gateway: 'paystack',
    });

    expect(tx.customOrder.update).toHaveBeenCalledWith({
      where: { id: 'co_live_pending' },
      data: {
        paymentStatus: PaymentStatus.PENDING,
        status: 'PENDING_PAYMENT',
      },
    });
    expect(tx.paymentEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'VERIFICATION_PENDING_PROVIDER_CONFIRMATION',
        source: 'verify',
      }),
    });
    expect(tx.customOrderLedgerAllocation.createMany).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: false,
      status: 'PENDING',
      paymentAttemptId: 'attempt_live_pending',
      reference: 'TH-CO-live-pending',
      amount: 825,
      currency: 'NGN',
      paidAt: undefined,
      channel: 'CARD',
      failureMessage: undefined,
      customOrderId: 'co_live_pending',
      awaitingProviderConfirmation: true,
      recoveryAction: 'WAIT_FOR_PROVIDER_CONFIRMATION',
      recoveryMessage:
        'Payment is still awaiting provider callback or webhook confirmation. Recheck in a moment or after returning from the gateway.',
    });
  });

  it('does not create duplicate ledger allocations when they already exist', async () => {
    const updatedAttempt = {
      id: 'attempt_4',
      buyerId: 'buyer_1',
      customOrderId: 'co_4',
      reference: 'TH-CO-paid-existing-alloc',
      amount: 2000,
      currency: 'NGN',
      status: 'PAID',
      confirmedAt: new Date('2026-03-12T12:00:00.000Z'),
      channel: 'CARD',
      failureMessage: null,
    };
    const tx = {
      $queryRaw: jest.fn(),
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'attempt_4',
          buyerId: 'buyer_1',
          customOrderId: 'co_4',
          reference: 'TH-CO-paid-existing-alloc',
          status: 'PENDING',
          confirmedAt: null,
          finalizedAt: null,
          providerReference: null,
          providerTransactionId: null,
          providerAccessCode: null,
          providerChannel: null,
          channel: 'CARD',
          responseSnapshot: { mockReturnStatus: 'success' },
          settlementCurrency: 'NGN',
          settlementAmount: 2000,
        }),
        update: jest.fn().mockResolvedValue(updatedAttempt),
      },
      customOrder: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue(undefined),
      },
      paymentEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderTimelineEvent: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderLedgerAllocation: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { allocationType: 'BRAND_ACCEPTANCE_PORTION' },
            { allocationType: 'FINAL_COMPLETION_PORTION' },
          ]),
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderCheckoutSession: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        create: jest.fn().mockResolvedValue(undefined),
      },
      customOrderCheckoutIntent: {
        findUnique: jest.fn(),
      },
    };
    tx.customOrder.findUnique.mockResolvedValue({
      status: 'ACCEPTED',
      lane: 'ACTIVE',
      queuePolicyVersion: 1,
      activatedAt: new Date(),
      cancelledAt: null,
      buyerPriceSummaryJson: { grandTotal: 2000 },
      jumpFeeAmount: decimal(0),
    });
    tx.$queryRaw = paymentQueryMock(tx);
    prisma.$transaction.mockImplementation(
      async (callback: (innerTx: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );
    prisma.customOrder.findFirst.mockResolvedValue({
      id: 'co_4',
      buyerId: 'buyer_1',
      brandId: 'brand_4',
      currency: 'NGN',
      sourceBrandNameSnapshot: 'ARU Atelier',
      productionLeadDaysSnapshot: 5,
      deliveryMaxDaysSnapshot: 4,
      buyerPriceSummaryJson: { grandTotal: 2000 },
    });
    prisma.paymentAttempt.findUnique.mockResolvedValue({
      id: 'attempt_4',
      buyerId: 'buyer_1',
      customOrderId: 'co_4',
      reference: 'TH-CO-paid-existing-alloc',
      provider: 'mockpay',
      providerMode: 'mock',
      amount: 2000,
      currency: 'NGN',
      status: 'PENDING',
      responseSnapshot: { mockReturnStatus: 'success' },
      confirmedAt: null,
      channel: 'CARD',
      failureMessage: null,
    });
    prisma.brand.findUnique.mockResolvedValue({ ownerId: 'brand-owner-4' });
    paymentService.isTerminalStatus.mockReturnValue(false);

    const result = await service.verifyPayment('buyer_1', 'co_4', {
      reference: 'TH-CO-paid-existing-alloc',
      gateway: 'mockpay',
      statusHint: 'success',
    });

    expect(tx.customOrderLedgerAllocation.findMany).toHaveBeenCalledWith({
      where: { customOrderId: 'co_4' },
      select: expect.objectContaining({ allocationType: true, status: true }),
    });
    expect(tx.customOrderLedgerAllocation.createMany).not.toHaveBeenCalled();
    expect(ledgerService.postCustomOrderPaymentReceived).toHaveBeenCalledWith(
      tx,
      {
        customOrderId: 'co_4',
        totalAmount: 2000,
        currency: 'NGN',
      },
    );
    expect(ledgerService.postCustomOrderImmediateRelease).toHaveBeenCalledWith(
      tx,
      {
        customOrderId: 'co_4',
        brandId: 'brand_4',
        currency: 'NGN',
        amount: 1200,
        commissionAmount: 120,
        netBrandAmount: 1080,
      },
    );
    expect(financialDocumentsService.issueBuyerReceipt).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        paymentAttemptId: 'attempt_4',
        customOrderId: 'co_4',
        currency: 'NGN',
        grossAmount: 2000,
      }),
    );
    expect(result.success).toBe(true);
    expect(result.customOrderId).toBe('co_4');
  });

  it('creates only the missing custom-order allocation when a retry finds partial rows', async () => {
    const calculation = buildSettlementCalculation(
      {
        customOrderId: 'co_partial',
        brandId: 'brand_partial',
        grossAmount: 1000,
        currency: 'NGN',
      },
      60,
    );
    settlementCalculatorService.calculate.mockResolvedValueOnce(calculation);
    settlementSnapshotService.createFromCalculation.mockResolvedValueOnce(
      buildSnapshot(calculation),
    );

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrder: { findUnique: jest.fn().mockResolvedValue(null) },
      customOrderLedgerAllocation: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ allocationType: 'BRAND_ACCEPTANCE_PORTION' }]),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await (service as any).applyPaidCustomOrderSettlement(tx, {
      customOrderId: 'co_partial',
      brandId: 'brand_partial',
      grossAmount: 1000,
      currency: 'NGN',
      effectiveAt: new Date('2026-03-12T09:00:00.000Z'),
      releaseEligibleAt: new Date('2026-03-12T10:00:00.000Z'),
    });

    expect(tx.customOrderLedgerAllocation.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          allocationType: 'FINAL_COMPLETION_PORTION',
          amount: expect.any(Prisma.Decimal),
        }),
      ],
    });
    expect(
      tx.customOrderLedgerAllocation.createMany.mock.calls[0][0].data,
    ).toHaveLength(1);
  });

  it('uses existing snapshot values instead of recalculated policy values', async () => {
    const recalculated = buildSettlementCalculation(
      {
        customOrderId: 'co_snapshot_locked',
        brandId: 'brand_1',
        grossAmount: 1000,
        currency: 'NGN',
      },
      50,
    );
    const originalSnapshot = buildSnapshot(
      buildSettlementCalculation(
        {
          customOrderId: 'co_snapshot_locked',
          brandId: 'brand_1',
          grossAmount: 1000,
          currency: 'NGN',
        },
        60,
      ),
    );
    settlementCalculatorService.calculate.mockResolvedValueOnce(recalculated);
    settlementSnapshotService.createFromCalculation.mockResolvedValueOnce(
      originalSnapshot,
    );

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrder: { findUnique: jest.fn().mockResolvedValue(null) },
      customOrderLedgerAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };

    await (service as any).applyPaidCustomOrderSettlement(tx, {
      customOrderId: 'co_snapshot_locked',
      brandId: 'brand_1',
      grossAmount: 1000,
      currency: 'NGN',
      effectiveAt: new Date('2026-03-12T09:00:00.000Z'),
      releaseEligibleAt: new Date('2026-03-12T10:00:00.000Z'),
    });

    const allocations =
      tx.customOrderLedgerAllocation.createMany.mock.calls[0][0].data;
    expect(String(allocations[0].amount)).toBe('600');
    expect(String(allocations[1].amount)).toBe('400');
    expect(ledgerService.postCustomOrderImmediateRelease).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        amount: 600,
        commissionAmount: 60,
        netBrandAmount: 540,
      }),
    );
  });

  it('does not release an upfront tranche for hold-until-delivery custom-order policy', async () => {
    const calculation = buildSettlementCalculation(
      {
        customOrderId: 'co_hold',
        brandId: 'brand_hold',
        grossAmount: 1000,
        currency: 'NGN',
      },
      0,
      SettlementReleaseMode.HOLD_UNTIL_DELIVERY,
    );
    settlementCalculatorService.calculate.mockResolvedValueOnce(calculation);
    settlementSnapshotService.createFromCalculation.mockResolvedValueOnce(
      buildSnapshot(calculation),
    );

    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrder: { findUnique: jest.fn().mockResolvedValue(null) },
      customOrderLedgerAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };

    await (service as any).applyPaidCustomOrderSettlement(tx, {
      customOrderId: 'co_hold',
      brandId: 'brand_hold',
      grossAmount: 1000,
      currency: 'NGN',
      effectiveAt: new Date('2026-03-12T09:00:00.000Z'),
      releaseEligibleAt: new Date('2026-03-12T10:00:00.000Z'),
    });

    const allocations =
      tx.customOrderLedgerAllocation.createMany.mock.calls[0][0].data;
    expect(String(allocations[0].amount)).toBe('0');
    expect(String(allocations[1].amount)).toBe('1000');
    expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();
    expect(
      ledgerService.postCustomOrderImmediateRelease,
    ).not.toHaveBeenCalled();
  });
});
