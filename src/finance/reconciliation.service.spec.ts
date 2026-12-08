import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { ReconciliationService } from './reconciliation.service';

const RUN = { id: '11111111-1111-4111-8111-111111111111', scope: 'PAYMENTS', cutoffAt: new Date('2026-12-07T10:00:00.000Z') };
const BRAND = '22222222-2222-4222-8222-222222222222';
const EVIDENCE = '33333333-3333-4333-8333-333333333333';
const PAYOUT = '44444444-4444-4444-8444-444444444444';
const ITEM = '55555555-5555-4555-8555-555555555555';
const d = (value: string) => new Prisma.Decimal(value);

describe('ReconciliationService paged stages', () => {
  let service: ReconciliationService;
  let tx: any;

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn(),
      ledgerTransaction: { findMany: jest.fn().mockResolvedValue([]) },
      paymentCaptureEvidence: { findMany: jest.fn().mockResolvedValue([]) },
      payout: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new ReconciliationService({} as any);
  });

  const postings = (rows: Array<{ id: string; type: string; referenceType: string; referenceId: string; totalAmount: Prisma.Decimal; currency?: string }>) =>
    tx.ledgerTransaction.findMany.mockResolvedValue(rows.map((row) => ({ currency: 'NGN', metadata: null, ...row })));

  describe('brand positions', () => {
    const position = (overrides: Record<string, unknown> = {}) => ({
      brandId: BRAND,
      currency: 'NGN',
      walletId: 'wallet-1',
      walletCode: `BRAND_WALLET:${BRAND}`,
      walletBalance: d('5500.05'),
      released: d('10000.10'),
      paidOut: d('4000.00'),
      chargebacks: d('500.05'),
      manualNet: d('250.00'),
      ...overrides,
    });
    const page = async (rows: unknown[]) => {
      tx.$queryRaw.mockResolvedValueOnce([{ id: BRAND }]).mockResolvedValueOnce(rows);
      return (service as any).pageBrandPositions(tx, RUN, null);
    };

    it('matches a wallet equal to released earnings less payouts and chargebacks, in exact decimals', async () => {
      const result = await page([position()]);
      expect(result.items[0]).toEqual(expect.objectContaining({
        status: 'MATCHED',
        itemKey: `BrandPosition:${BRAND}:NGN`,
        expectedAmount: d('5500.05'),
      }));
      expect(result.nextCursor).toBeNull();
    });

    it('flags a wallet that drifted by a single kobo', async () => {
      const result = await page([position({ walletBalance: d('5500.04') })]);
      expect(result.items[0].status).toBe('DISCREPANCY');
    });

    it('flags earnings activity in a currency that has no wallet account', async () => {
      const result = await page([position({ walletId: null, walletCode: null, walletBalance: null })]);
      expect(result.items[0]).toEqual(expect.objectContaining({ status: 'DISCREPANCY' }));
      expect(result.items[0].detailsJson.walletMissing).toBe(true);
    });

    it('reports one item per currency for a multi-currency brand', async () => {
      const result = await page([position(), position({ currency: 'USD', walletBalance: d('0'), released: d('0'), paidOut: d('0'), chargebacks: d('0') })]);
      expect(result.items.map((item: any) => item.itemKey)).toEqual([`BrandPosition:${BRAND}:NGN`, `BrandPosition:${BRAND}:USD`]);
    });

    it('stops when no brand remains', async () => {
      tx.$queryRaw.mockResolvedValueOnce([]);
      await expect((service as any).pageBrandPositions(tx, RUN, null)).resolves.toEqual({ items: [], scanned: 0, nextCursor: null });
    });
  });

  describe('additional captures', () => {
    const evidence = (refund: unknown) => ({
      id: EVIDENCE,
      paymentAttemptId: 'attempt-1',
      providerTransactionId: '777',
      paystackMerchantId: 'business',
      amountMinor: 250050n,
      currency: 'NGN',
      createdAt: new Date('2026-12-07T09:00:00.000Z'),
      refund,
    });
    const liability = { id: 'l-1', type: 'PAYMENT_RECEIVED', referenceType: 'PaymentCaptureEvidence', referenceId: EVIDENCE, totalAmount: d('2500.50') };
    const clearing = { id: 'l-2', type: 'REFUND_ISSUED', referenceType: 'PaymentCaptureEvidence', referenceId: EVIDENCE, totalAmount: d('2500.50') };
    const run = async (refund: unknown) => {
      tx.paymentCaptureEvidence.findMany.mockResolvedValue([evidence(refund)]);
      const result = await (service as any).pageAdditionalCaptures(tx, RUN, null);
      return result.items[0];
    };

    it('reports an open liability awaiting refund as unmatched, not as drift', async () => {
      postings([liability]);
      expect(await run(null)).toEqual(expect.objectContaining({ status: 'UNMATCHED_INTERNAL', expectedAmount: d('2500.5'), actualAmount: d('2500.5') }));
    });

    it('flags a capture whose liability was never booked', async () => {
      expect((await run(null)).status).toBe('DISCREPANCY');
    });

    it('flags a liability booked in another currency even when the amount matches', async () => {
      postings([{ ...liability, currency: 'USD' }]);
      const item = await run(null);
      expect(item.status).toBe('DISCREPANCY');
      expect(item.detailsJson.currencyMismatch).toBe(true);
    });

    it('matches a settled refund whose clearing posting equals the capture', async () => {
      postings([liability, clearing]);
      const item = await run({ id: 'refund-1', status: 'SETTLED' });
      expect(item.status).toBe('MATCHED');
      expect(item.detailsJson.settlementLedgerIds).toEqual(['l-2']);
    });

    it('flags a settled refund whose clearing posting is missing', async () => {
      postings([liability]);
      expect((await run({ id: 'refund-1', status: 'SETTLED' })).status).toBe('DISCREPANCY');
    });

    it('keeps a refund needing attention visible as a discrepancy with the liability open', async () => {
      postings([liability]);
      const item = await run({ id: 'refund-1', status: 'NEEDS_ATTENTION' });
      expect(item.status).toBe('DISCREPANCY');
      expect(item.actualAmount).toEqual(d('2500.5'));
    });
  });

  describe('payout netting', () => {
    const payout = (status: string, reversedAt: Date | null) => ({
      id: PAYOUT,
      brandId: BRAND,
      status,
      amount: d('4000.00'),
      currency: 'NGN',
      providerTransferReversedAt: reversedAt,
      createdAt: new Date('2026-12-07T09:00:00.000Z'),
    });
    const disbursed = (id: string) => ({ id, type: 'PAYOUT_DISBURSED', referenceType: 'Payout', referenceId: PAYOUT, totalAmount: d('4000.00') });
    const reversed = (id: string) => ({ id, type: 'REVERSAL', referenceType: 'Payout', referenceId: PAYOUT, totalAmount: d('4000.00') });
    const run = async (row: unknown) => {
      tx.payout.findMany.mockResolvedValue([row]);
      return (await (service as any).pagePayouts(tx, RUN, null)).items;
    };

    it('matches a reversed payout whose disbursement was reversed', async () => {
      postings([disbursed('p-1'), reversed('r-1')]);
      const [item] = await run(payout('RECONCILIATION_REVIEW', new Date()));
      expect(item).toEqual(expect.objectContaining({ status: 'MATCHED', actualAmount: d('0') }));
      expect(item.detailsJson.reversalTransactionIds).toEqual(['r-1']);
    });

    it('flags a reversed payout whose wallet was never restored', async () => {
      postings([disbursed('p-1')]);
      const [item] = await run(payout('RECONCILIATION_REVIEW', new Date()));
      expect(item.status).toBe('DISCREPANCY');
    });

    it('matches a re-paid payout with two disbursements and one reversal', async () => {
      postings([disbursed('p-1'), disbursed('p-2'), reversed('r-1')]);
      const [item] = await run(payout('PAID', null));
      expect(item).toEqual(expect.objectContaining({ status: 'MATCHED', actualAmount: d('4000') }));
    });

    it('flags a failed payout that still carries a disbursement', async () => {
      postings([disbursed('p-1')]);
      const [item] = await run(payout('FAILED', null));
      expect(item.status).toBe('DISCREPANCY');
    });

    it('skips a failed or processing payout with no ledger effect', async () => {
      await expect(run(payout('FAILED', null))).resolves.toEqual([]);
      await expect(run(payout('PROCESSING', null))).resolves.toEqual([]);
    });
  });
});

