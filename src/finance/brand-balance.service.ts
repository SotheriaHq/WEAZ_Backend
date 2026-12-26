import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  BrandBalanceAdjustmentStatus,
  BrandBalanceAdjustmentType,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { loadBrandDebtContext } from './brand-debt-query';
import {
  BRAND_SETTLEMENT_CURRENCY,
  loadBrandPosition,
} from './brand-position-query';

const ACTIVE_DEBT_STATUSES: BrandBalanceAdjustmentStatus[] = [
  BrandBalanceAdjustmentStatus.OUTSTANDING,
  BrandBalanceAdjustmentStatus.PARTIALLY_RECOVERED,
];

const DEBT_TYPES: BrandBalanceAdjustmentType[] = [
  BrandBalanceAdjustmentType.REFUND_CLAWBACK,
  BrandBalanceAdjustmentType.CHARGEBACK,
  BrandBalanceAdjustmentType.MANUAL_DEBIT,
];

const ANNOUNCE_BATCH = 50;

export type BrandDebtSnapshot = {
  outstanding: number;
  currency: string;
  count: number;
  oldestAt: Date | null;
  inDebt: boolean;
};

type Amount = Prisma.Decimal | number | string;

const decimal = (value: Amount) =>
  value instanceof Prisma.Decimal ? value : new Prisma.Decimal(String(value));

