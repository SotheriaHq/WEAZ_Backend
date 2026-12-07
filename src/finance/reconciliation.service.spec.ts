import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { ReconciliationService } from './reconciliation.service';

describe('ReconciliationService', () => {
  let service: ReconciliationService;
  let prisma: any;

  beforeEach(() => {
    prisma = {
      paymentAttempt: {
        findMany: jest.fn(),
      },
      ledgerTransaction: {
        findMany: jest.fn(),
      },
      ledgerAccount: {
        findMany: jest.fn(),
      },
      payout: {
        findMany: jest.fn(),
      },
      reconciliationRun: {
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
      },
      reconciliationItem: {
        createMany: jest.fn(),
        findMany: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };

    service = new ReconciliationService(prisma);
  });

  it('creates a completed payment reconciliation run with matched summary', async () => {
    prisma.reconciliationRun.create.mockResolvedValue({ id: 'run-1' });
    prisma.paymentAttempt.findMany.mockResolvedValue([
      {
        id: 'attempt-1',
        reference: 'REF-123',
        settlementAmount: new Prisma.Decimal('100.00'),
        amount: new Prisma.Decimal('100.00'),
        settlementCurrency: 'NGN',
        currency: 'NGN',
        subjectType: 'ORDER',
        customOrderId: null,
        orderIds: ['order-1'],
      },
    ]);
    prisma.ledgerTransaction.findMany.mockResolvedValue([
      { id: 'ledger-1', referenceId: 'order-1', totalAmount: new Prisma.Decimal('100.00') },
    ]);
    prisma.reconciliationItem.createMany.mockResolvedValue({ count: 1 });
    prisma.reconciliationRun.update.mockResolvedValue({
      id: 'run-1',
      status: 'COMPLETED',
      summaryJson: {
        totalItems: 1,
        matchedCount: 1,
        unresolvedCount: 0,
        discrepancyCount: 0,
        unmatchedCount: 0,
      },
    });

    const result = await service.createRun({
      scope: 'PAYMENTS',
      actorId: 'admin-1',
    });

    expect(prisma.reconciliationItem.createMany).toHaveBeenCalledTimes(1);
    expect(prisma.reconciliationItem.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          runId: 'run-1',
          status: 'MATCHED',
          referenceType: 'PaymentAttempt',
          referenceId: 'attempt-1',
        }),
      ],
    });
    expect(prisma.reconciliationRun.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'run-1' },
        data: expect.objectContaining({
          status: 'COMPLETED',
          summaryJson: expect.objectContaining({
            totalItems: 1,
            matchedCount: 1,
          }),
        }),
      }),
    );
    expect(result.status).toBe('COMPLETED');
  });

  it('prevents a non-superadmin from claiming an item owned by another admin', async () => {
    prisma.reconciliationItem.findUnique.mockResolvedValue({
      id: 'item-1',
      assignedAdminId: 'admin-2',
      assignedAt: new Date('2026-03-24T10:00:00.000Z'),
    });

    await expect(
      service.claimItem('item-1', 'admin-1', Role.Admin),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires ownership before resolving an item for a non-superadmin', async () => {
    prisma.reconciliationItem.findUnique.mockResolvedValue({
      id: 'item-1',
      assignedAdminId: null,
    });

    await expect(
      service.resolveItem('item-1', 'admin-1', Role.Admin, 'resolved'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('REV-05: surfaces unresolved and settled LateCaptureRecovery rows without marking terminal attempts PAID', async () => {
    prisma.lateCaptureRecovery = {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'rec-open',
          paymentAttemptId: 'attempt-term-1',
          paymentReference: 'TH-UC-TERM-1',
          captureAmount: new Prisma.Decimal('12000.00'),
          captureCurrency: 'NGN',
          status: 'DETECTED',
          providerRefundId: null,
        },
        {
          id: 'rec-refunded',
          paymentAttemptId: 'attempt-term-2',
          paymentReference: 'TH-UC-TERM-2',
          captureAmount: new Prisma.Decimal('8000.00'),
          captureCurrency: 'NGN',
          status: 'REFUNDED',
          providerRefundId: 'pr-2',
        },
      ]),
    };
    prisma.reconciliationRun.create.mockResolvedValue({ id: 'run-late' });
    prisma.paymentAttempt.findMany.mockResolvedValue([]);
    prisma.ledgerTransaction.findMany
      .mockResolvedValueOnce([
        {
          id: 'ltx-rec-open',
          referenceId: 'rec-open',
          totalAmount: new Prisma.Decimal('12000.00'),
        },
        {
          id: 'ltx-rec-ref-in',
          referenceId: 'rec-refunded',
          totalAmount: new Prisma.Decimal('8000.00'),
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'ltx-rec-ref-out',
          referenceId: 'rec-refunded',
          totalAmount: new Prisma.Decimal('8000.00'),
        },
      ]);
    prisma.reconciliationItem.createMany.mockResolvedValue({ count: 2 });
    prisma.reconciliationRun.update.mockImplementation(async ({ data }: any) => ({
      id: 'run-late',
      status: data.status,
      summaryJson: data.summaryJson,
    }));

    const result = await service.createRun({
      scope: 'PAYMENTS',
      actorId: 'admin-1',
    });

    expect(result.status).toBe('COMPLETED');
    expect(prisma.reconciliationItem.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          runId: 'run-late',
          referenceType: 'LateCaptureRecovery',
          referenceId: 'rec-open',
          status: 'UNMATCHED_INTERNAL',
        }),
        expect.objectContaining({
          runId: 'run-late',
          referenceType: 'LateCaptureRecovery',
          referenceId: 'rec-refunded',
          status: 'MATCHED',
        }),
      ],
    });
  });
});

