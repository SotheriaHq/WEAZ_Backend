import { assessBuyerFeeClearing, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from 'src/payment/paystack-customer-fee';
import {
  withSecurityTransaction,
  withSecurityWrite,
} from 'src/auth/access/transactional-enforcement';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AdminAuditAction, Prisma, Role } from '@prisma/client';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { providerMinorToMajorDecimal } from 'src/common/utils/money.util';
import { providerFeeToPost } from 'src/payment/payment-capture-evidence';
import { PrismaService } from 'src/prisma/prisma.service';
import { disputeFrozenAllocationSql } from './brand-position-query';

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

const ITEM_STATUS_ORDER: ReconciliationItemStatus[] = [
  'MATCHED',
  'UNMATCHED_INTERNAL',
  'DISCREPANCY',
  'RESOLVED',
];

const STAGES: Record<ReconciliationScope, string[]> = {
  PAYMENTS: [
    'PAYMENT_ATTEMPTS',
    'LATE_CAPTURES',
    'ADDITIONAL_CAPTURES',
    'SUBSCRIPTION_CAPTURES',
  ],
  PAYOUTS: ['PAYOUTS'],
  LEDGER_INTEGRITY: ['LEDGER_ACCOUNTS', 'LEDGER_TRANSACTIONS', 'BRAND_POSITIONS'],
};

const PROGRESS_VERSION = 2;
const PAGE_SIZE = 200;
const INTERACTIVE_BUDGET_MS = 20_000;
const WORKER_BUDGET_MS = 45_000;
const LEASE_STALE_MS = 2 * 60_000;
const PAGE_STATEMENT_TIMEOUT = '15s';
const PAGE_TRANSACTION_TIMEOUT_MS = 20_000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PAYOUT_STATUSES_WITH_LEDGER_EFFECT = [
  'PROCESSING',
  'PAID',
  'FAILED',
  'RECONCILIATION_REVIEW',
] as const;

const SUBSCRIPTION_OPEN_LIABILITY_STATUSES = new Set([
  'COMPENSATION_REQUIRED',
  'REFUND_SUBMITTING',
  'REFUND_PROCESSING',
]);

type KeysetCursor = { t?: string; i: string };

type StageObservation = { startedAt: string; finishedAt: string; pages: number };

type RunProgress = {
  version: number;
  stageIndex: number;
  cursor: KeysetCursor | null;
  pages: number;
  scanned: Record<string, number>;
  // Older version-2 runs can still resume; their earlier observation windows are unknown.
  observations?: Record<string, StageObservation>;
  complete: boolean;
};

type ItemInput = {
  runId: string;
  itemKey: string;
  status: ReconciliationItemStatus;
  referenceType: string;
  referenceId: string | null;
  expectedAmount: Prisma.Decimal | null;
  actualAmount: Prisma.Decimal | null;
  currency: string | null;
  summary: string;
  detailsJson: Prisma.InputJsonValue;
};

type PageResult = {
  items: ItemInput[];
  scanned: number;
  nextCursor: KeysetCursor | null;
};

type RunContext = { id: string; scope: ReconciliationScope; cutoffAt: Date };

type PostingRow = {
  id: string;
  type: string;
  totalAmount: Prisma.Decimal;
  currency: string;
  referenceType: string | null;
  referenceId: string | null;
  metadata?: Prisma.JsonValue | null;
};

class RunLeaseLostError extends Error {
  constructor() {
    super('RECONCILIATION_RUN_LEASE_LOST');
  }
}

const ZERO = new Prisma.Decimal(0);

function money(value: unknown) {
  try {
    const amount = new Prisma.Decimal(String(value ?? 0));
    return amount.isFinite() ? amount : ZERO;
  } catch {
    return ZERO;
  }
}

function sumPostings(rows: Array<{ totalAmount: Prisma.Decimal }>) {
  return rows.reduce((total, row) => total.plus(money(row.totalAmount)), ZERO);
}

function upper(value: unknown) {
  return String(value ?? '').trim().toUpperCase();
}

function isUuid(value: unknown): value is string {
  return UUID_PATTERN.test(String(value ?? ''));
}

function encodeCursor(value: Record<string, string>) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined | null, keys: string[]) {
  const raw = String(cursor ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const out: Record<string, string> = {};
    for (const key of keys) {
      if (typeof parsed?.[key] !== 'string') throw new Error('invalid');
      out[key] = parsed[key];
    }
    if (!isUuid(out.i)) throw new Error('invalid');
    if (out.t && Number.isNaN(new Date(out.t).getTime())) {
      throw new Error('invalid');
    }
    return out;
  } catch {
    throw new BadRequestException('RECONCILIATION_CURSOR_INVALID');
  }
}

function createdKeyset(cursor: KeysetCursor | null, alias: string) {
  if (!cursor?.t) return Prisma.empty;
  const column = Prisma.raw(`${alias}."createdAt"`);
  const id = Prisma.raw(`${alias}.id`);
  return Prisma.sql`AND (${column}, ${id}) > (${cursor.t}::timestamp, ${cursor.i}::uuid)`;
}

function prismaKeyset(cursor: KeysetCursor | null) {
  if (!cursor?.t) return {};
  const createdAt = new Date(cursor.t);
  return {
    OR: [
      { createdAt: { gt: createdAt } },
      { createdAt, id: { gt: cursor.i } },
    ],
  };
}

function lastCursor(
  rows: Array<{ id: string; createdAt: Date }>,
): KeysetCursor | null {
  if (rows.length < PAGE_SIZE) return null;
  const last = rows[rows.length - 1];
  return { t: new Date(last.createdAt).toISOString(), i: last.id };
}

function groupByReference(rows: PostingRow[]) {
  const grouped = new Map<string, PostingRow[]>();
  for (const row of rows) {
    if (!row.referenceId) continue;
    const key = `${row.referenceType}:${row.type}:${row.referenceId}`;
    const list = grouped.get(key) ?? [];
    list.push(row);
    grouped.set(key, list);
  }
  return {
    get(referenceType: string, type: string, referenceId: string) {
      return grouped.get(`${referenceType}:${type}:${referenceId}`) ?? [];
    },
  };
}

function itemKey(referenceType: string, referenceId: string | null, currency: string | null) {
  return `${referenceType}:${referenceId ?? '-'}:${currency ?? '-'}`.slice(0, 200);
}

