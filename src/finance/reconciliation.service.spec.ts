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