describe('ReconciliationService settlement extensions (PAY-P06-F005)', () => {
  const BRAND = '22222222-2222-4222-8222-222222222222';
  let service: ReconciliationService;
  let prisma: any;
  const d = (value: string) => new Prisma.Decimal(value);

  beforeEach(() => {
    prisma = {
      $queryRaw: jest.fn(),
      ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
      ledgerAccount: { findMany: jest.fn().mockResolvedValue([]) },
      payout: { findMany: jest.fn().mockResolvedValue([]) },
      paymentCaptureEvidence: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new ReconciliationService(prisma);
  });

  const ledgerBy = (rows: Record<string, Array<{ id: string; referenceId: string; totalAmount: Prisma.Decimal }>>) =>
    prisma.ledgerTransaction.findMany.mockImplementation(async ({ where }: any) => rows[where.type] ?? []);

  describe('brand positions', () => {
    const wallet = (balance: string) => ({
      id: 'wallet-1',
      code: `BRAND_WALLET:${BRAND}`,
      entityId: BRAND,
      currency: 'NGN',
      currentBalance: d(balance),
    });
    const operational = {
      brandId: BRAND,
      currency: 'NGN',
      released: d('10000.10'),
      paidOut: d('4000.00'),
      chargebacks: d('500.05'),
      manualNet: d('250.00'),
    };

    it('matches a wallet equal to released earnings less payouts and chargebacks, in exact decimals', async () => {
      prisma.ledgerAccount.findMany.mockResolvedValue([wallet('5500.05')]);
      prisma.$queryRaw.mockResolvedValue([operational]);

      const [item] = await (service as any).reconcileBrandPositions('run-1');

      expect(item).toEqual(
        expect.objectContaining({
          status: 'MATCHED',
          referenceType: 'BrandPosition',
          expectedAmount: d('5500.05'),
          actualAmount: d('5500.05'),
        }),
      );
      expect(item.detailsJson.operationalOnlyManualAdjustments).toBe('250.00');
    });

    it('flags a wallet that drifted by a single kobo', async () => {
      prisma.ledgerAccount.findMany.mockResolvedValue([wallet('5500.06')]);
      prisma.$queryRaw.mockResolvedValue([operational]);

      const [item] = await (service as any).reconcileBrandPositions('run-1');

      expect(item.status).toBe('DISCREPANCY');
    });

    it('reads nothing operational when no brand wallet exists', async () => {
      await expect((service as any).reconcileBrandPositions('run-1')).resolves.toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('additional captures', () => {
    const evidence = (refund: any) => ({
      id: 'evidence-1',
      paymentAttemptId: 'attempt-1',
      providerTransactionId: '777',
      amountMinor: 250050n,
      currency: 'NGN',
      refund,
    });

    it('reports an open liability awaiting refund as unmatched, not as drift', async () => {
      prisma.paymentCaptureEvidence.findMany.mockResolvedValue([evidence(null)]);
      ledgerBy({ PAYMENT_RECEIVED: [{ id: 'l-1', referenceId: 'evidence-1', totalAmount: d('2500.50') }] });

      const [item] = await (service as any).reconcileAdditionalCaptures('run-1');

      expect(item).toEqual(
        expect.objectContaining({ status: 'UNMATCHED_INTERNAL', expectedAmount: d('2500.5'), actualAmount: d('2500.5') }),
      );
    });

    it('flags a capture whose liability was never booked', async () => {
      prisma.paymentCaptureEvidence.findMany.mockResolvedValue([evidence(null)]);

      const [item] = await (service as any).reconcileAdditionalCaptures('run-1');

      expect(item.status).toBe('DISCREPANCY');
    });

    it('matches a settled refund whose clearing posting equals the capture', async () => {
      prisma.paymentCaptureEvidence.findMany.mockResolvedValue([evidence({ id: 'refund-1', status: 'SETTLED' })]);
      ledgerBy({
        PAYMENT_RECEIVED: [{ id: 'l-1', referenceId: 'evidence-1', totalAmount: d('2500.50') }],
        REFUND_ISSUED: [{ id: 'l-2', referenceId: 'evidence-1', totalAmount: d('2500.50') }],
      });

      const [item] = await (service as any).reconcileAdditionalCaptures('run-1');

      expect(item.status).toBe('MATCHED');
      expect(item.detailsJson.settlementLedgerIds).toEqual(['l-2']);
    });

    it('flags a settled refund whose clearing posting is missing', async () => {
      prisma.paymentCaptureEvidence.findMany.mockResolvedValue([evidence({ id: 'refund-1', status: 'SETTLED' })]);
      ledgerBy({ PAYMENT_RECEIVED: [{ id: 'l-1', referenceId: 'evidence-1', totalAmount: d('2500.50') }] });

      const [item] = await (service as any).reconcileAdditionalCaptures('run-1');

      expect(item.status).toBe('DISCREPANCY');
    });

    it('keeps a failed refund visible as a discrepancy with the liability open', async () => {
      prisma.paymentCaptureEvidence.findMany.mockResolvedValue([evidence({ id: 'refund-1', status: 'NEEDS_ATTENTION' })]);
      ledgerBy({ PAYMENT_RECEIVED: [{ id: 'l-1', referenceId: 'evidence-1', totalAmount: d('2500.50') }] });

      const [item] = await (service as any).reconcileAdditionalCaptures('run-1');

      expect(item.status).toBe('DISCREPANCY');
      expect(item.actualAmount).toEqual(d('2500.5'));
    });
  });

  describe('payout netting', () => {
    const payout = (status: string, reversedAt: Date | null) => ({
      id: 'payout-1',
      status,
      amount: d('4000.00'),
      currency: 'NGN',
      providerTransferReversedAt: reversedAt,
    });
    const run = async () => {
      const items: any[] = [];
      (service as any).writeItems = jest.fn(async (rows: any[]) => items.push(...rows));
      await (service as any).reconcilePayouts('run-1');
      return items;
    };

    it('matches a reversed payout whose disbursement was reversed', async () => {
      prisma.payout.findMany.mockResolvedValue([payout('RECONCILIATION_REVIEW', new Date())]);
      ledgerBy({
        PAYOUT_DISBURSED: [{ id: 'p-1', referenceId: 'payout-1', totalAmount: d('4000.00') }],
        REVERSAL: [{ id: 'r-1', referenceId: 'payout-1', totalAmount: d('4000.00') }],
      });

      const [item] = await run();

      expect(item).toEqual(expect.objectContaining({ status: 'MATCHED', actualAmount: d('0') }));
      expect(item.detailsJson.reversalTransactionIds).toEqual(['r-1']);
    });

    it('flags a reversed payout whose wallet was never restored', async () => {
      prisma.payout.findMany.mockResolvedValue([payout('RECONCILIATION_REVIEW', new Date())]);
      ledgerBy({ PAYOUT_DISBURSED: [{ id: 'p-1', referenceId: 'payout-1', totalAmount: d('4000.00') }] });

      const [item] = await run();

      expect(item.status).toBe('DISCREPANCY');
    });

    it('matches a re-paid payout with two disbursements and one reversal', async () => {
      prisma.payout.findMany.mockResolvedValue([payout('PAID', null)]);
      ledgerBy({
        PAYOUT_DISBURSED: [
          { id: 'p-1', referenceId: 'payout-1', totalAmount: d('4000.00') },
          { id: 'p-2', referenceId: 'payout-1', totalAmount: d('4000.00') },
        ],
        REVERSAL: [{ id: 'r-1', referenceId: 'payout-1', totalAmount: d('4000.00') }],
      });

      const [item] = await run();

      expect(item).toEqual(expect.objectContaining({ status: 'MATCHED', actualAmount: d('4000') }));
    });
  });
});
