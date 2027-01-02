import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StandardOrderRefundsService } from './standard-order-refunds.service';
import { RefundProviderError } from './refund-provider.client';
import * as leaseQuery from './standard-refund-lease-query';

jest.mock('./standard-refund-lease-query', () => ({
  claimStandardRefundSubmission: jest.fn(),
  claimStandardRefundPoll: jest.fn(),
  claimStandardRefundResolution: jest.fn(),
  lockStandardRefundLease: jest.fn(),
  ownsStandardRefundLease: jest.fn(),
  loadStaleStandardRefunds: jest.fn(),
  loadDueStandardRefunds: jest.fn(),
  linkStandardRefundProvider: jest.fn(),
  scheduleStandardRefundRetry: jest.fn(),
}));

const REFUND_ID = '11111111-1111-4111-8111-111111111111';

describe('StandardOrderRefundsService resubmission of a provider-failed refund (PAY-P06-F007)', () => {
  let row: any;
  let tx: any;
  let prisma: any;
  let provider: any;
  let service: StandardOrderRefundsService;

  const providerRefund = (state: string, rawStatus: string) => ({
    id: '9001',
    state,
    rawStatus,
    amount: new Prisma.Decimal('5000.00'),
    currency: 'NGN',
    transactionReference: 'TH-REF-1',
    transactionId: '777',
    note: `ARU standard refund ${REFUND_ID}`,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    row = {
      id: REFUND_ID,
      orderId: 'order-1',
      paymentAttemptId: 'attempt-1',
      status: 'NEEDS_ATTENTION',
      providerRefundId: '9001',
      leaseToken: null,
      submissionGeneration: 0,
      attempts: 3,
      amount: new Prisma.Decimal('5000.00'),
      currency: 'NGN',
      settlementAmount: null,
      settlementCurrency: null,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      paymentAttempt: {
        reference: 'TH-REF-1',
        provider: 'PAYSTACK',
        providerMode: 'test',
        paystackMerchantId: 'business',
        paystackEnvironment: 'test',
        providerTransactionId: '777',
        amount: new Prisma.Decimal('5000.00'),
        currency: 'NGN',
        settlementAmount: null,
        settlementCurrency: null,
      },
      order: { buyerId: 'buyer-1' },
    };
    tx = {
      $queryRaw: jest.fn().mockImplementation(async (query: any) => {
        const sql = Array.isArray(query) ? query.join('?') : String(query?.sql ?? query);
        if (sql.includes('FROM "StandardOrderRefund"'))
          return [
            {
              status: row.status,
              providerRefundId: row.providerRefundId,
              leaseToken: row.leaseToken,
              submissionGeneration: row.submissionGeneration,
            },
          ];
        return [];
      }),
      customOrderQueueRefund: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }) },
      lateCaptureRecovery: { aggregate: jest.fn().mockResolvedValue({ _sum: { refundAmount: 0 } }) },
      standardOrderRefund: {
        aggregate: jest.fn(async () => ({ _sum: { amount: row.amount } })),
        findUnique: jest.fn(async () => row),
        findUniqueOrThrow: jest.fn(async () => ({
          orderId: row.orderId,
          paymentAttemptId: row.paymentAttemptId,
        })),
        update: jest.fn(async ({ data }: any) => {
          Object.assign(row, data);
          return {
            id: row.id,
            status: row.status,
            providerRefundId: row.providerRefundId,
            submissionGeneration: row.submissionGeneration,
          };
        }),
      },
      paymentEvent: { create: jest.fn(), count: jest.fn().mockResolvedValue(0) },
      adminAuditLog: { create: jest.fn() },
      operationalAlert: { updateMany: jest.fn() },
    };
    prisma = {
      ...tx,
      $transaction: jest.fn(async (work: any) => work(tx)),
    };
    provider = {
      fetch: jest.fn().mockResolvedValue(providerRefund('FAILED', 'failed')),
      matches: jest.fn().mockReturnValue(true),
      verifyCapture: jest.fn().mockResolvedValue(undefined),
      submit: jest.fn(),
      findByNote: jest.fn(),
    };
    service = new StandardOrderRefundsService(prisma, {} as any, {} as any, provider);
  });

  it('reopens a provider-failed refund under a new submission generation with an audit trail', async () => {
    const result = await service.resubmit(REFUND_ID, 'admin-1');

    expect(result).toEqual(
      expect.objectContaining({ status: 'REQUESTED', providerRefundId: null, submissionGeneration: 1 }),
    );
    expect(tx.standardOrderRefund.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: REFUND_ID },
        data: expect.objectContaining({
          status: 'REQUESTED',
          providerRefundId: null,
          submissionGeneration: 1,
          attempts: 0,
          lastError: null,
        }),
      }),
    );
    expect(tx.paymentEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'STANDARD_ORDER_REFUND_RESUBMITTED',
        payload: expect.objectContaining({ failedProviderRefundId: '9001', submissionGeneration: 1 }),
      }),
    });
    expect(tx.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorUserId: 'admin-1',
        action: 'ADMIN_ORDER_REFUND_RESUBMIT',
        targetId: REFUND_ID,
      }),
    });
  });

  it.each([
    ['not in attention', { status: 'PROCESSING' }],
    ['without a linked provider refund', { providerRefundId: null }],
    ['while a worker holds the lease', { leaseToken: 'lease-1' }],
  ])('refuses a refund %s without calling the provider', async (_label, patch) => {
    Object.assign(row, patch);

    await expect(service.resubmit(REFUND_ID, 'admin-1')).rejects.toThrow('REFUND_NOT_RESUBMITTABLE');
    expect(provider.fetch).not.toHaveBeenCalled();
    expect(tx.standardOrderRefund.update).not.toHaveBeenCalled();
  });

  it.each([
    ['PENDING', 'pending'],
    ['PROCESSED', 'processed'],
    ['NEEDS_ATTENTION', 'needs-attention'],
  ])('refuses while the provider reports %s', async (state, rawStatus) => {
    provider.fetch.mockResolvedValue(providerRefund(state, rawStatus));

    await expect(service.resubmit(REFUND_ID, 'admin-1')).rejects.toThrow(
      `REFUND_PROVIDER_NOT_FAILED_${state}`,
    );
    expect(tx.standardOrderRefund.update).not.toHaveBeenCalled();
  });

  it('refuses when the provider status cannot be read or belongs to another capture', async () => {
    provider.fetch.mockRejectedValueOnce(new Error('timeout'));
    await expect(service.resubmit(REFUND_ID, 'admin-1')).rejects.toThrow(
      'REFUND_PROVIDER_STATUS_UNAVAILABLE',
    );
    provider.matches.mockReturnValueOnce(false);
    await expect(service.resubmit(REFUND_ID, 'admin-1')).rejects.toThrow(
      'REFUND_PROVIDER_RECONCILIATION_MISMATCH',
    );
    expect(tx.standardOrderRefund.update).not.toHaveBeenCalled();
  });

  it('refuses when the refund changed after the provider check', async () => {
    tx.$queryRaw.mockImplementation(async (query: any) => {
      const sql = Array.isArray(query) ? query.join('?') : String(query?.sql ?? query);
      return sql.includes('FROM "StandardOrderRefund"')
        ? [{ status: 'NEEDS_ATTENTION', providerRefundId: '9002', leaseToken: null, submissionGeneration: 0 }]
        : [];
    });

    await expect(service.resubmit(REFUND_ID, 'admin-1')).rejects.toBeInstanceOf(ConflictException);
    expect(tx.standardOrderRefund.update).not.toHaveBeenCalled();
  });

  it('submits the next attempt under the new generation marker only', async () => {
    await service.resubmit(REFUND_ID, 'admin-1');
    Object.assign(row, { status: 'SUBMITTING', leaseToken: 'lease-2' });
    (leaseQuery.claimStandardRefundSubmission as jest.Mock).mockResolvedValue(true);
    (leaseQuery.lockStandardRefundLease as jest.Mock).mockResolvedValue(true);
    provider.submit.mockRejectedValue(new RefundProviderError('REFUND_EXECUTION_SUSPENDED', true));

    await (service as any).submit(REFUND_ID);

    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'TH-REF-1' }),
      expect.anything(),
      `ARU standard refund ${REFUND_ID} #1`,
    );
    expect((service as any).notes(row)).toEqual([`ARU standard refund ${REFUND_ID} #1`]);
    expect(leaseQuery.scheduleStandardRefundRetry).toHaveBeenCalledWith(
      tx,
      REFUND_ID,
      'FAILED',
      'REFUND_EXECUTION_SUSPENDED',
      expect.any(Number),
    );
    expect(leaseQuery.linkStandardRefundProvider).not.toHaveBeenCalled();
  });

  it('never resubmits a standard TEST refund once its exact admission marker exists', async () => {
    tx.paymentEvent.count.mockResolvedValue(1);
    await expect(service.resubmit(REFUND_ID,'admin-1')).rejects.toMatchObject({message:'REFUND_NOT_RESUBMITTABLE'});
    expect(provider.fetch).not.toHaveBeenCalled();
    expect(provider.submit).not.toHaveBeenCalled();
    expect(tx.standardOrderRefund.update).not.toHaveBeenCalled();
  });

  it('keeps searching the legacy marker for a first-generation refund', () => {
    const notes = (service as any).notes({ id: REFUND_ID, submissionGeneration: 0 });
    expect(notes[0]).toBe(`ARU standard refund ${REFUND_ID}`);
    expect(notes).toHaveLength(2);
  });
});
