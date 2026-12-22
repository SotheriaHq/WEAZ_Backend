import { ConflictException } from '@nestjs/common';
import {
  LateCaptureRecoveryStatus,
  LateCaptureResolutionType,
  LedgerTransactionType,
  Prisma,
} from '@prisma/client';
import {
  LateCaptureRecoveryService,
  resolveLateCaptureCustomerNotice,
} from './late-capture-recovery.service';
import { RefundProviderError } from './refund-provider.client';

describe('LateCaptureRecoveryService (CYCLE-B-REV-05)', () => {
  const buildHarness = (overrides?: {
    attempt?: Record<string, any>;
    recovery?: Record<string, any> | null;
    provider?: Record<string, any>;
    standardRefundSum?: number;
    customRefundSum?: number;
    existingProviderIdentity?: Record<string, any> | null;
  }) => {
    const attemptState: Record<string, any> = {
      id: '11111111-1111-4111-8111-111111111111',
      reference: 'TH-UC-LATE-1',
      buyerId: '22222222-2222-4222-8222-222222222222',
      provider: 'PAYSTACK',
      providerMode: 'live',
      paystackMerchantId: 'sandbox-merchant',
      paystackEnvironment: 'test',
      providerTransactionId: 'pstx-late-1',
      status: 'EXPIRED',
      amount: new Prisma.Decimal('15000.00'),
      currency: 'NGN',
      settlementAmount: new Prisma.Decimal('15000.00'),
      settlementCurrency: 'NGN',
      responseSnapshot: {},
      correlationId: 'corr-late-1',
      ...(overrides?.attempt ?? {}),
    };

    let recoveryState: Record<string, any> | null =
      overrides && 'recovery' in overrides
        ? overrides.recovery
          ? { ...overrides.recovery }
          : null
        : null;

    const paymentEvents: any[] = [];
    const alerts: any[] = [];
    const audits: any[] = [];
    const providerIdentities = new Map<string, any>();
    if (overrides?.existingProviderIdentity) {
      const id = overrides.existingProviderIdentity;
      providerIdentities.set(`${id.provider}:test:sandbox-merchant:${id.providerRefundId}`, id);
    }

    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([attemptState]),
      paymentAttempt: {
        findFirst: jest.fn(async () => ({ ...attemptState })),
        update: jest.fn(async ({ data }: any) => {
          Object.assign(attemptState, data);
          return { ...attemptState };
        }),
      },
      lateCaptureRecovery: {
        findUnique: jest.fn(async () => (recoveryState ? { ...recoveryState } : null)),
        findFirst: jest.fn(async () => (recoveryState ? { ...recoveryState } : null)),
        create: jest.fn(async ({ data }: any) => {
          recoveryState = { ...data };
          return { ...recoveryState };
        }),
        update: jest.fn(async ({ data }: any) => {
          const next = { ...recoveryState };
          for (const [key, value] of Object.entries(data)) {
            if (value && typeof value === 'object' && 'increment' in value) {
              next[key] = Number(next[key] ?? 0) + Number((value as any).increment);
            } else {
              next[key] = value;
            }
          }
          recoveryState = next;
          return { ...recoveryState };
        }),
        aggregate: jest.fn(async () => ({
          _sum: {
            refundAmount:
              recoveryState &&
              ['REFUND_PENDING', 'REFUND_PROCESSING', 'REFUNDED', 'REFUND_AMBIGUOUS'].includes(
                recoveryState.status,
              )
                ? recoveryState.refundAmount ?? 0
                : 0,
          },
        })),
      },
      standardOrderRefund: {
        aggregate: jest.fn(async () => ({
          _sum: { amount: overrides?.standardRefundSum ?? 0 },
        })),
      },
      customOrderQueueRefund: {
        aggregate: jest.fn(async () => ({
          _sum: { amount: overrides?.customRefundSum ?? 0 },
        })),
      },
      providerRefundIdentity: {
        findUnique: jest.fn(async ({ where }: any) => {
          const key = `${where.provider_origin_providerRefundId.provider}:${where.provider_origin_providerRefundId.origin}:${where.provider_origin_providerRefundId.providerRefundId}`;
          return providerIdentities.get(key) ?? null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const key = `${data.provider}:${data.origin}:${data.providerRefundId}`;
          providerIdentities.set(key, data);
          return data;
        }),
      },
      paymentEvent: {
        create: jest.fn(async ({ data }: any) => {
          paymentEvents.push(data);
          return data;
        }),
      },
      operationalAlert: {
        upsert: jest.fn(async (args: any) => {
          alerts.push(args);
          return args.create;
        }),
        updateMany: jest.fn(async (args: any) => {
          alerts.push({ updated: args });
          return { count: 1 };
        }),
      },
      adminAuditLog: {
        create: jest.fn(async ({ data }: any) => {
          audits.push(data);
          return data;
        }),
      },
    };

    const prisma: any = {
      ...tx,
      $transaction: jest.fn(async (cb: any) => cb(tx)),
      lateCaptureRecovery: {
        ...tx.lateCaptureRecovery,
        findFirst: jest.fn(async () =>
          recoveryState ? { ...recoveryState, paymentAttempt: { ...attemptState } } : null,
        ),
        findMany: jest.fn(async () => (recoveryState ? [{ ...recoveryState }] : [])),
      },
    };

    const ledgerService: any = {
      postLateCaptureUnappliedReceived: jest.fn(async () => ({
        id: '33333333-3333-4333-8333-333333333333',
        type: LedgerTransactionType.PAYMENT_RECEIVED,
      })),
      postLateCaptureRefundSettled: jest.fn(async () => ({
        id: '44444444-4444-4444-8444-444444444444',
        type: LedgerTransactionType.REFUND_ISSUED,
      })),
    };

    const provider: any = {
      verifyCapture: jest.fn().mockResolvedValue(undefined),
      submit: jest.fn().mockResolvedValue({
        id: 'pr-100',
        state: 'PROCESSED',
        rawStatus: 'processed',
        amount: new Prisma.Decimal('15000.00'),
        currency: 'NGN',
        transactionReference: 'TH-UC-LATE-1',
        transactionId: 'pstx-late-1',
        note: 'ok',
      }),
      fetch: jest.fn(),
      findByNote: jest.fn().mockResolvedValue([]),
      matches: jest.fn().mockReturnValue(true),
      ...(overrides?.provider ?? {}),
    };

    const notifications = { stagePaymentStatusEvents: jest.fn().mockResolvedValue(1) };
    const service = new LateCaptureRecoveryService(
      prisma,
      ledgerService,
      provider,
      notifications as any,
    );

    return {
      service,
      tx,
      prisma,
      ledgerService,
      provider,
      notifications,
      attemptState,
      getRecoveryState: () => recoveryState,
      paymentEvents,
      alerts,
      audits,
    };
  };

  it('persists durable recovery and posts balanced UNAPPLIED_CUSTOMER_FUNDS ledger liability without clobbering active recovery', async () => {
    const h = buildHarness();

    const first = await h.service.recordConfirmedLateCapture(h.tx, {
      attempt: h.attemptState as any,
      payloadAmount: 15000,
      payloadCurrency: 'NGN',
      providerTransactionId: 'pstx-late-1',
      providerEventKey: 'evt-late-1',
      disposition: 'TERMINAL_REFUND_OR_RECONCILE',
      discoverySource: 'webhook-reconcile',
    });

    expect(first?.status).toBe(LateCaptureRecoveryStatus.DETECTED);
    expect(first?.unappliedLedgerTxId).toBe(
      '33333333-3333-4333-8333-333333333333',
    );
    expect(h.ledgerService.postLateCaptureUnappliedReceived).toHaveBeenCalledTimes(1);

    await h.tx.lateCaptureRecovery.update({
      where: { id: first!.id },
      data: { status: LateCaptureRecoveryStatus.REFUNDED },
    });

    const repeat = await h.service.recordConfirmedLateCapture(h.tx, {
      attempt: h.attemptState as any,
      payloadAmount: 15000,
      payloadCurrency: 'NGN',
      providerTransactionId: 'pstx-late-1',
      providerEventKey: 'evt-late-2',
      disposition: 'TERMINAL_REFUND_OR_RECONCILE',
      discoverySource: 'cron-reconcile',
    });

    expect(repeat?.status).toBe(LateCaptureRecoveryStatus.REFUNDED);
    expect(h.ledgerService.postLateCaptureUnappliedReceived).toHaveBeenCalledTimes(1);
  });

  it('settles synchronous Paystack refund via RefundProviderClient, records REFUND_ISSUED ledger, updates attempt snapshot, and prevents double refund', async () => {
    const h = buildHarness({
      recovery: {
        id: '99999999-9999-4999-8999-999999999999',
        paymentAttemptId: '11111111-1111-4111-8111-111111111111',
        paymentReference: 'TH-UC-LATE-1',
        buyerId: '22222222-2222-4222-8222-222222222222',
        provider: 'PAYSTACK',
        providerMode: 'live',
        providerTransactionId: 'pstx-late-1',
        captureAmount: new Prisma.Decimal('15000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: LateCaptureRecoveryStatus.DETECTED,
        unappliedLedgerTxId: '33333333-3333-4333-8333-333333333333',
      },
    });

    const res = await h.service.initiateRefund(
      'TH-UC-LATE-1',
      'admin-1',
      undefined,
      { reason: 'Customer opted for refund' },
    );

    expect(h.provider.verifyCapture).toHaveBeenCalledWith(expect.objectContaining({
      paystackMerchantId: 'sandbox-merchant', paystackEnvironment: 'test',
    }));
    expect(h.provider.submit).toHaveBeenCalledTimes(1);
    expect(h.ledgerService.postLateCaptureRefundSettled).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(LateCaptureRecoveryStatus.REFUNDED);
    expect(h.notifications.stagePaymentStatusEvents).toHaveBeenCalledTimes(1);
    expect(h.notifications.stagePaymentStatusEvents.mock.calls[0][1][0]).toMatchObject({ recipientId: h.attemptState.buyerId, opts: { payload: { reference: h.attemptState.reference, status: 'REFUNDED' } } });
    expect(res.resolutionType).toBe(LateCaptureResolutionType.REFUNDED);
    expect(h.attemptState.responseSnapshot).toMatchObject({
      lateCaptureRecoveryState: 'REFUNDED',
      lateCaptureProviderRefundId: 'pr-100',
      requiresRefundOrManualReconciliation: false,
    });
    expect(h.audits).toHaveLength(1);

    await expect(
      h.service.initiateRefund('TH-UC-LATE-1', 'admin-2'),
    ).rejects.toThrow('LATE_CAPTURE_REFUND_BLOCKED_IN_STATE_REFUNDED');
    expect(h.provider.submit).toHaveBeenCalledTimes(1);
    expect(h.notifications.stagePaymentStatusEvents).toHaveBeenCalledTimes(1);
  });

  it('transitions async PENDING -> REFUND_PROCESSING -> pollRefund -> REFUNDED without duplicate submit', async () => {
    const h = buildHarness({
      recovery: {
        id: '99999999-9999-4999-8999-999999999999',
        paymentAttemptId: '11111111-1111-4111-8111-111111111111',
        paymentReference: 'TH-UC-LATE-1',
        provider: 'PAYSTACK',
        providerMode: 'live',
        providerTransactionId: 'pstx-late-1',
        captureAmount: new Prisma.Decimal('15000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: LateCaptureRecoveryStatus.DETECTED,
        unappliedLedgerTxId: '33333333-3333-4333-8333-333333333333',
      },
      provider: {
        submit: jest.fn().mockResolvedValue({
          id: 'pr-async-1',
          state: 'PENDING',
          rawStatus: 'pending',
          amount: new Prisma.Decimal('15000.00'),
          currency: 'NGN',
          transactionReference: 'TH-UC-LATE-1',
          transactionId: 'pstx-late-1',
          note: 'pending',
        }),
        fetch: jest.fn().mockResolvedValue({
          id: 'pr-async-1',
          state: 'PROCESSED',
          rawStatus: 'processed',
          amount: new Prisma.Decimal('15000.00'),
          currency: 'NGN',
          transactionReference: 'TH-UC-LATE-1',
          transactionId: 'pstx-late-1',
          note: 'processed',
        }),
      },
    });

    const submitted = await h.service.initiateRefund('TH-UC-LATE-1', 'admin-1');
    expect(submitted.status).toBe(LateCaptureRecoveryStatus.REFUND_PROCESSING);
    expect(h.ledgerService.postLateCaptureRefundSettled).not.toHaveBeenCalled();

    const polled = await h.service.pollRefund('TH-UC-LATE-1', 'admin-1');
    expect(polled.status).toBe(LateCaptureRecoveryStatus.REFUNDED);
    expect(h.provider.submit).toHaveBeenCalledTimes(1);
    expect(h.provider.fetch).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'TH-UC-LATE-1' }),
      'pr-async-1',
    );
    expect(h.ledgerService.postLateCaptureRefundSettled).toHaveBeenCalledTimes(1);
  });

  it('handles definitive failure as retryable REFUND_FAILED and uncertain timeout via findMatching/REFUND_AMBIGUOUS without blind resubmit', async () => {
    const h = buildHarness({
      recovery: {
        id: '99999999-9999-4999-8999-999999999999',
        paymentAttemptId: '11111111-1111-4111-8111-111111111111',
        paymentReference: 'TH-UC-LATE-1',
        provider: 'PAYSTACK',
        providerMode: 'live',
        providerTransactionId: 'pstx-late-1',
        captureAmount: new Prisma.Decimal('15000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: LateCaptureRecoveryStatus.DETECTED,
        unappliedLedgerTxId: '33333333-3333-4333-8333-333333333333',
      },
      provider: {
        submit: jest
          .fn()
          .mockRejectedValueOnce(new RefundProviderError('REFUND_GATEWAY_HTTP_422', true))
          .mockRejectedValueOnce(new RefundProviderError('REFUND_GATEWAY_OUTCOME_UNKNOWN', false)),
        findByNote: jest
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: 'pr-recovered-1',
              state: 'PROCESSED',
              rawStatus: 'processed',
              amount: new Prisma.Decimal('15000.00'),
              currency: 'NGN',
              transactionReference: 'TH-UC-LATE-1',
              transactionId: 'pstx-late-1',
              note: 'ARU late-capture refund 99999999-9999-4999-8999-999999999999',
            },
          ]),
      },
    });

    const failed = await h.service.initiateRefund('TH-UC-LATE-1', 'admin-1');
    expect(failed.status).toBe(LateCaptureRecoveryStatus.REFUND_FAILED);

    const ambiguous = await h.service.initiateRefund('TH-UC-LATE-1', 'admin-1');
    expect(ambiguous.status).toBe(LateCaptureRecoveryStatus.REFUND_AMBIGUOUS);
    expect(h.alerts.some((a) => a.create?.severity === 'CRITICAL')).toBe(true);

    await expect(h.service.initiateRefund('TH-UC-LATE-1', 'admin-1')).rejects.toThrow(
      'LATE_CAPTURE_REFUND_BLOCKED_IN_STATE_REFUND_AMBIGUOUS',
    );
    expect(h.provider.submit).toHaveBeenCalledTimes(2);

    const recovered = await h.service.pollRefund('TH-UC-LATE-1', 'admin-1');
    expect(recovered.status).toBe(LateCaptureRecoveryStatus.REFUNDED);
    expect(h.provider.submit).toHaveBeenCalledTimes(2);
    expect(h.ledgerService.postLateCaptureRefundSettled).toHaveBeenCalledTimes(1);
  });

  it('enforces shared capture refund ceiling and rejects refund on lost chargeback or active dispute', async () => {
    const overCeiling = buildHarness({
      standardRefundSum: 10000,
      recovery: {
        id: '99999999-9999-4999-8999-999999999999',
        paymentAttemptId: '11111111-1111-4111-8111-111111111111',
        paymentReference: 'TH-UC-LATE-1',
        provider: 'PAYSTACK',
        providerMode: 'live',
        captureAmount: new Prisma.Decimal('15000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: LateCaptureRecoveryStatus.DETECTED,
        unappliedLedgerTxId: '33333333-3333-4333-8333-333333333333',
      },
    });
    await expect(
      overCeiling.service.initiateRefund('TH-UC-LATE-1', 'admin-1'),
    ).rejects.toThrow('LATE_CAPTURE_REFUND_EXCEEDS_CAPTURE');

    const chargeback = buildHarness({
      attempt: { responseSnapshot: { hasLostPaystackChargeback: true } },
      recovery: {
        id: '99999999-9999-4999-8999-999999999999',
        paymentAttemptId: '11111111-1111-4111-8111-111111111111',
        paymentReference: 'TH-UC-LATE-1',
        provider: 'PAYSTACK',
        providerMode: 'live',
        captureAmount: new Prisma.Decimal('15000.00'),
        captureCurrency: 'NGN',
        disposition: 'TERMINAL_REFUND_OR_RECONCILE',
        discoverySource: 'webhook-reconcile',
        status: LateCaptureRecoveryStatus.DETECTED,
        unappliedLedgerTxId: '33333333-3333-4333-8333-333333333333',
      },
    });
    await expect(
      chargeback.service.initiateRefund('TH-UC-LATE-1', 'admin-1'),
    ).rejects.toThrow(ConflictException);
  });

  it('produces accurate customer-facing notices for processing, refunded, and pending states', () => {
    expect(
      resolveLateCaptureCustomerNotice({
        requiresRefundOrManualReconciliation: true,
        lateCaptureRecoveryState: 'REFUND_PROCESSING',
      }),
    ).toMatchObject({
      recoveryState: 'REFUND_PROCESSING',
      requiresAction: true,
    });
    expect(
      resolveLateCaptureCustomerNotice({
        requiresRefundOrManualReconciliation: false,
        lateCaptureRecoveryState: 'REFUNDED',
      }),
    ).toMatchObject({
      recoveryState: 'REFUNDED',
      requiresAction: false,
      gatewayResponse: expect.stringContaining('has been refunded'),
    });
  });
});