describe('ReconciliationService item ownership', () => {
  let service: ReconciliationService;
  let tx: any;
  let prisma: any;

  const locked = (overrides: Record<string, unknown> = {}) => [{
    id: ITEM,
    status: 'DISCREPANCY',
    assignedAdminId: null,
    assignedAt: null,
    resolutionNote: null,
    ...overrides,
  }];

  beforeEach(() => {
    tx = {
      $queryRaw: jest.fn(),
      reconciliationItem: { update: jest.fn(async ({ data }) => ({ id: ITEM, ...data })) },
      adminAuditLog: { create: jest.fn() },
    };
    prisma = { $transaction: jest.fn(async (work: any) => work(tx)) };
    service = new ReconciliationService(prisma);
  });

  it('claims an unassigned item and records the audit in the same transaction', async () => {
    tx.$queryRaw.mockResolvedValue(locked());
    await service.claimItem(ITEM, 'admin-1', Role.Admin);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.reconciliationItem.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ assignedAdminId: 'admin-1' }) }));
    expect(tx.adminAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'ADMIN_FINANCE_RECONCILIATION_CLAIM', targetId: ITEM, actorUserId: 'admin-1' }),
    }));
  });

  it('refuses a claim on an item another admin holds, writing nothing', async () => {
    tx.$queryRaw.mockResolvedValue(locked({ assignedAdminId: 'admin-2' }));
    await expect(service.claimItem(ITEM, 'admin-1', Role.Admin)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.reconciliationItem.update).not.toHaveBeenCalled();
    expect(tx.adminAuditLog.create).not.toHaveBeenCalled();
  });

  it('lets a super admin take over a claimed item', async () => {
    tx.$queryRaw.mockResolvedValue(locked({ assignedAdminId: 'admin-2' }));
    await service.claimItem(ITEM, 'super-1', Role.SuperAdmin);
    expect(tx.reconciliationItem.update).toHaveBeenCalled();
  });

  it('refuses any change to a resolved item', async () => {
    tx.$queryRaw.mockResolvedValue(locked({ status: 'RESOLVED', assignedAdminId: 'admin-1' }));
    await expect(service.claimItem(ITEM, 'admin-1', Role.Admin)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.resolveItem(ITEM, 'admin-1', Role.Admin, 'done')).rejects.toBeInstanceOf(ConflictException);
    await expect(service.releaseItem(ITEM, 'admin-1', Role.Admin)).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires ownership before resolving for a non-super admin', async () => {
    tx.$queryRaw.mockResolvedValue(locked({ assignedAdminId: 'admin-2' }));
    await expect(service.resolveItem(ITEM, 'admin-1', Role.Admin, 'done')).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.adminAuditLog.create).not.toHaveBeenCalled();
  });

  it('requires a resolution note and a well-formed item id', async () => {
    await expect(service.resolveItem(ITEM, 'admin-1', Role.Admin, '   ')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.claimItem('not-a-uuid', 'admin-1', Role.Admin)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('reports a missing item as not found', async () => {
    tx.$queryRaw.mockResolvedValue([]);
    await expect(service.claimItem(ITEM, 'admin-1', Role.Admin)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('ReconciliationService listing', () => {
  it('keeps the legacy array shape unless paging is requested', async () => {
    const prisma: any = {
      reconciliationItem: { findMany: jest.fn().mockResolvedValue([]) },
      reconciliationRun: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new ReconciliationService(prisma);
    await expect(service.listItems({})).resolves.toEqual([]);
    await expect(service.listItems({ paged: true })).resolves.toEqual({ items: [], nextCursor: null });
    await expect(service.listRuns({})).resolves.toEqual([]);
    await expect(service.listRuns({ paged: true })).resolves.toEqual({ items: [], nextCursor: null });
  });

  it('rejects malformed cursors before querying', async () => {
    const prisma: any = {
      reconciliationItem: { findMany: jest.fn() },
      reconciliationRun: { findMany: jest.fn() },
    };
    const service = new ReconciliationService(prisma);
    await expect(service.listItems({ cursor: 'garbage' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.listRuns({ cursor: Buffer.from('{"t":"x","i":"y"}').toString('base64url') })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.reconciliationItem.findMany).not.toHaveBeenCalled();
    expect(prisma.reconciliationRun.findMany).not.toHaveBeenCalled();
  });
});

describe('ReconciliationService operational alerts', () => {
  const context = {
    id: RUN.id,
    scope: 'LEDGER_INTEGRITY',
    cutoffAt: RUN.cutoffAt,
  };
  it('raises a critical alert when a completed run finds discrepancies', () => {
    const monitoring = { emitAlert: jest.fn() };
    const service = new ReconciliationService({} as any, monitoring as any);
    (service as any).alertOnOutcome(context, {
      discrepancyCount: 2,
      unmatchedCount: 1,
      unresolvedCount: 3,
    });
    expect(monitoring.emitAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'PAYMENT',
        severity: 'critical',
        event: 'finance_reconciliation_discrepancy',
        entityType: 'ReconciliationRun',
        entityId: RUN.id,
        metadata: {
          scope: 'LEDGER_INTEGRITY',
          discrepancyCount: 2,
          unmatchedCount: 1,
          unresolvedCount: 3,
        },
      }),
    );
  });
  it('stays silent when every record matched', () => {
    const monitoring = { emitAlert: jest.fn() };
    const service = new ReconciliationService({} as any, monitoring as any);
    (service as any).alertOnOutcome(context, {
      discrepancyCount: 0,
      unmatchedCount: 0,
      unresolvedCount: 0,
    });
    expect(monitoring.emitAlert).not.toHaveBeenCalled();
  });
});