function exact(amount: Prisma.Decimal) {
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly monitoring?: MonitoringService,
  ) {}

  async createRun(params: {
    scope: ReconciliationScope;
    actorId?: string | null;
    filtersJson?: Prisma.InputJsonValue;
  }) {
    if (!STAGES[params.scope]) {
      throw new BadRequestException('Unsupported reconciliation scope');
    }
    const leaseToken = randomUUID();
    const now = new Date();
    const run = await withSecurityWrite(this.prisma, async (tx) =>
      tx.reconciliationRun.create({
        data: {
          scope: params.scope,
          status: RECONCILIATION_RUN_STATUS.RUNNING,
          startedById: params.actorId ?? null,
          filtersJson: params.filtersJson ?? Prisma.JsonNull,
          cutoffAt: now,
          heartbeatAt: now,
          leaseToken,
          progressJson: this.initialProgress() as Prisma.InputJsonValue,
        },
        select: { id: true },
      }),
    );
    await this.advance(run.id, leaseToken, INTERACTIVE_BUDGET_MS, true);
    return this.runView(run.id);
  }

  async resumeRun(runId: string) {
    const id = this.assertUuid(runId, 'Reconciliation run not found');
    const leaseToken = randomUUID();
    const stale = new Date(Date.now() - LEASE_STALE_MS);
    const claimed = await withSecurityWrite(this.prisma, async (tx) => {
      const run = await tx.reconciliationRun.findUnique({
        where: { id },
        select: { status: true, progressJson: true },
      });
      if (!run) throw new NotFoundException('Reconciliation run not found');
      if (!this.readProgress(run.progressJson)) {
        throw new ConflictException('RECONCILIATION_RUN_PREDATES_RESUMABLE_COVERAGE');
      }
      return tx.reconciliationRun.updateMany({
        where: {
          id,
          OR: [
            { status: RECONCILIATION_RUN_STATUS.FAILED },
            {
              status: RECONCILIATION_RUN_STATUS.RUNNING,
              OR: [{ leaseToken: null }, { heartbeatAt: { lt: stale } }],
            },
          ],
        },
        data: {
          status: RECONCILIATION_RUN_STATUS.RUNNING,
          leaseToken,
          heartbeatAt: new Date(),
          errorMessage: null,
          failedAt: null,
        },
      });
    });
    if (claimed.count !== 1) {
      throw new ConflictException('RECONCILIATION_RUN_NOT_RESUMABLE');
    }
    await this.advance(id, leaseToken, INTERACTIVE_BUDGET_MS, true);
    return this.runView(id);
  }

  async processDueRuns(budgetMs = WORKER_BUDGET_MS) {
    const stale = new Date(Date.now() - LEASE_STALE_MS);
    await this.prisma.reconciliationRun.updateMany({
      where: {
        status: RECONCILIATION_RUN_STATUS.RUNNING,
        progressJson: { equals: Prisma.DbNull },
        startedAt: { lt: stale },
      },
      data: {
        status: RECONCILIATION_RUN_STATUS.FAILED,
        failedAt: new Date(),
        leaseToken: null,
        errorMessage: 'LEGACY_RUN_INCOMPLETE',
      },
    });
    const candidate = await this.prisma.reconciliationRun.findFirst({
      where: {
        status: RECONCILIATION_RUN_STATUS.RUNNING,
        NOT: { progressJson: { equals: Prisma.DbNull } },
        OR: [{ leaseToken: null }, { heartbeatAt: { lt: stale } }],
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    if (!candidate) return { claimed: 0, completed: 0 };
    const leaseToken = randomUUID();
    const claimed = await this.prisma.reconciliationRun.updateMany({
      where: {
        id: candidate.id,
        status: RECONCILIATION_RUN_STATUS.RUNNING,
        OR: [{ leaseToken: null }, { heartbeatAt: { lt: stale } }],
      },
      data: { leaseToken, heartbeatAt: new Date() },
    });
    if (claimed.count !== 1) return { claimed: 0, completed: 0 };
    const done = await this.advance(candidate.id, leaseToken, budgetMs, false);
    return { claimed: 1, completed: done ? 1 : 0 };
  }

  async getRun(runId: string) {
    return this.runView(this.assertUuid(runId, 'Reconciliation run not found'));
  }

  async listRuns(params?: {
    scope?: ReconciliationScope;
    status?: ReconciliationRunStatus;
    take?: number;
    cursor?: string;
    paged?: boolean;
  }) {
    const take = Math.min(Math.max(params?.take ?? 20, 1), 100);
    const cursor = decodeCursor(params?.cursor, ['t', 'i']);
    const rows = await this.prisma.reconciliationRun.findMany({
      where: {
        AND: [
          params?.scope ? { scope: params.scope } : {},
          params?.status ? { status: params.status } : {},
          cursor
            ? {
                OR: [
                  { startedAt: { lt: new Date(cursor.t) } },
                  { startedAt: new Date(cursor.t), id: { lt: cursor.i } },
                ],
              }
            : {},
        ],
      },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      include: { _count: { select: { items: true } } },
    });
    const hasMore = rows.length > take;
    const page = (hasMore ? rows.slice(0, take) : rows).map((row) =>
      this.withCoverage(row),
    );
    if (!params?.paged && !params?.cursor) return page;
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor:
        hasMore && last
          ? encodeCursor({ t: new Date(last.startedAt).toISOString(), i: last.id })
          : null,
    };
  }

  async listItems(params: {
    runId?: string;
    status?: ReconciliationItemStatus;
    take?: number;
    cursor?: string;
    paged?: boolean;
  }) {
    if (params.runId && !isUuid(params.runId)) {
      throw new BadRequestException('Reconciliation run id is invalid');
    }
    const take = Math.min(Math.max(params.take ?? 50, 1), 200);
    const cursor = decodeCursor(params.cursor, ['s', 't', 'i']);
    let cursorFilter: Prisma.ReconciliationItemWhereInput = {};
    if (cursor) {
      const status = cursor.s as ReconciliationItemStatus;
      const index = ITEM_STATUS_ORDER.indexOf(status);
      if (index < 0) throw new BadRequestException('RECONCILIATION_CURSOR_INVALID');
      const createdAt = new Date(cursor.t);
      cursorFilter = {
        OR: [
          { status: { in: ITEM_STATUS_ORDER.slice(index + 1) } },
          { status, createdAt: { lt: createdAt } },
          { status, createdAt, id: { lt: cursor.i } },
        ],
      };
    }
    const rows = await this.prisma.reconciliationItem.findMany({
      where: {
        AND: [
          params.runId ? { runId: params.runId } : {},
          params.status ? { status: params.status } : {},
          cursorFilter,
        ],
      },
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    if (!params.paged && !params.cursor) return page;
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor:
        hasMore && last
          ? encodeCursor({
              s: last.status,
              t: new Date(last.createdAt).toISOString(),
              i: last.id,
            })
          : null,
    };
  }

  async claimItem(itemId: string, actorId: string, actorRole: Role, req?: Request) {
    const id = this.assertUuid(itemId, 'Reconciliation item not found');
    return withSecurityTransaction(this.prisma, async (tx) => {
      const item = await this.lockItem(tx, id);
      if (item.status === RECONCILIATION_ITEM_STATUS.RESOLVED) {
        throw new ConflictException('Reconciliation item is already resolved');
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
      const updated = await tx.reconciliationItem.update({
        where: { id },
        data: {
          assignedAdminId: actorId,
          assignedAt:
            item.assignedAdminId === actorId ? item.assignedAt : new Date(),
          releasedAt: null,
        },
      });
      await this.recordItemAudit(tx, req, actorId, 'ADMIN_FINANCE_RECONCILIATION_CLAIM', id, {
        previousState: { assignedAdminId: item.assignedAdminId },
        newState: { assignedAdminId: actorId },
      });
      return updated;
    });
  }

  async releaseItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    resolutionNote?: string,
    req?: Request,
  ) {
    const id = this.assertUuid(itemId, 'Reconciliation item not found');
    return withSecurityTransaction(this.prisma, async (tx) => {
      const item = await this.lockItem(tx, id);
      if (item.status === RECONCILIATION_ITEM_STATUS.RESOLVED) {
        throw new ConflictException('Reconciliation item is already resolved');
      }
      this.assertOwnership(item.assignedAdminId, actorId, actorRole);
      const updated = await tx.reconciliationItem.update({
        where: { id },
        data: {
          assignedAdminId: null,
          releasedAt: new Date(),
          resolutionNote: resolutionNote?.trim() || item.resolutionNote,
        },
      });
      await this.recordItemAudit(tx, req, actorId, 'ADMIN_FINANCE_RECONCILIATION_RELEASE', id, {
        previousState: { assignedAdminId: item.assignedAdminId },
        newState: { assignedAdminId: null, reason: resolutionNote ?? null },
      });
      return updated;
    });
  }

  async resolveItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    resolutionNote: string,
    req?: Request,
  ) {
    const id = this.assertUuid(itemId, 'Reconciliation item not found');
    const note = String(resolutionNote ?? '').trim();
    if (!note) throw new BadRequestException('A resolution note is required');
    return withSecurityTransaction(this.prisma, async (tx) => {
      const item = await this.lockItem(tx, id);
      if (item.status === RECONCILIATION_ITEM_STATUS.RESOLVED) {
        throw new ConflictException('Reconciliation item is already resolved');
      }
      if (item.referenceType === 'ReleasedBuyerFeeRecoveryReview') {
        throw new ConflictException('An approved and verified financial outcome is required before closing this review');
      }
      this.assertOwnership(item.assignedAdminId, actorId, actorRole);
      const updated = await tx.reconciliationItem.update({
        where: { id },
        data: {
          status: RECONCILIATION_ITEM_STATUS.RESOLVED,
          resolvedById: actorId,
          resolvedAt: new Date(),
          resolutionNote: note,
        },
      });
      await this.recordItemAudit(tx, req, actorId, 'ADMIN_FINANCE_RECONCILIATION_RESOLVE', id, {
        previousState: { status: item.status, assignedAdminId: item.assignedAdminId },
        newState: { status: RECONCILIATION_ITEM_STATUS.RESOLVED, resolutionNote: note },
      });
      return updated;
    });
  }

  private async lockItem(tx: Prisma.TransactionClient, id: string) {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        referenceType: string;
        assignedAdminId: string | null;
        assignedAt: Date | null;
        resolutionNote: string | null;
      }>
    >`SELECT id, status::text AS status, "referenceType", "assignedAdminId", "assignedAt", "resolutionNote"
      FROM "ReconciliationItem" WHERE id = ${id}::uuid FOR UPDATE`;
    const item = rows[0];
    if (!item) throw new NotFoundException('Reconciliation item not found');
    return item;
  }

  private async recordItemAudit(
    tx: Prisma.TransactionClient,
    req: Request | undefined,
    actorId: string,
    action: string,
    targetId: string,
    state: { previousState?: Record<string, unknown>; newState?: Record<string, unknown> },
  ) {
    await tx.adminAuditLog.create({
      data: {
        id: randomUUID(),
        actorUserId: actorId,
        action: action as AdminAuditAction,
        targetType: 'Finance',
        targetId,
        previousState: (state.previousState ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        newState: (state.newState ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        ipAddress: req?.socket?.remoteAddress ?? null,
        userAgent: (req?.headers?.['user-agent'] as string) ?? null,
      },
    });
  }

  private initialProgress(): RunProgress {
    return {
      version: PROGRESS_VERSION,
      stageIndex: 0,
      cursor: null,
      pages: 0,
      scanned: {},
      observations: {},
      complete: false,
    };
  }

  private readProgress(value: unknown): RunProgress | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const progress = value as RunProgress;
    if (progress.version !== PROGRESS_VERSION) return null;
    return progress;
  }

  private async advance(
    runId: string,
    leaseToken: string,
    budgetMs: number,
    rethrow: boolean,
  ): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    try {
      const run = await this.prisma.reconciliationRun.findUnique({
        where: { id: runId },
        select: { id: true, scope: true, cutoffAt: true, startedAt: true, progressJson: true },
      });
      if (!run) throw new NotFoundException('Reconciliation run not found');
      const context: RunContext = {
        id: run.id,
        scope: run.scope as ReconciliationScope,
        cutoffAt: run.cutoffAt ?? run.startedAt,
      };
      const stages = STAGES[context.scope];
      let progress = this.readProgress(run.progressJson) ?? this.initialProgress();
      while (progress.stageIndex < stages.length) {
        if (Date.now() >= deadline) {
          await this.releaseLease(runId, leaseToken);
          return false;
        }
        const stage = stages[progress.stageIndex];
        const startedAt = new Date().toISOString();
        const page = await this.readPage(stage, context, progress.cursor);
        const finishedAt = new Date().toISOString();
        const prior = progress.observations?.[stage];
        const observation = {
          startedAt: prior && prior.startedAt < startedAt ? prior.startedAt : startedAt,
          finishedAt: prior && prior.finishedAt > finishedAt ? prior.finishedAt : finishedAt,
          pages: (prior?.pages ?? 0) + 1,
        };
        const next: RunProgress = {
          ...progress,
          pages: progress.pages + 1,
          observations: { ...progress.observations, [stage]: observation },
          scanned: {
            ...progress.scanned,
            [stage]: (progress.scanned[stage] ?? 0) + page.scanned,
          },
          stageIndex: page.nextCursor ? progress.stageIndex : progress.stageIndex + 1,
          cursor: page.nextCursor,
        };
        await this.commitPage(runId, leaseToken, next, page.items);
        progress = next;
      }
      const summary = await this.complete(runId, leaseToken, progress, context);
      this.alertOnOutcome(context, summary);
      return true;
    } catch (error) {
      if (error instanceof RunLeaseLostError) return false;
      await this.fail(runId, leaseToken, error);
      this.monitoring?.emitAlert({
        category: 'PAYMENT',
        severity: 'error',
        event: 'finance_reconciliation_run_failed',
        title: 'Reconciliation run failed',
        message:
          'A reconciliation run stopped before completing its coverage; resume it from admin finance.',
        entityType: 'ReconciliationRun',
        entityId: runId,
        metadata: {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        },
      });
      if (rethrow) throw error;
      this.logger.warn(
        `Reconciliation run ${runId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async commitPage(
    runId: string,
    leaseToken: string,
    progress: RunProgress,
    items: ItemInput[],
  ) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const fenced = await tx.reconciliationRun.updateMany({
        where: { id: runId, leaseToken, status: RECONCILIATION_RUN_STATUS.RUNNING },
        data: {
          progressJson: progress as unknown as Prisma.InputJsonValue,
          heartbeatAt: new Date(),
        },
      });
      if (fenced.count !== 1) throw new RunLeaseLostError();
      if (items.length > 0) {
        await tx.reconciliationItem.createMany({
          data: items as unknown as Prisma.ReconciliationItemCreateManyInput[],
          skipDuplicates: true,
        });
      }
    });
  }

  private alertOnOutcome(
    context: RunContext,
    summary: {
      discrepancyCount: number;
      unmatchedCount: number;
      unresolvedCount: number;
    },
  ): void {
    if (summary.discrepancyCount === 0 && summary.unmatchedCount === 0) return;
    this.monitoring?.emitAlert({
      category: 'PAYMENT',
      severity: 'critical',
      event: 'finance_reconciliation_discrepancy',
      title: 'Reconciliation found financial discrepancies',
      message: `Reconciliation ${context.scope} found ${summary.discrepancyCount} discrepancies and ${summary.unmatchedCount} unmatched records needing investigation.`,
      entityType: 'ReconciliationRun',
      entityId: context.id,
      metadata: {
        scope: context.scope,
        discrepancyCount: summary.discrepancyCount,
        unmatchedCount: summary.unmatchedCount,
        unresolvedCount: summary.unresolvedCount,
      },
    });
  }

  private async complete(
    runId: string,
    leaseToken: string,
    progress: RunProgress,
    context: RunContext,
  ) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      const grouped = await tx.reconciliationItem.groupBy({
        by: ['status'],
        where: { runId },
        _count: { _all: true },
      });
      const count = (status: string) =>
        grouped.find((row) => row.status === status)?._count._all ?? 0;
      const totalItems = grouped.reduce((total, row) => total + row._count._all, 0);
      const summary = {
        totalItems,
        matchedCount: count(RECONCILIATION_ITEM_STATUS.MATCHED),
        unresolvedCount:
          totalItems -
          count(RECONCILIATION_ITEM_STATUS.MATCHED) -
          count(RECONCILIATION_ITEM_STATUS.RESOLVED),
        discrepancyCount: count(RECONCILIATION_ITEM_STATUS.DISCREPANCY),
        unmatchedCount: count(RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL),
        coverage: {
          complete: true,
          ...this.observationCoverage(progress),
          cutoffAt: context.cutoffAt.toISOString(),
          stages: STAGES[context.scope],
          scanned: progress.scanned,
          pages: progress.pages,
        },
      };
      const done = await tx.reconciliationRun.updateMany({
        where: { id: runId, leaseToken, status: RECONCILIATION_RUN_STATUS.RUNNING },
        data: {
          status: RECONCILIATION_RUN_STATUS.COMPLETED,
          summaryJson: summary as Prisma.InputJsonValue,
          progressJson: { ...progress, complete: true } as unknown as Prisma.InputJsonValue,
          completedAt: new Date(),
          leaseToken: null,
          heartbeatAt: new Date(),
        },
      });
      if (done.count !== 1) throw new RunLeaseLostError();
      return summary;
    });
  }

  private async releaseLease(runId: string, leaseToken: string) {
    await withSecurityWrite(this.prisma, async (tx) =>
      tx.reconciliationRun.updateMany({
        where: { id: runId, leaseToken, status: RECONCILIATION_RUN_STATUS.RUNNING },
        data: { leaseToken: null, heartbeatAt: new Date() },
      }),
    );
  }

  private async fail(runId: string, leaseToken: string, error: unknown) {
    try {
      await withSecurityWrite(this.prisma, async (tx) =>
        tx.reconciliationRun.updateMany({
          where: { id: runId, leaseToken },
          data: {
            status: RECONCILIATION_RUN_STATUS.FAILED,
            errorMessage: String(
              error instanceof Error ? error.message : error,
            ).slice(0, 500),
            failedAt: new Date(),
            leaseToken: null,
          },
        }),
      );
    } catch (persistError) {
      this.logger.error(
        `Reconciliation run ${runId} failure could not be recorded: ${
          persistError instanceof Error ? persistError.message : String(persistError)
        }`,
      );
    }
  }

  private async runView(runId: string) {
    const run = await this.prisma.reconciliationRun.findUnique({
      where: { id: runId },
      include: {
        _count: { select: { items: true } },
        items: {
          take: 50,
          orderBy: [{ status: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
        },
      },
    });
    if (!run) throw new NotFoundException('Reconciliation run not found');
    return this.withCoverage(run);
  }

  private observationCoverage(progress: RunProgress | null) {
    const observations = progress?.observations ?? {};
    const observedPageCount = Object.values(observations).reduce((sum, stage) => sum + stage.pages, 0);
    const fullyTracked = progress !== null && observedPageCount === progress.pages;
    return {
      consistency: progress ? 'ROLLING_PAGE_SNAPSHOTS' as const : 'UNTRACKED' as const,
      pointInTime: false as const,
      cutoffMeaning: fullyTracked ? 'PRIMARY_RECORD_CREATION_BOUND' as const : 'LEGACY_OR_PARTIALLY_TRACKED' as const,
      observationWindowsTrackedForAllPages: fullyTracked,
      observations,
    };
  }

  private withCoverage<T extends { progressJson?: unknown; leaseToken?: string | null }>(
    run: T,
  ) {
    const progress = this.readProgress(run.progressJson);
    const { leaseToken: _lease, ...rest } = run;
    return {
      ...rest,
      coverage: progress
        ? {
            tracked: true,
            complete: progress.complete,
            ...this.observationCoverage(progress),
            stageIndex: progress.stageIndex,
            pages: progress.pages,
            scanned: progress.scanned,
          }
        : { tracked: false, complete: false, ...this.observationCoverage(null) },
    };
  }

  private async readPage(
    stage: string,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        await tx.$executeRawUnsafe(
          `SET LOCAL statement_timeout = '${PAGE_STATEMENT_TIMEOUT}'`,
        );
        switch (stage) {
          case 'PAYMENT_ATTEMPTS':
            return this.pagePaymentAttempts(tx, run, cursor);
          case 'LATE_CAPTURES':
            return this.pageLateCaptures(tx, run, cursor);
          case 'ADDITIONAL_CAPTURES':
            return this.pageAdditionalCaptures(tx, run, cursor);
          case 'SUBSCRIPTION_CAPTURES':
            return this.pageSubscriptionCaptures(tx, run, cursor);
          case 'PAYOUTS':
            return this.pagePayouts(tx, run, cursor);
          case 'LEDGER_ACCOUNTS':
            return this.pageLedgerAccounts(tx, run, cursor);
          case 'LEDGER_TRANSACTIONS':
            return this.pageLedgerTransactions(tx, run, cursor);
          case 'BRAND_POSITIONS':
            return this.pageBrandPositions(tx, run, cursor);
          default:
            throw new Error(`Unknown reconciliation stage ${stage}`);
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: PAGE_TRANSACTION_TIMEOUT_MS,
        maxWait: 5_000,
      },
    );
  }

  private loadPostings(
    tx: Prisma.TransactionClient,
    filters: Array<{ type: string; referenceType: string; ids: string[] }>,
    withMetadata = false,
  ): Promise<PostingRow[]> {
    const clauses = filters
      .map((filter) => ({ ...filter, ids: [...new Set(filter.ids.filter(isUuid))] }))
      .filter((filter) => filter.ids.length > 0)
      .map((filter) => ({
        type: filter.type as Prisma.EnumLedgerTransactionTypeFilter['equals'],
        referenceType: filter.referenceType,
        referenceId: { in: filter.ids },
      }));
    if (clauses.length === 0) return Promise.resolve([]);
    return tx.ledgerTransaction.findMany({
      where: { OR: clauses },
      select: {
        id: true,
        type: true,
        totalAmount: true,
        currency: true,
        referenceType: true,
        referenceId: true,
        metadata: withMetadata,
      },
    }) as Promise<PostingRow[]>;
  }

  private async pagePaymentAttempts(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const attempts = await tx.$queryRaw<
      Array<{
        id: string;
        reference: string;
        subjectType: string;
        provider: string;
        amount: Prisma.Decimal;
        currency: string;
        settlementAmount: Prisma.Decimal | null;
        settlementCurrency: string | null;
        orderIds: string[] | null;
        customOrderId: string | null;
        checkoutSessionId: string | null;
        paystackMerchantId: string | null;
        createdAt: Date;
        verifiedFeesMinor: string | null;
        webhookFeesMinor: string | null;
        verifiedAmount: string | null;
        verifiedCurrency: string | null;
        buyerFeePolicy: string | null;
        buyerFeeNetMinor: string | null;
        buyerFeeGrossMinor: string | null;
        buyerFeeActualMinor: string | null;
        sessionStatus: string | null;
      }>
    >(Prisma.sql`
      SELECT a.id, a.reference, a."subjectType"::text AS "subjectType", a.provider,
        a.amount, a.currency, a."settlementAmount", a."settlementCurrency",
        a."orderIds", a."customOrderId", a."checkoutSessionId", a."paystackMerchantId", a."createdAt",
        a."responseSnapshot"->>'providerVerificationFeesMinor' AS "verifiedFeesMinor",
        a."responseSnapshot"->>'providerWebhookFeesMinor' AS "webhookFeesMinor",
        a."responseSnapshot"->>'providerVerificationAmount' AS "verifiedAmount",
        a."responseSnapshot"->>'providerVerificationCurrency' AS "verifiedCurrency",
        a."requestSnapshot"->>'customerFeePolicy' AS "buyerFeePolicy",
        a."responseSnapshot"->'providerCustomerFeeBreakdown'->>'orderNetMinor' AS "buyerFeeNetMinor",
        a."responseSnapshot"->'providerCustomerFeeBreakdown'->>'grossMinor' AS "buyerFeeGrossMinor",
        a."responseSnapshot"->'providerCustomerFeeBreakdown'->>'feeMinor' AS "buyerFeeActualMinor",
        s.status::text AS "sessionStatus"
      FROM "PaymentAttempt" a
      LEFT JOIN "CheckoutSession" s ON s.id = a."checkoutSessionId"
      WHERE a.status = 'PAID' AND a."createdAt" <= ${run.cutoffAt.toISOString()}::timestamp
        ${createdKeyset(cursor, 'a')}
      ORDER BY a."createdAt", a.id
      LIMIT ${PAGE_SIZE}
    `);
    if (attempts.length === 0) return { items: [], scanned: 0, nextCursor: null };

    const unifiedSessions = attempts
      .filter((attempt) => attempt.subjectType === 'UNIFIED_CHECKOUT' && attempt.checkoutSessionId)
      .map((attempt) => attempt.checkoutSessionId!);
    const committedLines = unifiedSessions.length
      ? await tx.checkoutSessionLine.findMany({
          where: {
            checkoutSessionId: { in: unifiedSessions },
            customOrderId: { not: null },
            status: 'COMMITTED',
          },
          select: { checkoutSessionId: true, customOrderId: true },
        })
      : [];
    const customBySession = new Map<string, string[]>();
    for (const line of committedLines) {
      const list = customBySession.get(line.checkoutSessionId) ?? [];
      list.push(line.customOrderId!);
      customBySession.set(line.checkoutSessionId, list);
    }

    const plan = attempts.map((attempt) => {
      const customOnly =
        attempt.subjectType === 'CUSTOM_ORDER' && Boolean(attempt.customOrderId);
      const orderIds = customOnly
        ? []
        : [...new Set((attempt.orderIds ?? []).filter(isUuid))];
      const customIds = customOnly
        ? [attempt.customOrderId!]
        : attempt.subjectType === 'UNIFIED_CHECKOUT' && attempt.checkoutSessionId
          ? [...new Set(customBySession.get(attempt.checkoutSessionId) ?? [])]
          : [];
      return { attempt, orderIds, customIds };
    });

    const postings = groupByReference(
      await this.loadPostings(tx, [
        { type: 'PAYMENT_RECEIVED', referenceType: 'Order', ids: plan.flatMap((p) => p.orderIds) },
        { type: 'PAYMENT_RECEIVED', referenceType: 'CustomOrder', ids: plan.flatMap((p) => p.customIds) },
        { type: 'PROVIDER_FEE', referenceType: 'PaymentAttempt', ids: attempts.map((a) => a.id) },
        { type: 'PAYMENT_RECEIVED', referenceType: 'PaymentAttempt', ids: attempts.filter(a=>a.buyerFeePolicy===PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY).map(a=>a.id) },
      ], true),
    );

    const items = plan.map(({ attempt, orderIds, customIds }): ItemInput => {
      const seen = new Set<string>();
      const receipts = [
        ...orderIds.flatMap((id) => postings.get('Order', 'PAYMENT_RECEIVED', id)),
        ...customIds.flatMap((id) => postings.get('CustomOrder', 'PAYMENT_RECEIVED', id)),
      ].filter((row) => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        return true;
      });
      const expected = money(attempt.settlementAmount ?? attempt.amount);
      const expectedCurrency = upper(attempt.settlementCurrency || attempt.currency);
      const sameCurrency = receipts.filter((row) => upper(row.currency) === expectedCurrency);
      const foreign = receipts.filter((row) => upper(row.currency) !== expectedCurrency);
      const actual = sumPostings(sameCurrency);
      const finalizing =
        attempt.subjectType === 'UNIFIED_CHECKOUT' && attempt.sessionStatus === 'PAID';
      const issues: string[] = [];
      if (foreign.length > 0) issues.push('RECEIPT_CURRENCY_MISMATCH');
      if (receipts.length === 0 && !finalizing) issues.push('RECEIPT_MISSING');
      if (receipts.length > 0 && !actual.equals(expected)) issues.push('RECEIPT_AMOUNT_MISMATCH');

      const feeEvidence = attempt.verifiedFeesMinor ?? attempt.webhookFeesMinor;
      const expectedFee = providerFeeToPost({
        provider: attempt.provider,
        feesMinor: feeEvidence,
        captureAmount: attempt.verifiedAmount ?? attempt.amount,
        captureCurrency: attempt.verifiedCurrency ?? attempt.currency,
      });
      const feePostings = postings.get('PaymentAttempt', 'PROVIDER_FEE', attempt.id);
      let feeStatus = 'NOT_APPLICABLE';
      let expectedFeeAmount: string | null = null;
      if (expectedFee) {
        const feeAmount = providerMinorToMajorDecimal(
          expectedFee.feeMinor.toString(),
          expectedFee.currency,
        );
        expectedFeeAmount = feeAmount.toFixed(2);
        if (feePostings.length === 0) {
          feeStatus = 'MISSING';
          issues.push('PROVIDER_FEE_MISSING');
        } else if (
          !sumPostings(feePostings).equals(feeAmount) ||
          feePostings.some((row) => upper(row.currency) !== expectedFee.currency)
        ) {
          feeStatus = 'MISMATCH';
          issues.push('PROVIDER_FEE_MISMATCH');
        } else {
          feeStatus = 'POSTED';
        }
      } else if (feePostings.length > 0) {
        feeStatus = 'POSTED_WITHOUT_EVIDENCE';
      } else if (upper(attempt.provider) === 'PAYSTACK') {
        feeStatus = 'UNKNOWN';
      }

      const buyerFeeCollected = postings.get('PaymentAttempt', 'PAYMENT_RECEIVED', attempt.id);
      const buyerFeeClearingStatus = assessBuyerFeeClearing({policy:attempt.buyerFeePolicy,netMinor:attempt.buyerFeeNetMinor,grossMinor:attempt.buyerFeeGrossMinor,feeMinor:attempt.buyerFeeActualMinor,expectedNetMinor:Math.round(Number(attempt.amount)*100),currency:attempt.currency,collected:buyerFeeCollected,retained:feePostings});
      if (buyerFeeClearingStatus === 'PROOF_MISMATCH') issues.push('BUYER_FEE_PROOF_MISMATCH');
      if (buyerFeeClearingStatus === 'CLEARING_MISMATCH') issues.push('BUYER_FEE_CLEARING_MISMATCH');
      const status: ReconciliationItemStatus = issues.length
        ? RECONCILIATION_ITEM_STATUS.DISCREPANCY
        : receipts.length === 0
          ? RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
          : RECONCILIATION_ITEM_STATUS.MATCHED;
      const summary =
        status === RECONCILIATION_ITEM_STATUS.MATCHED
          ? `Payment attempt ${attempt.reference} matched ledger receipts.`
          : status === RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
            ? `Payment attempt ${attempt.reference} is still finalizing; no ledger receipt yet.`
            : `Payment attempt ${attempt.reference} does not reconcile: ${issues.join(', ')}.`;
      return {
        runId: run.id,
        itemKey: itemKey('PaymentAttempt', attempt.id, expectedCurrency),
        status,
        referenceType: 'PaymentAttempt',
        referenceId: attempt.id,
        expectedAmount: exact(expected),
        actualAmount: exact(actual),
        currency: expectedCurrency,
        summary,
        detailsJson: {
          paymentAttemptId: attempt.id,
          paymentReference: attempt.reference,
          subjectType: attempt.subjectType,
          paystackMerchantId: attempt.paystackMerchantId,
          orderIds,
          customOrderIds: customIds,
          checkoutSessionStatus: attempt.sessionStatus,
          ledgerTransactionIds: receipts.map((row) => row.id),
          foreignCurrencyLedgerTransactionIds: foreign.map((row) => row.id),
          issues,
          fee: {
            status: feeStatus,
            expected: expectedFeeAmount,
            posted: feePostings.length ? sumPostings(feePostings).toFixed(2) : null,
            ledgerTransactionIds: feePostings.map((row) => row.id),
            buyerFeeClearingStatus,
            buyerFeeCollectionIds: buyerFeeCollected.map((row) => row.id),
          },
        },
      };
    });
    return { items, scanned: attempts.length, nextCursor: lastCursor(attempts) };
  }

  private async pageLateCaptures(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const recoveries = await tx.lateCaptureRecovery.findMany({
      where: {
        AND: [
          { status: { not: 'RECONCILED_PAID' } },
          { createdAt: { lte: run.cutoffAt } },
          prismaKeyset(cursor),
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE,
      select: {
        id: true,
        paymentAttemptId: true,
        paymentReference: true,
        status: true,
        captureAmount: true,
        captureCurrency: true,
        providerRefundId: true,
        createdAt: true,
      },
    });
    if (recoveries.length === 0) return { items: [], scanned: 0, nextCursor: null };
    const ids = recoveries.map((row) => row.id);
    const postings = groupByReference(
      await this.loadPostings(tx, [
        { type: 'PAYMENT_RECEIVED', referenceType: 'LateCaptureRecovery', ids },
        { type: 'REFUND_ISSUED', referenceType: 'LateCaptureRecovery', ids },
      ]),
    );
    const items = recoveries.map((recovery): ItemInput => {
      const currency = upper(recovery.captureCurrency);
      const received = postings.get('LateCaptureRecovery', 'PAYMENT_RECEIVED', recovery.id);
      const refunds = postings.get('LateCaptureRecovery', 'REFUND_ISSUED', recovery.id);
      const expected = money(recovery.captureAmount);
      const currencyIssue = [...received, ...refunds].some(
        (row) => upper(row.currency) !== currency,
      );
      const receivedAmount = sumPostings(received);
      const refundedAmount = sumPostings(refunds);
      let status: ReconciliationItemStatus;
      let summary: string;
      let actual: Prisma.Decimal;
      if (recovery.status === 'REFUNDED') {
        actual = refundedAmount;
        const balanced =
          !currencyIssue &&
          receivedAmount.equals(expected) &&
          refundedAmount.equals(expected);
        status = balanced
          ? RECONCILIATION_ITEM_STATUS.MATCHED
          : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = balanced
          ? `Late capture ${recovery.paymentReference} unapplied funds and refund settled cleanly.`
          : `Late capture ${recovery.paymentReference} refund ledger entries do not match captured amount.`;
      } else {
        actual = receivedAmount;
        const missingLiability = !receivedAmount.equals(expected) || currencyIssue;
        const unexpectedRefund = !refundedAmount.isZero();
        const attention =
          recovery.status === 'REFUND_AMBIGUOUS' ||
          recovery.status === 'REFUND_FAILED' ||
          missingLiability ||
          unexpectedRefund;
        status = attention
          ? RECONCILIATION_ITEM_STATUS.DISCREPANCY
          : RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL;
        summary = missingLiability
          ? `Late capture ${recovery.paymentReference} (${recovery.status}) is missing balanced unapplied customer funds liability entry.`
          : unexpectedRefund
            ? `Late capture ${recovery.paymentReference} (${recovery.status}) has refund postings before the refund settled.`
            : `Late capture ${recovery.paymentReference} (${recovery.status}) holds unapplied customer funds awaiting refund or reconciliation.`;
      }
      return {
        runId: run.id,
        itemKey: itemKey('LateCaptureRecovery', recovery.id, currency),
        status,
        referenceType: 'LateCaptureRecovery',
        referenceId: recovery.id,
        expectedAmount: exact(expected),
        actualAmount: exact(actual),
        currency,
        summary,
        detailsJson: {
          recoveryId: recovery.id,
          paymentAttemptId: recovery.paymentAttemptId,
          paymentReference: recovery.paymentReference,
          recoveryStatus: recovery.status,
          providerRefundId: recovery.providerRefundId ?? null,
          receivedLedgerIds: received.map((row) => row.id),
          refundLedgerIds: refunds.map((row) => row.id),
          currencyMismatch: currencyIssue,
        },
      };
    });
    return { items, scanned: recoveries.length, nextCursor: lastCursor(recoveries) };
  }

  private async pageAdditionalCaptures(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const evidence = await tx.paymentCaptureEvidence.findMany({
      where: {
        AND: [
          { disposition: 'EXCESS_REVIEW' },
          { createdAt: { lte: run.cutoffAt } },
          prismaKeyset(cursor),
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE,
      select: {
        id: true,
        paymentAttemptId: true,
        providerTransactionId: true,
        paystackMerchantId: true,
        currency: true,
        amountMinor: true,
        createdAt: true,
        refund: { select: { id: true, status: true } },
      },
    });
    if (evidence.length === 0) return { items: [], scanned: 0, nextCursor: null };
    const ids = evidence.map((row) => row.id);
    const postings = groupByReference(
      await this.loadPostings(tx, [
        { type: 'PAYMENT_RECEIVED', referenceType: 'PaymentCaptureEvidence', ids },
        { type: 'REFUND_ISSUED', referenceType: 'PaymentCaptureEvidence', ids },
      ]),
    );
    const items = evidence.map((row): ItemInput => {
      const currency = upper(row.currency || 'NGN');
      const captured = providerMinorToMajorDecimal(String(row.amountMinor), currency);
      const liabilityTxs = postings.get('PaymentCaptureEvidence', 'PAYMENT_RECEIVED', row.id);
      const settlementTxs = postings.get('PaymentCaptureEvidence', 'REFUND_ISSUED', row.id);
      const currencyIssue = [...liabilityTxs, ...settlementTxs].some(
        (posting) => upper(posting.currency) !== currency,
      );
      const liability = sumPostings(liabilityTxs);
      const settled = sumPostings(settlementTxs);
      const refundStatus = row.refund?.status ?? null;
      let status: ReconciliationItemStatus;
      let summary: string;
      if (refundStatus === 'SETTLED') {
        const balanced = !currencyIssue && liability.equals(captured) && settled.equals(captured);
        status = balanced
          ? RECONCILIATION_ITEM_STATUS.MATCHED
          : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
        summary = balanced
          ? `Additional capture ${row.providerTransactionId} was refunded and its liability cleared.`
          : `Additional capture ${row.providerTransactionId} refund is settled but its ledger clearing does not match the capture.`;
      } else if (currencyIssue || !liability.equals(captured) || !settled.isZero()) {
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
        runId: run.id,
        itemKey: itemKey('PaymentCaptureEvidence', row.id, currency),
        status,
        referenceType: 'PaymentCaptureEvidence',
        referenceId: row.id,
        expectedAmount: exact(captured),
        actualAmount: exact(refundStatus === 'SETTLED' ? settled : liability),
        currency,
        summary,
        detailsJson: {
          captureEvidenceId: row.id,
          paymentAttemptId: row.paymentAttemptId,
          providerTransactionId: row.providerTransactionId,
          paystackMerchantId: row.paystackMerchantId,
          refundId: row.refund?.id ?? null,
          refundStatus,
          liabilityLedgerIds: liabilityTxs.map((posting) => posting.id),
          settlementLedgerIds: settlementTxs.map((posting) => posting.id),
          currencyMismatch: currencyIssue,
        },
      };
    });
    return { items, scanned: evidence.length, nextCursor: lastCursor(evidence) };
  }

  private async pageSubscriptionCaptures(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const captures = await tx.brandSubscriptionPaymentCapture.findMany({
      where: { AND: [{ createdAt: { lte: run.cutoffAt } }, prismaKeyset(cursor)] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE,
      select: {
        id: true,
        reference: true,
        amount: true,
        currency: true,
        status: true,
        paystackMerchantId: true,
        providerRefundId: true,
        createdAt: true,
        invoice: { select: { id: true, status: true } },
      },
    });
    if (captures.length === 0) return { items: [], scanned: 0, nextCursor: null };
    const ids = captures.map((row) => row.id);
    const postings = groupByReference(
      await this.loadPostings(
        tx,
        [
          { type: 'PAYMENT_RECEIVED', referenceType: 'BrandSubscriptionPaymentCapture', ids },
          { type: 'REFUND_ISSUED', referenceType: 'BrandSubscriptionPaymentCapture', ids },
        ],
        true,
      ),
    );
    const items: ItemInput[] = [];
    for (const capture of captures) {
      const amount = money(capture.amount);
      if (!amount.greaterThan(0)) continue;
      const currency = upper(capture.currency);
      const received = postings.get('BrandSubscriptionPaymentCapture', 'PAYMENT_RECEIVED', capture.id);
      const refunded = postings.get('BrandSubscriptionPaymentCapture', 'REFUND_ISSUED', capture.id);
      const bucket = received
        .map((row) => (row.metadata as Record<string, unknown> | null)?.accountingBucket)
        .find(Boolean) as string | undefined;
      const issues: string[] = [];
      if ([...received, ...refunded].some((row) => upper(row.currency) !== currency)) {
        issues.push('CURRENCY_MISMATCH');
      }
      if (received.length === 0) issues.push('RECEIPT_MISSING');
      else if (!sumPostings(received).equals(amount)) issues.push('RECEIPT_AMOUNT_MISMATCH');
      if (capture.status === 'APPLIED') {
        if (bucket && bucket !== 'SUBSCRIPTION_REVENUE') issues.push('REVENUE_BUCKET_MISMATCH');
        if (capture.invoice?.status !== 'PAID') issues.push('ENTITLEMENT_NOT_PAID');
      } else if (SUBSCRIPTION_OPEN_LIABILITY_STATUSES.has(capture.status)) {
        if (bucket && bucket !== 'UNAPPLIED_CUSTOMER_FUNDS') issues.push('LIABILITY_BUCKET_MISMATCH');
      }
      if (capture.status === 'REFUNDED') {
        if (!sumPostings(refunded).equals(amount)) issues.push('REFUND_POSTING_MISMATCH');
      } else if (refunded.length > 0) {
        issues.push('UNEXPECTED_REFUND_POSTING');
      }
      const status: ReconciliationItemStatus = issues.length
        ? RECONCILIATION_ITEM_STATUS.DISCREPANCY
        : SUBSCRIPTION_OPEN_LIABILITY_STATUSES.has(capture.status)
          ? RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
          : RECONCILIATION_ITEM_STATUS.MATCHED;
      items.push({
        runId: run.id,
        itemKey: itemKey('BrandSubscriptionPaymentCapture', capture.id, currency),
        status,
        referenceType: 'BrandSubscriptionPaymentCapture',
        referenceId: capture.id,
        expectedAmount: exact(amount),
        actualAmount: exact(
          capture.status === 'REFUNDED' ? sumPostings(refunded) : sumPostings(received),
        ),
        currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Subscription capture ${capture.reference} matches its ledger postings and entitlement.`
            : status === RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
              ? `Subscription capture ${capture.reference} (${capture.status}) holds unapplied customer funds awaiting refund.`
              : `Subscription capture ${capture.reference} does not reconcile: ${issues.join(', ')}.`,
        detailsJson: {
          captureId: capture.id,
          paymentReference: capture.reference,
          captureStatus: capture.status,
          invoiceId: capture.invoice?.id ?? null,
          invoiceStatus: capture.invoice?.status ?? null,
          paystackMerchantId: capture.paystackMerchantId,
          providerRefundId: capture.providerRefundId,
          accountingBucket: bucket ?? null,
          receivedLedgerIds: received.map((row) => row.id),
          refundLedgerIds: refunded.map((row) => row.id),
          fee: { status: 'NOT_RECORDED' },
          issues,
        },
      });
    }
    return { items, scanned: captures.length, nextCursor: lastCursor(captures) };
  }

  private async pagePayouts(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const payouts = await tx.payout.findMany({
      where: {
        AND: [
          { status: { in: [...PAYOUT_STATUSES_WITH_LEDGER_EFFECT] } },
          { createdAt: { lte: run.cutoffAt } },
          prismaKeyset(cursor),
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: PAGE_SIZE,
      select: {
        id: true,
        brandId: true,
        status: true,
        amount: true,
        currency: true,
        providerTransferReversedAt: true,
        createdAt: true,
      },
    });
    if (payouts.length === 0) return { items: [], scanned: 0, nextCursor: null };
    const ids = payouts.map((row) => row.id);
    const postings = groupByReference(
      await this.loadPostings(tx, [
        { type: 'PAYOUT_DISBURSED', referenceType: 'Payout', ids },
        { type: 'REVERSAL', referenceType: 'Payout', ids },
      ]),
    );
    const items: ItemInput[] = [];
    for (const payout of payouts) {
      const currency = upper(payout.currency);
      const disbursements = postings.get('Payout', 'PAYOUT_DISBURSED', payout.id);
      const reversals = postings.get('Payout', 'REVERSAL', payout.id);
      if (
        (payout.status === 'FAILED' || payout.status === 'PROCESSING') &&
        disbursements.length === 0 &&
        reversals.length === 0
      ) {
        continue;
      }
      const currencyIssue = [...disbursements, ...reversals].some(
        (row) => upper(row.currency) !== currency,
      );
      const net = sumPostings(disbursements).minus(sumPostings(reversals));
      const reversed = Boolean(payout.providerTransferReversedAt);
      const expected =
        payout.status === 'PAID' ||
        (payout.status === 'RECONCILIATION_REVIEW' && !reversed)
          ? money(payout.amount)
          : ZERO;
      const status: ReconciliationItemStatus =
        payout.status === 'PAID' && disbursements.length === 0
          ? RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL
          : !currencyIssue && net.equals(expected)
            ? RECONCILIATION_ITEM_STATUS.MATCHED
            : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
      items.push({
        runId: run.id,
        itemKey: itemKey('Payout', payout.id, currency),
        status,
        referenceType: 'Payout',
        referenceId: payout.id,
        expectedAmount: exact(expected),
        actualAmount: exact(net),
        currency,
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
          brandId: payout.brandId,
          payoutStatus: payout.status,
          transferReversed: reversed,
          ledgerTransactionIds: disbursements.map((row) => row.id),
          reversalTransactionIds: reversals.map((row) => row.id),
          currencyMismatch: currencyIssue,
        },
      });
    }
    return { items, scanned: payouts.length, nextCursor: lastCursor(payouts) };
  }

  private async pageLedgerAccounts(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const after = cursor?.i ? Prisma.sql`AND id > ${cursor.i}::uuid` : Prisma.empty;
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        code: string;
        type: string;
        currency: string;
        currentBalance: Prisma.Decimal;
        recalculated: Prisma.Decimal;
        entryCount: number;
      }>
    >(Prisma.sql`
      WITH page AS (
        SELECT id, code, type::text AS type, currency, "currentBalance"
        FROM "LedgerAccount"
        WHERE "createdAt" <= ${run.cutoffAt.toISOString()}::timestamp ${after}
        ORDER BY id
        LIMIT ${PAGE_SIZE}
      )
      SELECT p.id, p.code, p.type, p.currency, p."currentBalance",
        COALESCE(SUM(CASE
          WHEN (p.type IN ('ASSET', 'EXPENSE')) = (e.direction::text = 'DEBIT') THEN e.amount
          ELSE -e.amount END), 0)::numeric(20, 2) AS recalculated,
        COUNT(e.id)::int AS "entryCount"
      FROM page p
      LEFT JOIN "LedgerEntry" e ON e."accountId" = p.id
      GROUP BY p.id, p.code, p.type, p.currency, p."currentBalance"
      ORDER BY p.id
    `);
    const items = rows.map((account): ItemInput => {
      const recalculated = money(account.recalculated);
      const actual = money(account.currentBalance);
      const status = recalculated.equals(actual)
        ? RECONCILIATION_ITEM_STATUS.MATCHED
        : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
      return {
        runId: run.id,
        itemKey: itemKey('LedgerAccount', account.id, account.currency),
        status,
        referenceType: 'LedgerAccount',
        referenceId: account.id,
        expectedAmount: exact(recalculated),
        actualAmount: exact(actual),
        currency: account.currency,
        summary:
          status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Ledger account ${account.code} matches recalculated balance.`
            : `Ledger account ${account.code} drifted from recalculated balance.`,
        detailsJson: {
          accountCode: account.code,
          accountType: account.type,
          entryCount: Number(account.entryCount),
        },
      };
    });
    return {
      items,
      scanned: rows.length,
      nextCursor: rows.length < PAGE_SIZE ? null : { i: rows[rows.length - 1].id },
    };
  }

  private async pageLedgerTransactions(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        createdAt: Date;
        type: string;
        currency: string;
        totalAmount: Prisma.Decimal;
        referenceType: string | null;
        referenceId: string | null;
        debits: Prisma.Decimal;
        credits: Prisma.Decimal;
        lineCount: number;
        foreignLines: number;
      }>
    >(Prisma.sql`
      WITH page AS (
        SELECT t.id, t."createdAt", t.type::text AS type, t.currency, t."totalAmount",
          t."referenceType", t."referenceId"
        FROM "LedgerTransaction" t
        WHERE t."createdAt" <= ${run.cutoffAt.toISOString()}::timestamp
          ${createdKeyset(cursor, 't')}
        ORDER BY t."createdAt", t.id
        LIMIT ${PAGE_SIZE}
      )
      SELECT p.id, p."createdAt", p.type, p.currency, p."totalAmount", p."referenceType", p."referenceId",
        COALESCE(SUM(CASE WHEN e.direction::text = 'DEBIT' THEN e.amount ELSE 0 END), 0)::numeric(20, 2) AS debits,
        COALESCE(SUM(CASE WHEN e.direction::text = 'CREDIT' THEN e.amount ELSE 0 END), 0)::numeric(20, 2) AS credits,
        COUNT(e.id)::int AS "lineCount",
        (COUNT(e.id) FILTER (WHERE a.currency <> p.currency))::int AS "foreignLines"
      FROM page p
      LEFT JOIN "LedgerEntry" e ON e."transactionId" = p.id
      LEFT JOIN "LedgerAccount" a ON a.id = e."accountId"
      GROUP BY p.id, p."createdAt", p.type, p.currency, p."totalAmount", p."referenceType", p."referenceId"
      ORDER BY p."createdAt", p.id
    `);
    const items: ItemInput[] = [];
    for (const row of rows) {
      const debits = money(row.debits);
      const credits = money(row.credits);
      const total = money(row.totalAmount);
      const issues: string[] = [];
      if (Number(row.lineCount) < 2) issues.push('TOO_FEW_LINES');
      if (!debits.equals(credits)) issues.push('UNBALANCED');
      if (!debits.equals(total)) issues.push('TOTAL_MISMATCH');
      if (Number(row.foreignLines) > 0) issues.push('CURRENCY_MISMATCH');
      if (issues.length === 0) continue;
      items.push({
        runId: run.id,
        itemKey: itemKey('LedgerTransaction', row.id, row.currency),
        status: RECONCILIATION_ITEM_STATUS.DISCREPANCY,
        referenceType: 'LedgerTransaction',
        referenceId: row.id,
        expectedAmount: exact(total),
        actualAmount: exact(debits),
        currency: row.currency,
        summary: `Ledger transaction ${row.id} (${row.type}) is not a balanced journal: ${issues.join(', ')}.`,
        detailsJson: {
          ledgerTransactionId: row.id,
          type: row.type,
          referenceType: row.referenceType,
          referenceId: row.referenceId,
          debits: debits.toFixed(2),
          credits: credits.toFixed(2),
          lineCount: Number(row.lineCount),
          issues,
        },
      });
    }
    return { items, scanned: rows.length, nextCursor: lastCursor(rows) };
  }

  private async pageBrandPositions(
    tx: Prisma.TransactionClient,
    run: RunContext,
    cursor: KeysetCursor | null,
  ): Promise<PageResult> {
    const after = cursor?.i ? Prisma.sql`AND "_id" > ${cursor.i}::uuid` : Prisma.empty;
    const brands = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "_id" AS id FROM "Brand"
      WHERE "createdAt" <= ${run.cutoffAt.toISOString()}::timestamp ${after}
      ORDER BY "_id" LIMIT ${PAGE_SIZE}
    `);
    if (brands.length === 0) return { items: [], scanned: 0, nextCursor: null };
    const brandIds = brands.map((brand) => brand.id);
    const rows = await tx.$queryRaw<
      Array<{
        brandId: string;
        currency: string;
        walletId: string | null;
        walletCode: string | null;
        walletBalance: Prisma.Decimal | null;
        released: Prisma.Decimal;
        frozenForDispute: Prisma.Decimal | null;
        paidOut: Prisma.Decimal;
        chargebacks: Prisma.Decimal;
        manualNet: Prisma.Decimal;
      }>
    >(Prisma.sql`
      WITH brands AS (
        SELECT unnest(${brandIds}::uuid[]) AS id
      ), currencies AS (
        SELECT b.id AS "brandId", c.currency FROM brands b
        CROSS JOIN LATERAL (
          SELECT a.currency FROM "LedgerAccount" a WHERE a.code = 'BRAND_WALLET:' || b.id::text
          UNION SELECT h.currency FROM "EscrowHold" h WHERE h."brandId" = b.id
          UNION SELECT al.currency FROM "CustomOrderLedgerAllocation" al
            JOIN "CustomOrder" co ON co.id = al."customOrderId" WHERE co."brandId" = b.id
          UNION SELECT p.currency FROM "Payout" p WHERE p."brandId" = b.id
          UNION SELECT ad.currency FROM "BrandBalanceAdjustment" ad WHERE ad."brandId" = b.id
        ) c
      )
      SELECT cur."brandId", cur.currency, w.id AS "walletId", w.code AS "walletCode",
        w."currentBalance" AS "walletBalance",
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
        (SELECT COALESCE(SUM(a."netBrandAmount"), 0)
          FROM "CustomOrderLedgerAllocation" a JOIN "CustomOrder" c ON c.id = a."customOrderId"
          WHERE c."brandId" = cur."brandId" AND a.currency = cur.currency
            AND ${disputeFrozenAllocationSql('a')}) AS "frozenForDispute",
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
      LEFT JOIN "LedgerAccount" w
        ON w.code = 'BRAND_WALLET:' || cur."brandId"::text AND w.currency = cur.currency
      ORDER BY cur."brandId", cur.currency
    `);
    const items: ItemInput[] = [];
    for (const row of rows) {
      const released = money(row.released);
      const paidOut = money(row.paidOut);
      const chargebacks = money(row.chargebacks);
      const manualNet = money(row.manualNet);
      const expected = released.minus(paidOut).minus(chargebacks);
      const walletMissing = !row.walletId;
      if (walletMissing && expected.isZero()) continue;
      const actual = money(row.walletBalance);
      const status =
        !walletMissing && expected.equals(actual)
          ? RECONCILIATION_ITEM_STATUS.MATCHED
          : RECONCILIATION_ITEM_STATUS.DISCREPANCY;
      const label = row.walletCode ?? `BRAND_WALLET:${row.brandId}`;
      items.push({
        runId: run.id,
        itemKey: itemKey('BrandPosition', row.brandId, row.currency),
        status,
        referenceType: 'BrandPosition',
        referenceId: row.brandId,
        expectedAmount: exact(expected),
        actualAmount: exact(actual),
        currency: row.currency,
        summary: walletMissing
          ? `Brand ${row.brandId} has ${row.currency} earnings activity but no wallet account.`
          : status === RECONCILIATION_ITEM_STATUS.MATCHED
            ? `Brand wallet ${label} matches released earnings less payouts and chargebacks.`
            : `Brand wallet ${label} drifted from released earnings less payouts and chargebacks.`,
        detailsJson: {
          brandId: row.brandId,
          walletAccountId: row.walletId,
          accountCode: label,
          walletMissing,
          released: released.toFixed(2),
          // Frozen money is still in the wallet (the brand is owed it); it
          // is only held back from withdrawal, so it stays in `released`.
          frozenForDispute: money(row.frozenForDispute ?? 0).toFixed(2),
          paidOut: paidOut.toFixed(2),
          chargebacks: chargebacks.toFixed(2),
          operationalOnlyManualAdjustments: manualNet.toFixed(2),
        },
      });
    }
    return {
      items,
      scanned: brands.length,
      nextCursor: brands.length < PAGE_SIZE ? null : { i: brands[brands.length - 1].id },
    };
  }

  private assertOwnership(
    assignedAdminId: string | null,
    actorId: string,
    actorRole: Role,
  ) {
    if (actorRole === Role.SuperAdmin) return;
    if (!assignedAdminId) {
      throw new ForbiddenException(
        'Reconciliation item must be claimed before it can be updated',
      );
    }
    if (assignedAdminId !== actorId) {
      throw new ForbiddenException('Reconciliation item is assigned to another admin');
    }
  }

  private assertUuid(value: string, message: string) {
    const trimmed = String(value ?? '').trim();
    if (!isUuid(trimmed)) throw new NotFoundException(message);
    return trimmed;
  }
}
