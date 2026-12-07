import { Prisma } from '@prisma/client';
import { LedgerService } from './ledger.service';

describe('LedgerService posting invariants', () => {
  const input = () => ({
    idempotencyKey: 'fixture',
    type: 'PAYMENT_RECEIVED' as const,
    description: 'Fixture',
    totalAmount: 0.3,
    currency: 'NGN',
    lines: [
      {
        code: 'A',
        name: 'A',
        type: 'ASSET' as const,
        subType: 'FIXTURE',
        direction: 'DEBIT' as const,
        amount: 0.1,
      },
      {
        code: 'A',
        name: 'A',
        type: 'ASSET' as const,
        subType: 'FIXTURE',
        direction: 'DEBIT' as const,
        amount: 0.2,
      },
      {
        code: 'B',
        name: 'B',
        type: 'LIABILITY' as const,
        subType: 'FIXTURE',
        direction: 'CREDIT' as const,
        amount: 0.3,
      },
    ],
  });
  const decimal = (amount: string) => new Prisma.Decimal(amount);
  let tx: any;
  let service: LedgerService;
  beforeEach(() => {
    tx = {
      ledgerTransaction: {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'winner' }),
      },
      ledgerAccount: {
        findMany: jest.fn().mockResolvedValue([{ code: 'A' }, { code: 'B' }]),
        createMany: jest.fn(),
      },
      ledgerEntry: { createMany: jest.fn().mockResolvedValue({ count: 3 }) },
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: 'a',
          code: 'A',
          type: 'ASSET',
          subType: 'FIXTURE',
          currentBalance: decimal('999999999999999.90'),
        },
        {
          id: 'b',
          code: 'B',
          type: 'LIABILITY',
          subType: 'FIXTURE',
          currentBalance: decimal('0'),
        },
      ]),
      $executeRaw: jest.fn().mockResolvedValue(2),
    };
    service = new LedgerService({} as any);
  });

  it.each([-1, NaN, Infinity])(
    'rejects invalid money %s before claiming a transaction',
    async (amount) => {
      const params = input();
      params.lines[0].amount = amount;
      await expect(service.postTransaction(tx, params)).rejects.toThrow(
        'LEDGER_INVALID_AMOUNT',
      );
      expect(tx.ledgerTransaction.createMany).not.toHaveBeenCalled();
    },
  );

  it('rejects an unbalanced journal before any write', async () => {
    const params = input();
    params.lines[2].amount = 0.4;
    await expect(service.postTransaction(tx, params)).rejects.toThrow(
      'LEDGER_UNBALANCED_TRANSACTION',
    );
    expect(tx.ledgerTransaction.createMany).not.toHaveBeenCalled();
  });

  it('retains exact debit totals and intermediate snapshots at large balances', async () => {
    await service.postTransaction(tx, input());
    const entries = tx.ledgerEntry.createMany.mock.calls[0][0].data;
    expect(entries.map((entry: any) => entry.amount.toFixed(2))).toEqual([
      '0.10',
      '0.20',
      '0.30',
    ]);
    expect(entries.map((entry: any) => entry.balanceAfter.toFixed(2))).toEqual([
      '1000000000000000.00',
      '1000000000000000.20',
      '0.30',
    ]);
    expect(tx.ledgerAccount.findMany).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('returns a duplicate winner without touching balances or entries', async () => {
    tx.ledgerTransaction.createMany.mockResolvedValue({ count: 0 });
    const params = input();
    const winner = {
      id: 'winner',
      type: params.type,
      currency: 'NGN',
      referenceType: null,
      referenceId: null,
      totalAmount: decimal('0.30'),
      entries: params.lines.map((line) => ({
        ...line,
        amount: decimal(String(line.amount)),
        account: { code: line.code },
      })),
    };
    tx.ledgerTransaction.findUniqueOrThrow.mockResolvedValue(winner);
    await expect(service.postTransaction(tx, params)).resolves.toBe(winner);
    expect(tx.ledgerAccount.findMany).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
  });

  it('rejects reuse of a key with a changed currency', async () => {
    tx.ledgerTransaction.createMany.mockResolvedValue({ count: 0 });
    tx.ledgerTransaction.findUniqueOrThrow.mockResolvedValue({
      type: 'PAYMENT_RECEIVED',
      currency: 'USD',
      referenceType: null,
      referenceId: null,
      totalAmount: decimal('0.30'),
      entries: [],
    });
    await expect(service.postTransaction(tx, input())).rejects.toThrow(
      'LEDGER_IDEMPOTENCY_CONFLICT',
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses to reinterpret an existing asset account as a liability', async () => {
    tx.$queryRaw.mockResolvedValue([
      {
        id: 'a',
        code: 'A',
        type: 'LIABILITY',
        subType: 'FIXTURE',
        currentBalance: decimal('0'),
      },
      {
        id: 'b',
        code: 'B',
        type: 'LIABILITY',
        subType: 'FIXTURE',
        currentBalance: decimal('0'),
      },
    ]);
    await expect(service.postTransaction(tx, input())).rejects.toThrow(
      'LEDGER_ACCOUNT_DEFINITION_MISMATCH',
    );
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('LedgerService payout cycles', () => {
  const payout = {
    id: 'payout_1',
    brandId: 'brand_1',
    amount: new Prisma.Decimal('5000.00'),
    currency: 'NGN',
  };
  let posted: Array<{ type: string; idempotencyKey: string; lines: any[] }>;
  let tx: any;
  let service: LedgerService;

  beforeEach(() => {
    posted = [];
    tx = {
      ledgerTransaction: {
        findMany: jest.fn().mockImplementation(async () =>
          posted.map((row, index) => ({
            id: `tx_${index}`,
            type: row.type,
            idempotencyKey: row.idempotencyKey,
          })),
        ),
      },
    };
    service = new LedgerService({} as any);
    jest
      .spyOn(service, 'postTransaction')
      .mockImplementation(async (_tx: any, params: any) => {
        const existing = posted.find(
          (row) => row.idempotencyKey === params.idempotencyKey,
        );
        if (existing) return existing as any;
        const row = {
          type: params.type,
          idempotencyKey: params.idempotencyKey,
          lines: params.lines,
        };
        posted.push(row);
        return row as any;
      });
  });

  it('restores the brand wallet exactly once per reversed disbursement', async () => {
    await service.postPayoutDisbursed(tx, payout);
    await service.postPayoutDisbursed(tx, payout);
    await service.postPayoutReversed(tx, payout);
    await service.postPayoutReversed(tx, payout);

    expect(posted.map((row) => row.idempotencyKey)).toEqual([
      'ledger:payout:payout_1:paid',
      'ledger:payout:payout_1:reversed:1',
    ]);
    const reversal = posted[1];
    expect(reversal.type).toBe('REVERSAL');
    expect(reversal.lines).toEqual([
      expect.objectContaining({
        code: 'SYSTEM:BANK_SETTLEMENT',
        direction: 'DEBIT',
        amount: payout.amount,
      }),
      expect.objectContaining({
        code: 'BRAND_WALLET:brand_1',
        direction: 'CREDIT',
        amount: payout.amount,
      }),
    ]);
  });

  it('does not post a reversal when nothing was disbursed', async () => {
    await expect(service.postPayoutReversed(tx, payout)).resolves.toBeNull();
    expect(posted).toHaveLength(0);
  });

  it('opens a new disbursement cycle after a reversal is re-paid', async () => {
    await service.postPayoutDisbursed(tx, payout);
    await service.postPayoutReversed(tx, payout);
    await service.postPayoutDisbursed(tx, payout);
    await service.postPayoutDisbursed(tx, payout);
    await service.postPayoutReversed(tx, payout);

    expect(posted.map((row) => row.idempotencyKey)).toEqual([
      'ledger:payout:payout_1:paid',
      'ledger:payout:payout_1:reversed:1',
      'ledger:payout:payout_1:paid:2',
      'ledger:payout:payout_1:reversed:2',
    ]);
  });
});

describe('LedgerService subscription and provider fee recognition', () => {
  let posted: any[];
  let tx: any;
  let service: LedgerService;
  const capture = {
    captureId: 'capture_1',
    subscriptionId: 'sub_1',
    paymentReference: 'SUB-REF-1',
    totalAmount: new Prisma.Decimal('15000.00'),
    currency: 'NGN',
  };

  beforeEach(() => {
    posted = [];
    tx = {
      ledgerTransaction: {
        findUnique: jest.fn().mockImplementation(async ({ where }: any) => {
          const row = posted.find(
            (item) => item.idempotencyKey === where.idempotencyKey,
          );
          return row ? { metadata: row.metadata } : null;
        }),
      },
    };
    service = new LedgerService({} as any);
    jest
      .spyOn(service, 'postTransaction')
      .mockImplementation(async (_tx: any, params: any) => {
        const existing = posted.find(
          (row) => row.idempotencyKey === params.idempotencyKey,
        );
        if (existing) return existing;
        posted.push(params);
        return params;
      });
  });

  const balanced = (row: any) => {
    const debit = row.lines
      .filter((line: any) => line.direction === 'DEBIT')
      .reduce((sum: Prisma.Decimal, line: any) => sum.plus(line.amount), new Prisma.Decimal(0));
    const credit = row.lines
      .filter((line: any) => line.direction === 'CREDIT')
      .reduce((sum: Prisma.Decimal, line: any) => sum.plus(line.amount), new Prisma.Decimal(0));
    return debit.equals(credit) && debit.equals(row.totalAmount);
  };

  it('recognises an applied subscription capture as revenue once', async () => {
    await service.postSubscriptionCaptureReceived(tx, { ...capture, bucket: 'REVENUE' });
    await service.postSubscriptionCaptureReceived(tx, { ...capture, bucket: 'REVENUE' });

    expect(posted).toHaveLength(1);
    expect(posted[0].idempotencyKey).toBe('ledger:subscription-capture:capture_1:received');
    expect(posted[0].lines).toEqual([
      expect.objectContaining({ code: 'SYSTEM:GATEWAY_RECEIVABLES', direction: 'DEBIT' }),
      expect.objectContaining({ code: 'SYSTEM:SUBSCRIPTION_REVENUE', type: 'REVENUE', direction: 'CREDIT' }),
    ]);
    expect(balanced(posted[0])).toBe(true);
  });

  it('holds a capture that needs compensation as unapplied customer funds', async () => {
    await service.postSubscriptionCaptureReceived(tx, { ...capture, bucket: 'UNAPPLIED' });

    expect(posted[0].lines[1]).toEqual(
      expect.objectContaining({ code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS', direction: 'CREDIT' }),
    );
    expect(posted[0].metadata.accountingBucket).toBe('UNAPPLIED_CUSTOMER_FUNDS');
  });

  it('reverses the bucket the capture was booked to when it is refunded, once', async () => {
    await service.postSubscriptionCaptureReceived(tx, { ...capture, bucket: 'UNAPPLIED' });
    await service.postSubscriptionCaptureRefunded(tx, capture);
    await service.postSubscriptionCaptureRefunded(tx, capture);

    expect(posted.map((row) => row.idempotencyKey)).toEqual([
      'ledger:subscription-capture:capture_1:received',
      'ledger:subscription-capture:capture_1:refunded',
    ]);
    expect(posted[1].lines).toEqual([
      expect.objectContaining({ code: 'SYSTEM:UNAPPLIED_CUSTOMER_FUNDS', direction: 'DEBIT' }),
      expect.objectContaining({ code: 'SYSTEM:GATEWAY_RECEIVABLES', direction: 'CREDIT' }),
    ]);
    expect(balanced(posted[1])).toBe(true);
  });

  it('reverses revenue for a refunded applied capture', async () => {
    await service.postSubscriptionCaptureReceived(tx, { ...capture, bucket: 'REVENUE' });
    await service.postSubscriptionCaptureRefunded(tx, capture);

    expect(posted[1].lines[0]).toEqual(
      expect.objectContaining({ code: 'SYSTEM:SUBSCRIPTION_REVENUE', direction: 'DEBIT' }),
    );
  });

  it('posts no refund for a capture that was never recognised', async () => {
    await expect(service.postSubscriptionCaptureRefunded(tx, capture)).resolves.toBeNull();
    expect(posted).toHaveLength(0);
  });

  it('books a provider fee as an expense against gateway receivables once per attempt', async () => {
    const fee = {
      paymentAttemptId: 'attempt_1',
      paymentReference: 'TH-1',
      feeAmount: new Prisma.Decimal('150.50'),
      currency: 'NGN',
    };
    await service.postPaymentProviderFee(tx, fee);
    await service.postPaymentProviderFee(tx, fee);

    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual(
      expect.objectContaining({
        idempotencyKey: 'ledger:payment-fee:attempt_1',
        type: 'PROVIDER_FEE',
        referenceType: 'PaymentAttempt',
      }),
    );
    expect(posted[0].lines).toEqual([
      expect.objectContaining({ code: 'SYSTEM:PAYMENT_PROCESSING_FEES', type: 'EXPENSE', direction: 'DEBIT' }),
      expect.objectContaining({ code: 'SYSTEM:GATEWAY_RECEIVABLES', direction: 'CREDIT' }),
    ]);
    expect(balanced(posted[0])).toBe(true);
  });
});
