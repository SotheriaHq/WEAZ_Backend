import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  CAPTURE_REFUND_STATUS,
  ExcessCaptureRefundsService,
  captureRefundNote,
} from './excess-capture-refunds.service';
import { RefundProviderError } from './refund-provider.client';

const EVIDENCE_ID = '11111111-1111-4111-8111-111111111111';
const key = (marker: string) => ['sk', 'test', marker.repeat(40)].join('_');

describe('ExcessCaptureRefundsService (PAY-P06-F002)', () => {
  const originalEnv = process.env;
  let refund: any;
  let evidence: any;
  let tx: any;
  let prisma: any;
  let provider: any;
  let ledger: any;
  let service: ExcessCaptureRefundsService;

  const providerRefund = (state: string, rawStatus: string) => ({
    id: '9001',
    state,
    rawStatus,
    amount: new Prisma.Decimal('50.00'),
    currency: 'NGN',
    transactionReference: 'TH-UC-1',
    transactionId: '777',
    note: captureRefundNote('refund-1'),
  });

  const enableRefunds = () => {
    process.env = {
      ...originalEnv,
      PAYSTACK_DEPLOYMENT: 'sit',
      PAYSTACK_SECRET_KEY: key('a'),
      PAYSTACK_MERCHANT_ID: 'business',
      PAYSTACK_EXECUTION_SUSPENDED: 'false',
      PAYSTACK_REFUND_ENABLED: 'true',
    };
  };

  beforeEach(() => {
    process.env = { ...originalEnv, PAYSTACK_DEPLOYMENT: 'sit' };
    delete process.env.PAYSTACK_REFUND_ENABLED;
    delete process.env.PAYSTACK_EXECUTION_SUSPENDED;
    refund = null;
    evidence = {
      id: EVIDENCE_ID,
      paymentAttemptId: 'attempt-1',
      provider: 'PAYSTACK',
      environment: 'test',
      paystackMerchantId: 'business',
      providerTransactionId: '777',
      reference: 'TH-UC-1',
      currency: 'NGN',
      amountMinor: 5000n,
      disposition: 'EXCESS_REVIEW',
    };
    const attempt = {
      id: 'attempt-1',
      reference: 'TH-UC-1',
      provider: 'PAYSTACK',
      providerMode: 'live',
      paystackMerchantId: 'business',
      paystackEnvironment: 'test',
      responseSnapshot: {},
    };
    const applyUpdate = (data: any) => {
      for (const [field, value] of Object.entries(data)) {
        if (value && typeof value === 'object' && 'increment' in (value as any)) {
          refund[field] = Number(refund[field] ?? 0) + (value as any).increment;
        } else {
          refund[field] = value;
        }
      }
      return refund;
    };
    tx = {
      paymentCaptureEvidence: {
        findUnique: jest.fn(async () => ({
          disposition: evidence.disposition,
          paymentAttempt: { reference: 'TH-UC-1' },
        })),
      },
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FROM "PaymentCaptureRefund"')) return refund ? [{ ...refund }] : [];
        if (sql.includes('FROM "PaymentCaptureEvidence"')) return [evidence];
        if (sql.includes('"PaymentAttempt"')) return [attempt];
        return [];
      }),
      ledgerTransaction: {
        findUnique: jest.fn(async () => ({
          id: 'liability-1',
          totalAmount: new Prisma.Decimal('50.00'),
          currency: 'NGN',
        })),
      },
      paymentCaptureRefund: {
        create: jest.fn(async ({ data }: any) => {
          refund = {
            id: 'refund-1',
            submittedAt: null,
            providerRefundId: null,
            lastError: null,
            ...data,
          };
          return refund;
        }),
        update: jest.fn(async ({ data }: any) => applyUpdate(data)),
      },
      paymentEvent: { create: jest.fn() },
      adminAuditLog: { create: jest.fn() },
    };
    prisma = {
      $transaction: jest.fn(async (work: any) => work(tx)),
      paymentCaptureEvidence: {
        findUnique: jest.fn(async () => ({
          id: EVIDENCE_ID,
          disposition: evidence.disposition,
          refund,
        })),
      },
      paymentCaptureRefund: {
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => (refund ? { ...refund } : null)),
      },
    };
    provider = {
      verifyCapture: jest.fn(async () => undefined),
      submit: jest.fn(async () => providerRefund('PROCESSED', 'processed')),
      fetch: jest.fn(async () => providerRefund('PROCESSED', 'processed')),
      findByNote: jest.fn(async () => []),
      matches: jest.fn(() => true),
    };
    ledger = {
      postExcessCaptureRefundSettled: jest.fn(async () => ({ id: 'ledger-settle-1' })),
      postExcessCaptureUnappliedReceived: jest.fn(async () => ({ id: 'liability-1' })),
    };
    service = new ExcessCaptureRefundsService(prisma, ledger, provider);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('keeps the refund pending without any provider call while refund execution is suspended', async () => {
    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.PENDING);
    expect(refund.lastError).toBe('REFUND_EXECUTION_SUSPENDED');
    expect(refund.leaseToken).toBeNull();
    expect(provider.verifyCapture).not.toHaveBeenCalled();
    expect(provider.submit).not.toHaveBeenCalled();
    expect(tx.adminAuditLog.create).toHaveBeenCalledTimes(1);
  });

  it('returns the existing refund for a duplicate request without creating or submitting again', async () => {
    await service.requestRefund(EVIDENCE_ID, 'admin-1');
    enableRefunds();
    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(tx.paymentCaptureRefund.create).toHaveBeenCalledTimes(1);
    expect(provider.submit).not.toHaveBeenCalled();
  });

  it('refunds the exact additional transaction and clears the liability once', async () => {
    enableRefunds();
    await service.requestRefund(EVIDENCE_ID, 'admin-1', undefined, {
      reason: 'Duplicate charge',
    });

    expect(provider.verifyCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        providerTransactionId: '777',
        refundByTransactionId: true,
      }),
    );
    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({ refundByTransactionId: true }),
      { amount: new Prisma.Decimal('50'), currency: 'NGN' },
      captureRefundNote('refund-1'),
    );
    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.SETTLED);
    expect(refund.settlementLedgerTxId).toBe('ledger-settle-1');
    expect(ledger.postExcessCaptureRefundSettled).toHaveBeenCalledTimes(1);
    await expect(service.pollRefund(EVIDENCE_ID, 'admin-1')).rejects.toThrow(
      'ADDITIONAL_CAPTURE_POLL_NOT_APPLICABLE_IN_STATE_SETTLED',
    );
  });

  it('links a single matching provider refund after a lost response', async () => {
    enableRefunds();
    provider.submit.mockRejectedValueOnce(
      new RefundProviderError('REFUND_GATEWAY_OUTCOME_UNKNOWN', false),
    );
    provider.findByNote.mockResolvedValueOnce([providerRefund('PENDING', 'pending')]);

    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(provider.findByNote).toHaveBeenCalledWith(
      expect.objectContaining({ providerTransactionId: '777' }),
      captureRefundNote('refund-1'),
      expect.any(Date),
    );
    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.PROCESSING);
    expect(refund.providerRefundId).toBe('9001');
    expect(ledger.postExcessCaptureRefundSettled).not.toHaveBeenCalled();
  });

  it('needs attention when a lost response cannot be matched to one provider refund', async () => {
    enableRefunds();
    provider.submit.mockRejectedValueOnce(
      new RefundProviderError('REFUND_GATEWAY_OUTCOME_UNKNOWN', false),
    );
    provider.findByNote.mockResolvedValueOnce([
      providerRefund('PENDING', 'pending'),
      { ...providerRefund('PENDING', 'pending'), id: '9002' },
    ]);

    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.NEEDS_ATTENTION);
    expect(refund.lastError).toBe('REFUND_MULTIPLE_MATCHING_PROVIDER_REFUNDS');
  });

  it('keeps the liability open when the provider reports the refund failed', async () => {
    enableRefunds();
    provider.submit.mockResolvedValueOnce(providerRefund('FAILED', 'failed'));

    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.NEEDS_ATTENTION);
    expect(refund.lastError).toBe('REFUND_PROVIDER_FAILED');
    expect(ledger.postExcessCaptureRefundSettled).not.toHaveBeenCalled();
  });

  it('marks the refund failed without submitting when the transaction does not verify', async () => {
    enableRefunds();
    provider.verifyCapture.mockRejectedValueOnce(
      new RefundProviderError('REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH', true),
    );

    await service.requestRefund(EVIDENCE_ID, 'admin-1');

    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.FAILED);
    expect(refund.lastError).toBe('REFUND_ORIGINAL_CAPTURE_VERIFICATION_MISMATCH');
    expect(provider.submit).not.toHaveBeenCalled();
  });

  it('refuses a liability whose booked amount differs from the capture', async () => {
    tx.ledgerTransaction.findUnique.mockResolvedValueOnce({
      id: 'liability-1',
      totalAmount: new Prisma.Decimal('49.00'),
      currency: 'NGN',
    });
    await expect(service.requestRefund(EVIDENCE_ID, 'admin-1')).rejects.toThrow(
      'ADDITIONAL_CAPTURE_LIABILITY_MISMATCH',
    );
    expect(tx.paymentCaptureRefund.create).not.toHaveBeenCalled();
  });

  it('only resolves captures held for excess review', async () => {
    evidence.disposition = 'APPLIED';
    await expect(service.requestRefund(EVIDENCE_ID, 'admin-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  describe('resubmitting a refund the provider failed', () => {
    const failFirst = async () => {
      enableRefunds();
      provider.submit.mockResolvedValueOnce(providerRefund('FAILED', 'failed'));
      await service.requestRefund(EVIDENCE_ID, 'admin-1');
      expect(refund.status).toBe(CAPTURE_REFUND_STATUS.NEEDS_ATTENTION);
      expect(refund.providerRefundId).toBe('9001');
    };

    it('confirms the failure with the provider, then submits once under a new generation note', async () => {
      await failFirst();
      provider.fetch.mockResolvedValueOnce(providerRefund('FAILED', 'failed'));
      provider.submit.mockResolvedValueOnce({ ...providerRefund('PROCESSED', 'processed'), id: '9002', note: captureRefundNote('refund-1', 1) });

      await service.resubmit(EVIDENCE_ID, 'admin-2');

      expect(provider.fetch).toHaveBeenCalledWith(expect.objectContaining({ providerTransactionId: '777' }), '9001');
      expect(provider.submit).toHaveBeenCalledTimes(2);
      expect(provider.submit).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        captureRefundNote('refund-1', 1),
      );
      expect(refund.submissionGeneration).toBe(1);
      expect(refund.status).toBe(CAPTURE_REFUND_STATUS.SETTLED);
      expect(ledger.postExcessCaptureRefundSettled).toHaveBeenCalledTimes(1);
      expect(tx.adminAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ action: 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_RESUBMIT' }),
      }));
    });

    it('refuses while the provider still reports the original refund as in progress', async () => {
      await failFirst();
      provider.fetch.mockResolvedValueOnce(providerRefund('PENDING', 'pending'));

      await expect(service.resubmit(EVIDENCE_ID, 'admin-2')).rejects.toThrow('REFUND_PROVIDER_NOT_FAILED_PENDING');
      expect(provider.submit).toHaveBeenCalledTimes(1);
      expect(refund.providerRefundId).toBe('9001');
    });

    it('refuses when the provider returns a different refund', async () => {
      await failFirst();
      provider.fetch.mockResolvedValueOnce({ ...providerRefund('FAILED', 'failed'), id: '9999' });

      await expect(service.resubmit(EVIDENCE_ID, 'admin-2')).rejects.toThrow('REFUND_PROVIDER_RECONCILIATION_MISMATCH');
      expect(provider.submit).toHaveBeenCalledTimes(1);
    });

    it('refuses a refund that is not waiting for attention', async () => {
      await expect(service.resubmit(EVIDENCE_ID, 'admin-2')).rejects.toThrow('ADDITIONAL_CAPTURE_REFUND_NOT_RESUBMITTABLE');
      expect(provider.fetch).not.toHaveBeenCalled();
    });
  });

  it('reconciles a provider refund only when it matches the exact transaction', async () => {
    enableRefunds();
    provider.submit.mockResolvedValueOnce(providerRefund('FAILED', 'failed'));
    await service.requestRefund(EVIDENCE_ID, 'admin-1');
    provider.matches.mockReturnValueOnce(false);

    await service.reconcile(EVIDENCE_ID, '9001', 'admin-2');

    expect(refund.status).toBe(CAPTURE_REFUND_STATUS.NEEDS_ATTENTION);
    expect(refund.lastError).toBe('REFUND_GATEWAY_RESPONSE_MISMATCH');
    expect(ledger.postExcessCaptureRefundSettled).not.toHaveBeenCalled();
  });
});
