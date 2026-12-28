import { PayoutService } from './payout.service';

const BRAND = '11111111-1111-4111-8111-111111111111';
const ORDER = '97414da0-0000-4000-8000-000000000001';
const QUEUE_REFUND = '22222222-2222-4222-8222-222222222222';

const release = {
  id: 'entry-release',
  direction: 'CREDIT',
  amount: 56760,
  balanceAfter: 547300,
  createdAt: new Date('2026-12-20T10:00:00Z'),
  transaction: {
    id: 'tx-release',
    type: 'ESCROW_RELEASE',
    description: `Immediate custom-order release for ${ORDER}`,
    referenceType: 'CustomOrder',
    referenceId: ORDER,
    totalAmount: 63067,
    currency: 'NGN',
    createdAt: new Date('2026-12-20T10:00:00Z'),
    metadata: null,
    entries: [
      {
        direction: 'CREDIT',
        amount: 6307,
        account: { subType: 'PLATFORM_COMMISSION' },
      },
    ],
  },
};

const reversal = {
  id: 'entry-reversal',
  direction: 'DEBIT',
  amount: 56760,
  balanceAfter: 490540,
  createdAt: new Date('2026-12-21T10:00:00Z'),
  transaction: {
    id: 'tx-reversal',
    type: 'REVERSAL',
    description:
      'Reserve an order-scoped refund and reverse the corresponding proceeds',
    referenceType: 'CustomOrderQueueRefund',
    referenceId: QUEUE_REFUND,
    totalAmount: 107500,
    currency: 'NGN',
    createdAt: new Date('2026-12-21T10:00:00Z'),
    metadata: null,
    entries: [
      {
        direction: 'DEBIT',
        amount: 6307,
        account: { subType: 'PLATFORM_COMMISSION' },
      },
    ],
  },
};

function build(options: {
  entries: any[];
  reversedAllocations?: any[];
  coveringDebits?: any[];
}) {
  const prisma: any = {
    ledgerEntry: {
      findMany: jest.fn(async (args: any) =>
        args?.select ? (options.coveringDebits ?? []) : options.entries,
      ),
      count: jest.fn(async () => options.entries.length),
    },
    customOrderLedgerAllocation: {
      findMany: jest.fn(async (args: any) =>
        args?.where?.status === 'REVERSED'
          ? (options.reversedAllocations ?? [])
          : [],
      ),
    },
    customOrderQueueRefund: {
      findMany: jest.fn(async () => [
        { id: QUEUE_REFUND, customOrderId: ORDER },
      ]),
    },
    standardOrderRefund: { findMany: jest.fn(async () => []) },
    order: { findMany: jest.fn(async () => []) },
    customOrder: {
      findMany: jest.fn(async () => [
        { id: ORDER, sourceTitleSnapshot: 'Midnight agbada', buyer: null },
      ]),
    },
  };
  const service = new PayoutService(
    prisma,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  jest.spyOn(service as any, 'assertBrandExists').mockResolvedValue(undefined);
  jest.spyOn(service as any, 'syncFinanceSources').mockResolvedValue(undefined);
  return { service, prisma };
}

describe('Studio Finance incoming transactions: refund reversals', () => {
  it('lists the wallet debit of a refund as a minus row next to the release it undoes', async () => {
    const { service, prisma } = build({ entries: [reversal, release] });

    const result = await service.listIncomingTransactions(BRAND, 1, 20);

    const where = prisma.ledgerEntry.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual([
      { direction: 'CREDIT' },
      expect.objectContaining({
        direction: 'DEBIT',
        transaction: expect.objectContaining({ type: 'REVERSAL' }),
      }),
    ]);
    const minus = result.items.find(
      (item: any) => item.id === 'entry-reversal',
    );
    expect(minus).toMatchObject({
      amount: -56760,
      netAmount: -56760,
      commissionAmount: -6307,
      grossAmount: -63067,
      stage: 'REFUND_REVERSAL',
      direction: 'DEBIT',
      referenceType: 'CustomOrder',
      referenceId: ORDER,
      title: 'Midnight agbada',
    });
    const plus = result.items.find((item: any) => item.id === 'entry-release');
    expect(plus).toMatchObject({
      amount: 56760,
      direction: 'CREDIT',
      stage: 'ACCEPTED_RELEASE',
    });
    expect(
      result.items.reduce((sum: number, item: any) => sum + item.amount, 0),
    ).toBe(0);
  });

  it('derives a minus row from a reversed allocation when no wallet debit was posted', async () => {
    const { service } = build({
      entries: [release],
      reversedAllocations: [
        {
          id: 'alloc-1',
          allocationType: 'BRAND_ACCEPTANCE_PORTION',
          commissionAmount: 6307,
          netBrandAmount: 56760,
          currency: 'NGN',
          reversedAt: new Date('2026-12-21T09:00:00Z'),
          updatedAt: new Date('2026-12-21T09:00:00Z'),
          customOrderId: ORDER,
          customOrder: { sourceTitleSnapshot: 'Midnight agbada' },
        },
      ],
    });

    const result = await service.listIncomingTransactions(BRAND, 1, 20);

    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      id: 'reversal:alloc-1',
      amount: -56760,
      stage: 'REFUND_REVERSAL',
      direction: 'DEBIT',
    });
    expect(result.total).toBe(2);
  });

  it('does not derive a second minus row when a wallet debit already covers the order', async () => {
    const { service } = build({
      entries: [release],
      reversedAllocations: [
        {
          id: 'alloc-1',
          allocationType: 'BRAND_ACCEPTANCE_PORTION',
          commissionAmount: 6307,
          netBrandAmount: 56760,
          currency: 'NGN',
          reversedAt: null,
          updatedAt: new Date('2026-12-21T09:00:00Z'),
          customOrderId: ORDER,
          customOrder: { sourceTitleSnapshot: 'Midnight agbada' },
        },
      ],
      coveringDebits: [
        {
          transaction: {
            referenceType: 'CustomOrderQueueRefund',
            referenceId: QUEUE_REFUND,
          },
        },
      ],
    });

    const result = await service.listIncomingTransactions(BRAND, 1, 20);

    expect(result.items.map((item: any) => item.id)).toEqual(['entry-release']);
  });
});