@Injectable()
export class BrandBalanceService {
  private readonly logger = new Logger(BrandBalanceService.name);
  private announcing = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly notifications?: NotificationsService,
  ) {}

  async getDebtSnapshot(brandId: string): Promise<BrandDebtSnapshot> {
    return (await loadBrandDebtContext(this.prisma, brandId)).snapshot;
  }

  async lockBrand(tx: Prisma.TransactionClient, brandId: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "_id" AS id FROM "Brand" WHERE "_id" = ${brandId}::uuid FOR NO KEY UPDATE`;
    if (!rows.length) throw new BadRequestException('Brand not found');
  }

  async raiseAdjustment(
    tx: Prisma.TransactionClient,
    params: {
      brandId: string;
      type: BrandBalanceAdjustmentType;
      amount: Amount;
      currency?: string;
      reason: string;
      customOrderId?: string | null;
      orderId?: string | null;
      createdById?: string | null;
      sourceKey?: string | null;
    },
  ) {
    const amount = decimal(params.amount).toDecimalPlaces(
      2,
      Prisma.Decimal.ROUND_HALF_UP,
    );
    if (!amount.isFinite() || !amount.greaterThan(0)) {
      throw new BadRequestException(
        'A balance adjustment must be a positive amount',
      );
    }
    const currency = String(params.currency ?? BRAND_SETTLEMENT_CURRENCY)
      .trim()
      .toUpperCase();
    const isSystemRaised = !params.createdById;
    if (isSystemRaised && !params.sourceKey) {
      throw new BadRequestException('A system adjustment needs a source key');
    }
    if (params.orderId && params.customOrderId)
      throw new BadRequestException(
        'An adjustment can reference only one order',
      );
    if (params.orderId) {
      const rows = await tx.$queryRaw<
        Array<{ brandId: string }>
      >`SELECT "brandId" FROM "Order" WHERE "_id"=${params.orderId}::uuid FOR NO KEY UPDATE`;
      if (rows[0]?.brandId !== params.brandId)
        throw new BadRequestException('BRAND_ADJUSTMENT_ORDER_MISMATCH');
    }
    if (params.customOrderId) {
      const rows = await tx.$queryRaw<
        Array<{ brandId: string }>
      >`SELECT "brandId" FROM "CustomOrder" WHERE id=${params.customOrderId}::uuid FOR NO KEY UPDATE`;
      if (rows[0]?.brandId !== params.brandId)
        throw new BadRequestException('BRAND_ADJUSTMENT_ORDER_MISMATCH');
    }
    await this.lockBrand(tx, params.brandId);
    const isCredit = params.type === BrandBalanceAdjustmentType.MANUAL_CREDIT;
    const data = {
      brandId: params.brandId,
      type: params.type,
      amount,
      currency,
      reason: params.reason,
      customOrderId: params.customOrderId ?? null,
      orderId: params.orderId ?? null,
      createdById: params.createdById ?? null,
      sourceKey: params.sourceKey ?? null,
      ...(isCredit
        ? {
            status: BrandBalanceAdjustmentStatus.RECOVERED,
            recoveredAmount: amount,
            settledAt: new Date(),
          }
        : {}),
    };
    let row: {
      id: string;
      amount: Prisma.Decimal;
      currency: string;
      brandId: string;
      type: BrandBalanceAdjustmentType;
      orderId: string | null;
      customOrderId: string | null;
    };
    if (params.sourceKey) {
      await tx.brandBalanceAdjustment.createMany({
        data: [data],
        skipDuplicates: true,
      });
      row = await tx.brandBalanceAdjustment.findUniqueOrThrow({
        where: { sourceKey: params.sourceKey },
        select: {
          id: true,
          amount: true,
          currency: true,
          brandId: true,
          type: true,
          orderId: true,
          customOrderId: true,
        },
      });
      if (
        !row.amount.equals(amount) ||
        row.currency !== currency ||
        row.brandId !== params.brandId ||
        row.type !== params.type ||
        row.orderId !== (params.orderId ?? null) ||
        row.customOrderId !== (params.customOrderId ?? null)
      ) {
        throw new BadRequestException('BRAND_ADJUSTMENT_SOURCE_CONFLICT');
      }
    } else {
      row = await tx.brandBalanceAdjustment.create({
        data,
        select: {
          id: true,
          amount: true,
          currency: true,
          brandId: true,
          type: true,
          orderId: true,
          customOrderId: true,
        },
      });
    }

    await this.reconcileRecoveries(tx, params.brandId, currency, {
      orderId: params.orderId ?? null,
      customOrderId: params.customOrderId ?? null,
    });
    return { id: row.id };
  }

  async reconcileRecoveries(
    tx: Prisma.TransactionClient,
    brandId: string,
    currency: string = BRAND_SETTLEMENT_CURRENCY,
    source: {
      orderId?: string | null;
      customOrderId?: string | null;
      note?: string;
    } = {},
  ): Promise<{ recovered: Prisma.Decimal; outstanding: Prisma.Decimal }> {
    await this.lockBrand(tx, brandId);
    const debts = await tx.$queryRaw<
      Array<{
        id: string;
        amount: Prisma.Decimal;
        recoveredAmount: Prisma.Decimal;
      }>
    >(Prisma.sql`
      SELECT id, amount, "recoveredAmount" FROM "BrandBalanceAdjustment"
      WHERE "brandId" = ${brandId}::uuid AND currency = ${currency}
        AND status::text IN (${Prisma.join(ACTIVE_DEBT_STATUSES)})
        AND type::text IN (${Prisma.join(DEBT_TYPES)})
      ORDER BY "createdAt", id FOR UPDATE
    `);
    const { ledgerPosition: position } = await loadBrandPosition(
      tx,
      brandId,
      currency,
    );
    const owed = position.isNegative()
      ? position.negated()
      : new Prisma.Decimal(0);
    const recorded = debts.reduce(
      (sum, debt) => sum.plus(debt.amount.minus(debt.recoveredAmount)),
      new Prisma.Decimal(0),
    );
    let toRecover = recorded.minus(owed);
    const recovered = toRecover.greaterThan(0)
      ? toRecover
      : new Prisma.Decimal(0);
    const now = new Date();
    for (const debt of debts) {
      if (!toRecover.greaterThan(0)) break;
      const open = debt.amount.minus(debt.recoveredAmount);
      if (!open.greaterThan(0)) continue;
      const payment = Prisma.Decimal.min(open, toRecover);
      toRecover = toRecover.minus(payment);
      const nextRecovered = debt.recoveredAmount.plus(payment);
      const settled = nextRecovered.greaterThanOrEqualTo(debt.amount);
      await tx.brandBalanceAdjustment.update({
        where: { id: debt.id },
        data: {
          recoveredAmount: nextRecovered,
          status: settled
            ? BrandBalanceAdjustmentStatus.RECOVERED
            : BrandBalanceAdjustmentStatus.PARTIALLY_RECOVERED,
          settledAt: settled ? now : null,
        },
      });
      await tx.brandBalanceRecovery.create({
        data: {
          adjustmentId: debt.id,
          amount: payment,
          currency,
          orderId: source.orderId ?? null,
          customOrderId: source.customOrderId ?? null,
          note: source.note ?? 'Settled from the brand balance',
        },
      });
    }
    return { recovered, outstanding: owed };
  }

  async payableFromRelease(
    tx: Prisma.TransactionClient,
    params: { brandId: string; amount: Amount; currency?: string },
  ): Promise<{ payable: Prisma.Decimal; withheld: Prisma.Decimal }> {
    const currency = params.currency ?? BRAND_SETTLEMENT_CURRENCY;
    await this.lockBrand(tx, params.brandId);
    const amount = decimal(params.amount);
    // Debt recovery is measured on the ledger position. Money frozen for a
    // dispute is still owed to the brand; payout approval and transfer
    // re-check the frozen-aware balance before any money moves.
    const { ledgerPosition: position } = await loadBrandPosition(
      tx,
      params.brandId,
      currency,
    );
    const capped = Prisma.Decimal.max(0, Prisma.Decimal.min(amount, position));
    return { payable: capped, withheld: amount.minus(capped) };
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async announcePending(): Promise<number> {
    if (!this.notifications || this.announcing) return 0;
    this.announcing = true;
    try {
      const [debts, recoveries] = await Promise.all([
        this.prisma.brandBalanceAdjustment.findMany({
          where: { announcedAt: null },
          orderBy: { createdAt: 'asc' },
          take: ANNOUNCE_BATCH,
          select: {
            id: true,
            brandId: true,
            type: true,
            amount: true,
            currency: true,
            reason: true,
            orderId: true,
            customOrderId: true,
          },
        }),
        this.prisma.brandBalanceRecovery.findMany({
          where: { announcedAt: null },
          orderBy: { createdAt: 'asc' },
          take: ANNOUNCE_BATCH,
          select: {
            id: true,
            amount: true,
            currency: true,
            orderId: true,
            customOrderId: true,
            adjustment: { select: { brandId: true } },
          },
        }),
      ]);
      let sent = 0;
      const events = [
        ...debts.map((row) => ({
          table: 'adjustment' as const,
          id: row.id,
          brandId: row.brandId,
          direction:
            row.type === BrandBalanceAdjustmentType.MANUAL_CREDIT
              ? 'CREDIT'
              : 'DEBIT',
          amount: row.amount,
          currency: row.currency,
          reason: row.reason,
          orderId: row.orderId,
          customOrderId: row.customOrderId,
        })),
        ...recoveries.map((row) => ({
          table: 'recovery' as const,
          id: row.id,
          brandId: row.adjustment.brandId,
          direction: 'RECOVERY',
          amount: row.amount,
          currency: row.currency,
          reason: undefined as string | undefined,
          orderId: row.orderId,
          customOrderId: row.customOrderId,
        })),
      ];
      for (const event of events) {
        try {
          const { ownerId, snapshot } = await loadBrandDebtContext(
            this.prisma,
            event.brandId,
          );
          if (ownerId) {
            await this.notifications.create(
              ownerId,
              NotificationType.BRAND_BALANCE_ADJUSTED,
              {
                notificationId: event.id,
                payload: {
                  direction: event.direction,
                  amount: event.amount.toNumber(),
                  currency: event.currency,
                  outstanding: snapshot.outstanding,
                  reason: event.reason,
                  customOrderId: event.customOrderId ?? undefined,
                  orderId: event.orderId ?? undefined,
                  targetUrl: '/studio/finance',
                },
              },
            );
          }
          const mark = {
            where: { id: event.id, announcedAt: null },
            data: { announcedAt: new Date() },
          };
          if (event.table === 'adjustment')
            await this.prisma.brandBalanceAdjustment.updateMany(mark);
          else await this.prisma.brandBalanceRecovery.updateMany(mark);
          sent += 1;
        } catch (error) {
          this.logger.warn(
            `Balance notice ${event.id} not yet delivered: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return sent;
    } finally {
      this.announcing = false;
    }
  }

  assertCustomOrderAcceptanceAllowed(params: {
    debt: BrandDebtSnapshot;
    acknowledgedAt?: Date | null;
  }): void {
    if (!params.debt.inDebt) return;
    if (params.acknowledgedAt) return;
    throw new BadRequestException('CUSTOM_ORDER_BRAND_DEBT_ACK_REQUIRED');
  }

  async getStatement(brandId: string, options?: { limit?: number }) {
    const take = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const [adjustments, snapshot] = await Promise.all([
      this.prisma.brandBalanceAdjustment.findMany({
        where: { brandId },
        orderBy: { createdAt: 'desc' },
        take,
        include: {
          recoveries: {
            orderBy: { createdAt: 'desc' },
            take: 20,
          },
        },
      }),
      this.getDebtSnapshot(brandId),
    ]);

    return {
      snapshot,
      adjustments: adjustments.map((adjustment) => ({
        id: adjustment.id,
        type: adjustment.type,
        status: adjustment.status,
        amount: adjustment.amount.toNumber(),
        recoveredAmount: adjustment.recoveredAmount.toNumber(),
        outstanding: adjustment.amount
          .minus(adjustment.recoveredAmount)
          .toNumber(),
        currency: adjustment.currency,
        reason: adjustment.reason,
        customOrderId: adjustment.customOrderId,
        orderId: adjustment.orderId,
        settledAt: adjustment.settledAt,
        createdAt: adjustment.createdAt,
        recoveries: adjustment.recoveries.map((recovery) => ({
          id: recovery.id,
          amount: recovery.amount.toNumber(),
          currency: recovery.currency,
          customOrderId: recovery.customOrderId,
          orderId: recovery.orderId,
          note: recovery.note,
          createdAt: recovery.createdAt,
        })),
      })),
    };
  }
}
