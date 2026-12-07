import { withSecurityWrite } from 'src/auth/access/transactional-enforcement';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  LedgerAccountType,
  LedgerEntryDirection,
  Prisma,
  Role,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

const RECONCILIATION_SCOPE = {
  PAYMENTS: 'PAYMENTS',
  PAYOUTS: 'PAYOUTS',
  LEDGER_INTEGRITY: 'LEDGER_INTEGRITY',
} as const;

type ReconciliationScope =
  (typeof RECONCILIATION_SCOPE)[keyof typeof RECONCILIATION_SCOPE];

const RECONCILIATION_RUN_STATUS = {
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;

type ReconciliationRunStatus =
  (typeof RECONCILIATION_RUN_STATUS)[keyof typeof RECONCILIATION_RUN_STATUS];

const RECONCILIATION_ITEM_STATUS = {
  MATCHED: 'MATCHED',
  DISCREPANCY: 'DISCREPANCY',
  UNMATCHED_INTERNAL: 'UNMATCHED_INTERNAL',
  RESOLVED: 'RESOLVED',
} as const;

type ReconciliationItemStatus =
  (typeof RECONCILIATION_ITEM_STATUS)[keyof typeof RECONCILIATION_ITEM_STATUS];

@Injectable()
export class ReconciliationService {
  constructor(private readonly prisma: PrismaService) {}

  async createRun(params: {
    scope: ReconciliationScope;
    actorId?: string | null;
    filtersJson?: Prisma.InputJsonValue;
  }) {
    const run = await withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationRun.create({
      data: {
        scope: params.scope,
        status: RECONCILIATION_RUN_STATUS.RUNNING,
        startedById: params.actorId ?? null,
        filtersJson: params.filtersJson ?? Prisma.JsonNull,
      },
    }));

    try {
      const summary =
        params.scope === RECONCILIATION_SCOPE.PAYMENTS
          ? await this.reconcilePayments(run.id)
          : params.scope === RECONCILIATION_SCOPE.PAYOUTS
            ? await this.reconcilePayouts(run.id)
            : await this.reconcileLedgerIntegrity(run.id);

      return withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationRun.update({
        where: { id: run.id },
        data: {
          status: RECONCILIATION_RUN_STATUS.COMPLETED,
          summaryJson: summary as Prisma.InputJsonValue,
          completedAt: new Date(),
        },
        include: {
          items: {
            take: 50,
            orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
          },
        },
      }));
    } catch (error) {
      await withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationRun.update({
        where: { id: run.id },
        data: {
          status: RECONCILIATION_RUN_STATUS.FAILED,
          errorMessage: (error as Error).message,
          failedAt: new Date(),
        },
      }));
      throw error;
    }
  }

  async listRuns(params?: {
    scope?: ReconciliationScope;
    status?: ReconciliationRunStatus;
    take?: number;
  }) {
    return (this.prisma as any).reconciliationRun.findMany({
      where: {
        ...(params?.scope ? { scope: params.scope } : {}),
        ...(params?.status ? { status: params.status } : {}),
      },
      orderBy: { startedAt: 'desc' },
      take: Math.min(params?.take ?? 20, 100),
      include: {
        _count: {
          select: { items: true },
        },
      },
    });
  }

  async listItems(params: {
    runId?: string;
    status?: ReconciliationItemStatus;
    take?: number;
  }) {
    return (this.prisma as any).reconciliationItem.findMany({
      where: {
        ...(params.runId ? { runId: params.runId } : {}),
        ...(params.status ? { status: params.status } : {}),
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      take: Math.min(params.take ?? 50, 200),
    });
  }

  async claimItem(itemId: string, actorId: string, actorRole: Role) {
    const item = await (this.prisma as any).reconciliationItem.findUnique({
      where: { id: itemId },
    });
    if (!item) {
      throw new NotFoundException('Reconciliation item not found');
    }

    if (
      item.assignedAdminId &&
      item.assignedAdminId !== actorId &&
      actorRole !== Role.SuperAdmin
    ) {
      throw new ConflictException(
        'Reconciliation item is already assigned to another admin',
      );
    }

    return withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationItem.update({
      where: { id: itemId },
      data: {
        assignedAdminId: actorId,
        assignedAt: item.assignedAdminId ? item.assignedAt : new Date(),
        releasedAt: null,
      },
    }));
  }

  async releaseItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    resolutionNote?: string,
  ) {
    const item = await (this.prisma as any).reconciliationItem.findUnique({
      where: { id: itemId },
    });
    if (!item) {
      throw new NotFoundException('Reconciliation item not found');
    }

    this.assertOwnership(item.assignedAdminId, actorId, actorRole);

    return withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationItem.update({
      where: { id: itemId },
      data: {
        assignedAdminId: null,
        releasedAt: new Date(),
        resolutionNote: resolutionNote?.trim() || item.resolutionNote,
      },
    }));
  }

  async resolveItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    resolutionNote: string,
  ) {
    const item = await (this.prisma as any).reconciliationItem.findUnique({
      where: { id: itemId },
    });
    if (!item) {
      throw new NotFoundException('Reconciliation item not found');
    }

    this.assertOwnership(item.assignedAdminId, actorId, actorRole);

    return withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationItem.update({
      where: { id: itemId },
      data: {
        status: RECONCILIATION_ITEM_STATUS.RESOLVED,
        resolvedById: actorId,
        resolvedAt: new Date(),
        resolutionNote: resolutionNote.trim(),
      },
    }));
  }

  private async loadLedgerByReference(
    type: 'PAYMENT_RECEIVED' | 'PAYOUT_DISBURSED' | 'REFUND_ISSUED' | 'REVERSAL',
    referenceType: string,
    ids: string[],
  ) {
    const unique = [...new Set(ids)];
    const grouped = new Map<string, Array<{ id: string; totalAmount: Prisma.Decimal }>>();
    for (let offset = 0; offset < unique.length; offset += 500) {
      const rows = await this.prisma.ledgerTransaction.findMany({
        where: { type, referenceType, referenceId: { in: unique.slice(offset, offset + 500) } },
        select: { id: true, totalAmount: true, referenceId: true },
      });
      for (const row of rows) {
        if (!row.referenceId) continue;
        const entries = grouped.get(row.referenceId) ?? [];
        entries.push(row); grouped.set(row.referenceId, entries);
      }
    }
    return grouped;
  }

  private async reconcilePayments(runId: string) {
    const attempts = await this.prisma.paymentAttempt.findMany({
      where: { status: 'PAID' },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    const lateRecoveries: any[] =
      (await (this.prisma as any).lateCaptureRecovery?.findMany?.({
        where: {
          status: { not: 'RECONCILED_PAID' },
        },
        orderBy: { createdAt: 'desc' },
        take: 500,
      })) ?? [];

    const paidAttempts = attempts.filter(
      (attempt: any) => !attempt.status || attempt.status === 'PAID',
    );
    const recoveryIds = lateRecoveries.map((recovery) => recovery.id);

    const [customLedger, standardLedger, recoveryReceivedLedger, recoveryRefundLedger] =
      await Promise.all([
        this.loadLedgerByReference(
          'PAYMENT_RECEIVED',
          'CustomOrder',
          paidAttempts
            .filter(
              (attempt) =>
                attempt.subjectType === 'CUSTOM_ORDER' && attempt.customOrderId,
            )
            .map((attempt) => attempt.customOrderId!),
        ),
        this.loadLedgerByReference(
          'PAYMENT_RECEIVED',
          'Order',
          paidAttempts
            .filter(
              (attempt) =>
                !(attempt.subjectType === 'CUSTOM_ORDER' && attempt.customOrderId),
            )
            .flatMap((attempt) => attempt.orderIds),
        ),
        recoveryIds.length
          ? this.loadLedgerByReference(
              'PAYMENT_RECEIVED',
              'LateCaptureRecovery',
              recoveryIds,
            )
          : Promise.resolve(new Map()),
        recoveryIds.length
          ? this.loadLedgerByReference(
              'REFUND_ISSUED',
              'LateCaptureRecovery',
              recoveryIds,
            )
          : Promise.resolve(new Map()),
      ]);
    const createdStatuses: ReconciliationItemStatus[] = [];
    const items: Record<string, unknown>[] = [];
    for (const attempt of paidAttempts) {
      const expected = this.money(attempt.settlementAmount ?? attempt.amount);
      const expectedAmount = expected.toNumber();
      const ledgerTransactions = attempt.subjectType === 'CUSTOM_ORDER' && attempt.customOrderId
        ? customLedger.get(attempt.customOrderId) ?? []
        : [...new Set(attempt.orderIds)].flatMap((id) => standardLedger.get(id) ?? []);

      const actual = this.sum(ledgerTransactions);
      const actualAmount = actual.toNumber();
      const status =
        actual.isZero()
          ? RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
          : expected.equals(actual)
            ? RECONCILIATION_ITEM_STATUS.MATCHED
            : RECONCILIATION_ITEM_STATUS.DISCREPANCY;

      createdStatuses.push(status);
      items.push({
        runId,
        status,
        referenceType: 'PaymentAttempt',
        referenceId: attempt.id,
        expectedAmount: new Prisma.Decimal(expectedAmount.toFixed(2)),
        actualAmount: new Prisma.Decimal(actualAmount.toFixed(2)),
        currency: attempt.settlementCurrency || attempt.currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Payment attempt ${attempt.reference} matched ledger receipts.`
            : status === RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
              ? `Payment attempt ${attempt.reference} has no matching ledger receipt.`
              : `Payment attempt ${attempt.reference} amount differs from ledger receipts.`,
        detailsJson: {
          paymentAttemptId: attempt.id,
          paymentReference: attempt.reference,
          orderIds: attempt.orderIds,
          customOrderId: attempt.customOrderId,
          ledgerTransactionIds: ledgerTransactions.map((tx) => tx.id),
        },
      });
    }

    for (const recovery of lateRecoveries) {
      const receivedTxs = recoveryReceivedLedger.get(recovery.id) ?? [];
      const refundTxs = recoveryRefundLedger.get(recovery.id) ?? [];
      const expectedAmount = this.money(recovery.captureAmount)
        .toDecimalPlaces(2)
        .toNumber();
      const receivedAmount = this.sum(receivedTxs).toDecimalPlaces(2).toNumber();
      const refundedAmount = this.sum(refundTxs).toDecimalPlaces(2).toNumber();

      let status: ReconciliationItemStatus;
      let summary: string;
      let actualAmount: number;
      if (recovery.status === 'REFUNDED') {
        actualAmount = refundedAmount;
        const balanced =
          receivedAmount === expectedAmount && refundedAmount === expectedAmount;
        status = balanced
          ? RECONCILIATION_ITEM_STATUS.MATCHED
          : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = balanced
          ? `Late capture ${recovery.paymentReference} unapplied funds and refund settled cleanly.`
          : `Late capture ${recovery.paymentReference} refund ledger entries do not match captured amount.`;
      } else {
        actualAmount = receivedAmount;
        const missingLiabilityEntry = receivedAmount !== expectedAmount;
        const attentionRequired =
          recovery.status === 'REFUND_AMBIGUOUS' ||
          recovery.status === 'REFUND_FAILED' ||
          missingLiabilityEntry;
        status = attentionRequired
          ? RECONCILIATION_ITEM_STATUS.DISCREPANCY
          : RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL;
        summary = missingLiabilityEntry
          ? `Late capture ${recovery.paymentReference} (${recovery.status}) is missing balanced unapplied customer funds liability entry.`
          : `Late capture ${recovery.paymentReference} (${recovery.status}) holds unapplied customer funds awaiting refund or reconciliation.`;
      }

      createdStatuses.push(status);
      items.push({
        runId,
        status,
        referenceType: 'LateCaptureRecovery',
        referenceId: recovery.id,
        expectedAmount: new Prisma.Decimal(expectedAmount.toFixed(2)),
        actualAmount: new Prisma.Decimal(actualAmount.toFixed(2)),
        currency: recovery.captureCurrency,
        summary,
        detailsJson: {
          recoveryId: recovery.id,
          paymentAttemptId: recovery.paymentAttemptId,
          paymentReference: recovery.paymentReference,
          recoveryStatus: recovery.status,
          providerRefundId: recovery.providerRefundId ?? null,
          receivedLedgerIds: receivedTxs.map((tx) => tx.id),
          refundLedgerIds: refundTxs.map((tx) => tx.id),
        },
      });
    }

    const captureItems = await this.reconcileAdditionalCaptures(runId);
    for (const item of captureItems) {
      createdStatuses.push(item.status as ReconciliationItemStatus);
      items.push(item);
    }

    await this.writeItems(items);
    return this.buildSummary(createdStatuses);
  }

  private async reconcileAdditionalCaptures(runId: string) {
    const evidence: any[] =
      (await (this.prisma as any).paymentCaptureEvidence?.findMany?.({
        where: { disposition: 'EXCESS_REVIEW' },
        orderBy: { createdAt: 'desc' },
        take: 500,
        include: { refund: true },
      })) ?? [];
    if (evidence.length === 0) return [];
    const ids = evidence.map((row) => row.id);
    const [liabilities, settlements] = await Promise.all([
      this.loadLedgerByReference('PAYMENT_RECEIVED', 'PaymentCaptureEvidence', ids),
      this.loadLedgerByReference('REFUND_ISSUED', 'PaymentCaptureEvidence', ids),
    ]);
    return evidence.map((row) => {
      const currency = String(row.currency || 'NGN').toUpperCase();
      const scale = new Prisma.Decimal(10).pow(currency === 'JPY' ? 0 : 2);
      const captured = new Prisma.Decimal(String(row.amountMinor)).dividedBy(scale);
      const liabilityTxs = liabilities.get(row.id) ?? [];
      const settlementTxs = settlements.get(row.id) ?? [];
      const liability = this.sum(liabilityTxs);
      const settled = this.sum(settlementTxs);
      const refundStatus = row.refund?.status ?? null;
      let status: ReconciliationItemStatus;
      let summary: string;
      if (refundStatus === 'SETTLED') {
        const balanced = liability.equals(captured) && settled.equals(captured);
        status = balanced
          ? RECONCILIATION_ITEM_STATUS.MATCHED
          : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = balanced
          ? `Additional capture ${row.providerTransactionId} was refunded and its liability cleared.`
          : `Additional capture ${row.providerTransactionId} refund is settled but its ledger clearing does not match the capture.`;
      } else if (!liability.equals(captured) || !settled.isZero()) {
        status = RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = `Additional capture ${row.providerTransactionId} is missing a balanced unapplied customer funds liability.`;
      } else if (refundStatus === 'NEEDS_ATTENTION') {
        status = RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = `Additional capture ${row.providerTransactionId} refund needs attention; the liability remains open.`;
      } else {
        status = RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL;
        summary = `Additional capture ${row.providerTransactionId} holds unapplied customer funds awaiting refund.`;
      }
      return {
        runId,
        status,
        referenceType: 'PaymentCaptureEvidence',
        referenceId: row.id,
        expectedAmount: captured.toDecimalPlaces(2),
        actualAmount: (refundStatus === 'SETTLED' ? settled : liability).toDecimalPlaces(2),
        currency,
        summary,
        detailsJson: {
          captureEvidenceId: row.id,
          paymentAttemptId: row.paymentAttemptId,
          providerTransactionId: row.providerTransactionId,
          refundId: row.refund?.id ?? null,
          refundStatus,
          liabilityLedgerIds: liabilityTxs.map((tx) => tx.id),
          settlementLedgerIds: settlementTxs.map((tx) => tx.id),
        },
      } as Record<string, unknown> & { status: string };
    });
  }

  private async reconcilePayouts(runId: string) {
    const payouts = await this.prisma.payout.findMany({
      where: {
        status: {
          in: ['PAID', 'PROCESSING', 'RECONCILIATION_REVIEW'],
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });

    const ids = payouts.map((payout) => payout.id);
    const [ledgerByPayout, reversalsByPayout] = await Promise.all([
      this.loadLedgerByReference('PAYOUT_DISBURSED', 'Payout', ids),
      this.loadLedgerByReference('REVERSAL', 'Payout', ids),
    ]);
    const createdStatuses: ReconciliationItemStatus[] = [];
    const items: Record<string, unknown>[] = [];
    for (const payout of payouts) {
      const disbursements = ledgerByPayout.get(payout.id) ?? [];
      const reversals = reversalsByPayout.get(payout.id) ?? [];
      const net = this.sum(disbursements).minus(this.sum(reversals));
      const reversed = Boolean((payout as any).providerTransferReversedAt);
      const expected =
        payout.status === 'PAID' ||
        (payout.status === 'RECONCILIATION_REVIEW' && !reversed)
          ? this.money(payout.amount)
          : new Prisma.Decimal(0);
      const status =
        payout.status === 'PAID' && disbursements.length === 0
          ? RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
          : net.equals(expected)
            ? RECONCILIATION_ITEM_STATUS.MATCHED
            : RECONCILIATION_ITEM_STATUS.DISCREPANCY;

      createdStatuses.push(status);
      items.push({
        runId,
        status,
        referenceType: 'Payout',
        referenceId: payout.id,
        expectedAmount: expected.toDecimalPlaces(2),
        actualAmount: net.toDecimalPlaces(2),
        currency: payout.currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? reversals.length > 0
              ? `Payout ${payout.id} disbursements net of reversals match its status.`
              : `Payout ${payout.id} matched payout ledger disbursement.`
            : status === RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
              ? `Paid payout ${payout.id} has no ledger disbursement entry.`
              : `Payout ${payout.id} status and ledger disbursement are inconsistent.`,
        detailsJson: {
          payoutId: payout.id,
          payoutStatus: payout.status,
          transferReversed: reversed,
          ledgerTransactionIds: disbursements.map((tx) => tx.id),
          reversalTransactionIds: reversals.map((tx) => tx.id),
        },
      });
    }

    await this.writeItems(items);
    return this.buildSummary(createdStatuses);
  }

  private async reconcileBrandPositions(runId: string) {
    const wallets = (await this.prisma.ledgerAccount.findMany({
      where: { code: { startsWith: 'BRAND_WALLET:' } },
      select: { id: true, code: true, entityId: true, currency: true, currentBalance: true },
      orderBy: { code: 'asc' },
      take: 1000,
    })).filter((wallet) => wallet.code.startsWith('BRAND_WALLET:'));
    const brandIds = [
      ...new Set(
        wallets
          .map((wallet) => wallet.entityId ?? wallet.code.slice('BRAND_WALLET:'.length))
          .filter((id): id is string => /^[0-9a-f-]{36}$/i.test(String(id))),
      ),
    ];
    if (brandIds.length === 0) return [];
    const rows = await this.prisma.$queryRaw<
      Array<{
        brandId: string;
        currency: string;
        released: Prisma.Decimal;
        paidOut: Prisma.Decimal;
        chargebacks: Prisma.Decimal;
        manualNet: Prisma.Decimal;
      }>
    >(Prisma.sql`
      WITH brands AS (
        SELECT DISTINCT unnest(${brandIds}::uuid[]) AS id
      ), currencies AS (
        SELECT b.id AS "brandId", c.currency FROM brands b
        CROSS JOIN LATERAL (
          SELECT DISTINCT a.currency FROM "LedgerAccount" a
          WHERE a.code = 'BRAND_WALLET:' || b.id::text
        ) c
      )
      SELECT cur."brandId", cur.currency,
        (SELECT COALESCE(SUM(
            CASE WHEN h."firstReleasedAt" IS NOT NULL THEN h."firstReleaseNetAmount" ELSE 0 END +
            CASE WHEN h."secondReleasedAt" IS NOT NULL THEN h."secondReleaseNetAmount" ELSE 0 END), 0)
          FROM "EscrowHold" h
          WHERE h."brandId" = cur."brandId" AND h.currency = cur.currency
            AND h.status NOT IN ('REFUNDED', 'REFUND_PENDING') AND h."refundedAt" IS NULL)
        + (SELECT COALESCE(SUM(a."netBrandAmount"), 0)
          FROM "CustomOrderLedgerAllocation" a JOIN "CustomOrder" c ON c.id = a."customOrderId"
          WHERE c."brandId" = cur."brandId" AND a.currency = cur.currency
            AND a.status IN ('PAYOUT_ELIGIBLE', 'PAID_OUT')) AS released,
        (SELECT COALESCE(SUM(p.amount), 0) FROM "Payout" p
          WHERE p."brandId" = cur."brandId" AND p.currency = cur.currency
            AND (p.status = 'PAID' OR (p.status = 'RECONCILIATION_REVIEW' AND p."providerTransferReversedAt" IS NULL))) AS "paidOut",
        (SELECT COALESCE(SUM(a.amount), 0) FROM "BrandBalanceAdjustment" a
          WHERE a."brandId" = cur."brandId" AND a.currency = cur.currency
            AND a.status <> 'WAIVED' AND a.type = 'CHARGEBACK') AS chargebacks,
        (SELECT COALESCE(SUM(CASE
            WHEN a.type = 'MANUAL_CREDIT' THEN -a.amount
            WHEN a.type = 'MANUAL_DEBIT' THEN a.amount
            ELSE 0 END), 0) FROM "BrandBalanceAdjustment" a
          WHERE a."brandId" = cur."brandId" AND a.currency = cur.currency
            AND a.status <> 'WAIVED') AS "manualNet"
      FROM currencies cur
    `);
    const operational = new Map(
      rows.map((row) => [`${row.brandId}:${row.currency}`, row]),
    );
    return wallets.map((wallet) => {
      const brandId = wallet.entityId ?? wallet.code.slice('BRAND_WALLET:'.length);
      const row = operational.get(`${brandId}:${wallet.currency}`);
      const released = this.money(row?.released);
      const paidOut = this.money(row?.paidOut);
      const chargebacks = this.money(row?.chargebacks);
      const manualNet = this.money(row?.manualNet);
      const expected = released.minus(paidOut).minus(chargebacks);
      const actual = this.money(wallet.currentBalance);
      const status = expected.equals(actual)
        ? RECONCILIATION_ITEM_STATUS.MATCHED
        : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
      return {
        runId,
        status,
        referenceType: 'BrandPosition',
        referenceId: wallet.id,
        expectedAmount: expected.toDecimalPlaces(2),
        actualAmount: actual.toDecimalPlaces(2),
        currency: wallet.currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Brand wallet ${wallet.code} matches released earnings less payouts and chargebacks.`
            : `Brand wallet ${wallet.code} drifted from released earnings less payouts and chargebacks.`,
        detailsJson: {
          brandId,
          accountCode: wallet.code,
          released: released.toFixed(2),
          paidOut: paidOut.toFixed(2),
          chargebacks: chargebacks.toFixed(2),
          operationalOnlyManualAdjustments: manualNet.toFixed(2),
        },
      } as Record<string, unknown> & { status: string };
    });
  }

  private async reconcileLedgerIntegrity(runId: string) {
    const accounts = await this.prisma.ledgerAccount.findMany({
      include: {
        entries: {
          select: {
            direction: true,
            amount: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      take: 1000,
    });

    const createdStatuses: ReconciliationItemStatus[] = [];
    const items: Record<string, unknown>[] = [];
    for (const account of accounts) {
      const recalculated = account.entries.reduce(
        (sum, entry) =>
          sum.plus(
            this.getBalanceDelta(
              account.type,
              entry.direction,
              this.money(entry.amount),
            ),
          ),
        new Prisma.Decimal(0),
      );
      const actual = this.money(account.currentBalance);
      const recalculatedBalance = recalculated.toDecimalPlaces(2).toNumber();
      const actualAmount = actual.toDecimalPlaces(2).toNumber();
      const status = recalculated.equals(actual)
        ? RECONCILIATION_ITEM_STATUS.MATCHED
        : RECONCILIATION_ITEM_STATUS.DISCREPANCY;

      createdStatuses.push(status);
      items.push({
        runId,
        status,
        referenceType: 'LedgerAccount',
        referenceId: account.id,
        expectedAmount: new Prisma.Decimal(recalculatedBalance.toFixed(2)),
        actualAmount: new Prisma.Decimal(actualAmount.toFixed(2)),
        currency: account.currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Ledger account ${account.code} matches recalculated balance.`
            : `Ledger account ${account.code} drifted from recalculated balance.`,
        detailsJson: {
          accountCode: account.code,
          accountType: account.type,
          entryCount: account.entries.length,
        },
      });
    }

    const positionItems = await this.reconcileBrandPositions(runId);
    for (const item of positionItems) {
      createdStatuses.push(item.status as ReconciliationItemStatus);
      items.push(item);
    }

    await this.writeItems(items);
    return this.buildSummary(createdStatuses);
  }

  private async writeItems(items: Record<string, unknown>[]) {
    if (items.length === 0) return;
    await withSecurityWrite(this.prisma, async (tx) => (tx as any).reconciliationItem.createMany({ data: items }));
  }

  private buildSummary(statuses: ReconciliationItemStatus[]) {
    return {
      totalItems: statuses.length,
      matchedCount: statuses.filter(
        (status) => status === RECONCILIATION_ITEM_STATUS.MATCHED,
      ).length,
      unresolvedCount: statuses.filter(
        (status) =>
          status !== RECONCILIATION_ITEM_STATUS.MATCHED &&
          status !== RECONCILIATION_ITEM_STATUS.RESOLVED,
      ).length,
      discrepancyCount: statuses.filter(
        (status) => status === RECONCILIATION_ITEM_STATUS.DISCREPANCY,
      ).length,
      unmatchedCount: statuses.filter(
        (status) => status === RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL,
      ).length,
    };
  }

  private assertOwnership(
    assignedAdminId: string | null,
    actorId: string,
    actorRole: Role,
  ) {
    if (actorRole === Role.SuperAdmin) {
      return;
    }

    if (!assignedAdminId) {
      throw new ForbiddenException(
        'Reconciliation item must be claimed before it can be updated',
      );
    }

    if (assignedAdminId !== actorId) {
      throw new ForbiddenException(
        'Reconciliation item is assigned to another admin',
      );
    }
  }

  private getBalanceDelta(
    accountType: LedgerAccountType,
    direction: LedgerEntryDirection,
    amount: Prisma.Decimal,
  ) {
    const isDebitIncrease =
      accountType === LedgerAccountType.ASSET ||
      accountType === LedgerAccountType.EXPENSE;

    if (direction === LedgerEntryDirection.DEBIT) {
      return isDebitIncrease ? amount : amount.negated();
    }

    return isDebitIncrease ? amount.negated() : amount;
  }

  private money(value: unknown) {
    try {
      const amount = new Prisma.Decimal(String(value ?? 0));
      return amount.isFinite() ? amount : new Prisma.Decimal(0);
    } catch {
      return new Prisma.Decimal(0);
    }
  }

  private sum(rows: Array<{ totalAmount: Prisma.Decimal }>) {
    return rows.reduce(
      (total, row) => total.plus(this.money(row.totalAmount)),
      new Prisma.Decimal(0),
    );
  }
}
