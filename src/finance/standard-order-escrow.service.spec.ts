import {
  EscrowHoldStatus,
  EscrowReleaseCondition,
  Prisma,
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementReleaseMode,
} from '@prisma/client';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { LedgerService } from './ledger.service';
import { SettlementCalculatorService } from './settlement-calculator.service';
import { SettlementSnapshotService } from './settlement-snapshot.service';
import { BrandBalanceService } from './brand-balance.service';
import { StandardOrderEscrowService } from './standard-order-escrow.service';

const now = new Date('2026-05-05T10:00:00.000Z');

type HoldRow = {
  id: string;
  orderId: string | null;
  brandId: string;
  buyerId: string | null;
  totalAmount: Prisma.Decimal;
  commissionRate: Prisma.Decimal;
  commissionAmount: Prisma.Decimal;
  netBrandAmount: Prisma.Decimal;
  currency: string;
  status: EscrowHoldStatus;
  firstReleaseAmount: Prisma.Decimal;
  firstReleaseCommissionAmount: Prisma.Decimal;
  firstReleaseNetAmount: Prisma.Decimal;
  secondReleaseAmount: Prisma.Decimal;
  secondReleaseCommissionAmount: Prisma.Decimal;
  secondReleaseNetAmount: Prisma.Decimal;
  firstReleasedAt: Date | null;
  secondReleaseEligibleAt: Date | null;
  secondReleaseCondition: EscrowReleaseCondition | null;
  secondReleasedAt: Date | null;
  frozenAt: Date | null;
  frozenById: string | null;
  frozenReason: string | null;
  refundedAt: Date | null;
  refundReason: string | null;
};

type SnapshotRow = {
  id: string;
  orderType: SettlementOrderType;
  orderId: string | null;
  customOrderId: string | null;
  brandId: string;
  grossAmount: Prisma.Decimal;
  currency: string;
  commissionRuleId: string | null;
  commissionSource: string | null;
  commissionRate: Prisma.Decimal;
  commissionAmount: Prisma.Decimal;
  brandNetAmount: Prisma.Decimal;
  settlementPolicyId: string | null;
  releaseMode: SettlementReleaseMode;
  upfrontReleaseEnabled: boolean;
  upfrontReleasePercent: Prisma.Decimal;
  upfrontReleaseGrossAmount: Prisma.Decimal;
  upfrontReleaseCommissionAmount: Prisma.Decimal;
  upfrontReleaseNetBrandAmount: Prisma.Decimal;
  finalReleaseGrossAmount: Prisma.Decimal;
  finalReleaseCommissionAmount: Prisma.Decimal;
  finalReleaseNetBrandAmount: Prisma.Decimal;
  settlementDelayHours: number;
  autoReleaseDays: number;
  finalReleaseTrigger: SettlementFinalReleaseTrigger;
  calculatedAt: Date;
  createdAt: Date;
};

function decimal(value: number | string) {
  return new Prisma.Decimal(Number(value).toFixed(2));
}

function makeOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order_1',
    brandId: 'brand_1',
    buyerId: 'buyer_1',
    createdAt: now,
    totalAmount: decimal(1000),
    ...overrides,
  };
}

function buildCalculation(
  input: {
    orderId?: string | null;
    brandId: string;
    grossAmount: number;
    currency: string;
  },
  mode: 'HOLD' | 'SPLIT' = 'HOLD',
) {
  const commissionAmount = roundMoney(input.grossAmount * 0.1);
  const brandNetAmount = roundMoney(input.grossAmount - commissionAmount);
  const upfrontPercent = mode === 'SPLIT' ? 30 : 0;
  const upfrontGross = roundMoney((input.grossAmount * upfrontPercent) / 100);
  const upfrontCommission = roundMoney(
    (commissionAmount * upfrontPercent) / 100,
  );
  const upfrontNet = roundMoney(upfrontGross - upfrontCommission);
  const finalGross = roundMoney(input.grossAmount - upfrontGross);
  const finalCommission = roundMoney(commissionAmount - upfrontCommission);
  const finalNet = roundMoney(finalGross - finalCommission);

  return {
    orderType: SettlementOrderType.STANDARD_ORDER,
    orderId: input.orderId ?? null,
    customOrderId: null,
    brandId: input.brandId,
    grossAmount: input.grossAmount,
    currency: input.currency,
    commissionRuleId: 'commission_1',
    commissionScope: 'PLATFORM',
    commissionSource: 'RULE',
    commissionRate: 10,
    commissionAmount,
    brandNetAmount,
    settlementPolicyId: mode === 'SPLIT' ? 'policy_split' : 'policy_hold',
    releaseMode:
      mode === 'SPLIT'
        ? SettlementReleaseMode.SPLIT_RELEASE
        : SettlementReleaseMode.HOLD_UNTIL_DELIVERY,
    upfrontReleaseEnabled: mode === 'SPLIT',
    upfrontReleasePercent: upfrontPercent,
    upfrontReleaseGrossAmount: upfrontGross,
    upfrontReleaseCommissionAmount: upfrontCommission,
    upfrontReleaseNetBrandAmount: upfrontNet,
    finalReleaseGrossAmount: finalGross,
    finalReleaseCommissionAmount: finalCommission,
    finalReleaseNetBrandAmount: finalNet,
    settlementDelayHours: 48,
    autoReleaseDays: 7,
    finalReleaseTrigger: SettlementFinalReleaseTrigger.BUYER_CONFIRMATION,
    calculatedAt: now,
  };
}

function snapshotFromCalculation(
  calculation: ReturnType<typeof buildCalculation>,
): SnapshotRow {
  return {
    id: `snapshot_${calculation.orderId}`,
    orderType: calculation.orderType,
    orderId: calculation.orderId,
    customOrderId: calculation.customOrderId,
    brandId: calculation.brandId,
    grossAmount: decimal(calculation.grossAmount),
    currency: calculation.currency,
    commissionRuleId: calculation.commissionRuleId,
    commissionSource: calculation.commissionSource,
    commissionRate: decimal(calculation.commissionRate),
    commissionAmount: decimal(calculation.commissionAmount),
    brandNetAmount: decimal(calculation.brandNetAmount),
    settlementPolicyId: calculation.settlementPolicyId,
    releaseMode: calculation.releaseMode,
    upfrontReleaseEnabled: calculation.upfrontReleaseEnabled,
    upfrontReleasePercent: decimal(calculation.upfrontReleasePercent),
    upfrontReleaseGrossAmount: decimal(calculation.upfrontReleaseGrossAmount),
    upfrontReleaseCommissionAmount: decimal(
      calculation.upfrontReleaseCommissionAmount,
    ),
    upfrontReleaseNetBrandAmount: decimal(
      calculation.upfrontReleaseNetBrandAmount,
    ),
    finalReleaseGrossAmount: decimal(calculation.finalReleaseGrossAmount),
    finalReleaseCommissionAmount: decimal(
      calculation.finalReleaseCommissionAmount,
    ),
    finalReleaseNetBrandAmount: decimal(calculation.finalReleaseNetBrandAmount),
    settlementDelayHours: calculation.settlementDelayHours,
    autoReleaseDays: calculation.autoReleaseDays,
    finalReleaseTrigger: calculation.finalReleaseTrigger,
    calculatedAt: calculation.calculatedAt,
    createdAt: now,
  };
}

function buildHarness(mode: 'HOLD' | 'SPLIT' = 'HOLD') {
  const holds: HoldRow[] = [];
  const snapshots = new Map<string, SnapshotRow>();
  const orders = new Map<string, any>();
  const ledgerTransactions = new Set<string>();

  const sqlText = (query: any) =>
    Array.isArray(query) ? query.join('?') : String(query?.sql ?? query);
  const tx: any = {
    $executeRaw: jest.fn(async () => 1),
    dispute: { findMany: jest.fn(async () => []) },
    sizingDispute: { findFirst: jest.fn(async () => null) },
    $queryRaw: jest.fn(async (query: any, ...values: any[]) => {
      const sql = sqlText(query);
      if (sql.includes('"EscrowHold" WHERE "orderId" = ANY('))
        return holds
          .filter((hold) => (values[0] as string[]).includes(hold.orderId))
          .sort((left, right) => (left.orderId < right.orderId ? -1 : 1));
      if (sql.includes('FROM "Brand" WHERE "_id" = ANY('))
        return [...(values[0] as string[])].sort().map((id) => ({ id }));
      if (sql.includes('"EscrowHold" WHERE "orderId"'))
        return holds.filter((hold) => hold.orderId === values[0]);
      if (sql.includes('"EscrowHold" WHERE id'))
        return holds.filter((hold) => hold.id === values[0]);
      if (sql.includes('FROM "Brand"')) return [{ id: values[0] }];
      return [];
    }),
    escrowHold: {
      createMany: jest.fn(async ({ data }: any) => {
        const rows = Array.isArray(data) ? data : [data];
        let count = 0;
        for (const create of rows) {
        if (holds.some((hold) => hold.orderId === create.orderId))
          continue;
        const created: HoldRow = {
          id: `hold_${holds.length + 1}`,
          orderId: create.orderId,
          brandId: create.brandId,
          buyerId: create.buyerId ?? null,
          totalAmount: create.totalAmount,
          commissionRate: create.commissionRate,
          commissionAmount: create.commissionAmount,
          netBrandAmount: create.netBrandAmount,
          currency: create.currency,
          status: create.status,
          firstReleaseAmount: create.firstReleaseAmount,
          firstReleaseCommissionAmount: create.firstReleaseCommissionAmount,
          firstReleaseNetAmount: create.firstReleaseNetAmount,
          secondReleaseAmount: create.secondReleaseAmount,
          secondReleaseCommissionAmount: create.secondReleaseCommissionAmount,
          secondReleaseNetAmount: create.secondReleaseNetAmount,
          firstReleasedAt: null,
          secondReleaseEligibleAt: null,
          secondReleaseCondition: null,
          secondReleasedAt: null,
          frozenAt: null,
          frozenById: null,
          frozenReason: null,
          refundedAt: null,
          refundReason: null,
        };
        holds.push(created);
        if (!orders.has(create.orderId)) orders.set(create.orderId, { id: create.orderId, brandId: create.brandId, buyerId: create.buyerId, paymentStatus: 'PAID' });
        count += 1;
        }
        return { count };
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.orderId !== undefined) {
          return holds.find((hold) => hold.orderId === where.orderId) ?? null;
        }
        return holds.find((hold) => hold.id === where.id) ?? null;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const hold =
          holds.find((candidate) => candidate.id === where.id) ??
          holds.find((candidate) => candidate.orderId === where.orderId);
        if (!hold) {
          return null;
        }
        Object.assign(hold, data);
        return hold;
      }),
      findMany: jest.fn(async ({ where, select }: any) => {
        return holds
          .filter((hold) => {
            if (where.status?.in && !where.status.in.includes(hold.status)) {
              return false;
            }
            if (where.refundedAt === null && hold.refundedAt) {
              return false;
            }
            if (where.secondReleasedAt === null && hold.secondReleasedAt) {
              return false;
            }
            if (
              where.secondReleaseEligibleAt?.lte &&
              (!hold.secondReleaseEligibleAt ||
                hold.secondReleaseEligibleAt >
                  where.secondReleaseEligibleAt.lte)
            ) {
              return false;
            }
            if (
              where.secondReleaseEligibleAt === null &&
              hold.secondReleaseEligibleAt
            ) {
              return false;
            }
            if (where.order?.is) {
              const order = orders.get(hold.orderId ?? '');
              if (!order) {
                return false;
              }
              if (
                where.order.is.status &&
                order.status !== where.order.is.status
              ) {
                return false;
              }
              if (
                where.order.is.buyerConfirmedDeliveryAt === null &&
                order.buyerConfirmedDeliveryAt
              ) {
                return false;
              }
              if (
                where.order.is.deliveredAt?.not === null &&
                !order.deliveredAt
              ) {
                return false;
              }
            }
            return true;
          })
          .map((hold) => {
            if (select?.order) {
              return {
                orderId: hold.orderId,
                order: {
                  deliveredAt:
                    orders.get(hold.orderId ?? '')?.deliveredAt ?? null,
                },
              };
            }
            return { id: hold.id, orderId: hold.orderId };
          });
      }),
    },
    order: {
      findUnique: jest.fn(async ({ where }: any) => orders.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: any) => {
        const current = orders.get(where.id) ?? { id: where.id };
        const updated = { ...current, ...data };
        orders.set(where.id, updated);
        return updated;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const current = orders.get(where.id);
        if (
          !current ||
          (where.buyerConfirmedDeliveryAt === null &&
            current.buyerConfirmedDeliveryAt)
        )
          return { count: 0 };
        orders.set(where.id, { ...current, ...data });
        return { count: 1 };
      }),
    },
    settlementSnapshot: {
      findFirst: jest.fn(async ({ where }: any) => {
        return snapshots.get(where.orderId) ?? null;
      }),
      create: jest.fn(async ({ data }: any) => {
        if (!data.orderId) {
          return null;
        }
        const created = { id: `snapshot_${data.orderId}`, ...data };
        snapshots.set(data.orderId, created);
        return created;
      }),
    },
  };

  const prisma: any = {
    ...tx,
    $queryRaw: jest.fn(async () =>
      holds
        .filter((hold) => {
          const order = orders.get(hold.orderId ?? '');
          return (
            ['HELD', 'PARTIALLY_RELEASED'].includes(hold.status) &&
            !hold.secondReleaseEligibleAt &&
            !hold.refundedAt &&
            order?.status === 'DELIVERED' &&
            order.deliveredAt &&
            !order.buyerConfirmedDeliveryAt
          );
        })
        .map((hold) => ({
          orderId: hold.orderId,
          deliveredAt: orders.get(hold.orderId!)!.deliveredAt,
          autoReleaseDays:
            snapshots.get(hold.orderId!)?.autoReleaseDays ?? null,
          settlementDelayHours:
            snapshots.get(hold.orderId!)?.settlementDelayHours ?? null,
        })),
    ),
    $transaction: jest.fn(async (callback: (client: any) => Promise<unknown>) =>
      callback(tx),
    ),
  };

  const systemConfigService = {
    getNumber: jest.fn(async (key: string) => {
      if (key === 'finance.standardEscrow.settlementHours') {
        return 48;
      }
      if (key === 'finance.standardEscrow.autoReleaseDays') {
        return 7;
      }
      return 0;
    }),
  };

  const ledgerService = {
    postStandardOrderPaymentReceived: jest.fn(
      async (_tx: any, hold: HoldRow) => {
        ledgerTransactions.add(`payment:${hold.orderId}`);
      },
    ),
    postStandardOrderShipmentRelease: jest.fn(
      async (_tx: any, hold: HoldRow) => {
        ledgerTransactions.add(`upfront:${hold.orderId}`);
      },
    ),
    postStandardOrderFinalRelease: jest.fn(async (_tx: any, hold: HoldRow) => {
      ledgerTransactions.add(`final:${hold.orderId}`);
    }),
    standardRefundSplit: jest.fn((hold: HoldRow) =>
      LedgerService.prototype.standardRefundSplit.call(null, hold),
    ),
    postStandardOrderRefundReserved: jest.fn(async (_tx: any, params: any) => {
      ledgerTransactions.add(`refund_reserved:${params.orderId}`);
    }),
    postStandardOrderRefundSettled: jest.fn(async (_tx: any, params: any) => {
      ledgerTransactions.add(`refund_settled:${params.orderId}`);
    }),
  };

  const calculatorService = {
    calculate: jest.fn(async (input: any) => buildCalculation(input, mode)),
    calculateBatch: jest.fn(async (inputs: any[]) =>
      inputs.map((input) => buildCalculation(input, mode)),
    ),
  };

  const snapshotService = {
    createFromCalculations: jest.fn(async (calculations: any[]) =>
      Promise.all(
        calculations.map((calculation) =>
          snapshotService.createFromCalculation(calculation),
        ),
      ),
    ),
    createFromCalculation: jest.fn(async (calculation: any) => {
      const existing = snapshots.get(calculation.orderId);
      if (existing) {
        return existing;
      }
      const snapshot = snapshotFromCalculation(calculation);
      snapshots.set(calculation.orderId, snapshot);
      return snapshot;
    }),
    getByOrderId: jest.fn(
      async (orderId: string) => snapshots.get(orderId) ?? null,
    ),
  };

  const brandBalanceService = {
    raiseAdjustment: jest.fn(async () => ({ id: 'adjustment_1' })),
    lockBrand: jest.fn(async () => undefined),
    reconcileRecoveries: jest.fn(async () => ({
      recovered: decimal(0),
      outstanding: decimal(0),
    })),
  };

  const service = new StandardOrderEscrowService(
    prisma as PrismaService,
    systemConfigService as unknown as SystemConfigService,
    ledgerService as unknown as LedgerService,
    calculatorService as unknown as SettlementCalculatorService,
    snapshotService as unknown as SettlementSnapshotService,
    brandBalanceService as unknown as BrandBalanceService,
  );

  return {
    service,
    tx,
    prisma,
    holds,
    orders,
    snapshots,
    ledgerService,
    ledgerTransactions,
    calculatorService,
    snapshotService,
    systemConfigService,
    brandBalanceService,
  };
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

describe('StandardOrderEscrowService', () => {
  it('uses original per-order delivery terms without a snapshot reload or global fallback', async () => {
    const {
      service,
      tx,
      orders,
      snapshots,
      holds,
      snapshotService,
      systemConfigService,
    } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    const saved = snapshots.get('order_1')!;
    saved.autoReleaseDays = 1;
    saved.settlementDelayHours = 2;
    orders.set('order_1', {
      status: 'DELIVERED',
      deliveredAt: new Date(Date.now() - 2 * 86400000),
      buyerConfirmedDeliveryAt: null,
    });
    const started = Date.now();
    expect(await service.autoConfirmDeliveredOrders()).toBe(1);
    expect(holds[0].secondReleaseEligibleAt!.getTime()).toBeGreaterThanOrEqual(
      started + 2 * 3600000,
    );
    expect(systemConfigService.getNumber).not.toHaveBeenCalled();
    expect(snapshotService.getByOrderId).not.toHaveBeenCalled();
  });

  it('shares existing missing-snapshot fallback values across the page and does nothing for an empty page', async () => {
    const { service, tx, orders, snapshots, systemConfigService } =
      buildHarness('HOLD');
    expect(await service.autoConfirmDeliveredOrders()).toBe(0);
    expect(systemConfigService.getNumber).not.toHaveBeenCalled();
    await service.ensureHoldsForPaidOrders(
      tx,
      [makeOrder(), makeOrder({ id: 'order_2' })],
      2000,
      'NGN',
    );
    snapshots.clear();
    for (const id of ['order_1', 'order_2'])
      orders.set(id, {
        status: 'DELIVERED',
        deliveredAt: new Date(Date.now() - 8 * 86400000),
        buyerConfirmedDeliveryAt: null,
      });
    expect(await service.autoConfirmDeliveredOrders()).toBe(2);
    expect(systemConfigService.getNumber).toHaveBeenCalledTimes(2);
    expect(await service.autoConfirmDeliveredOrders()).toBe(0);
    expect(systemConfigService.getNumber).toHaveBeenCalledTimes(2);
  });
  it('inserts every hold in one statement, then locks holds before brands, each in key order', async () => {
    const { service, tx } = buildHarness('SPLIT');
    const events: string[] = [];
    const queryRaw = tx.$queryRaw.getMockImplementation();
    tx.$queryRaw.mockImplementation(async (query: any, ...values: any[]) => {
      const sql = Array.isArray(query) ? query.join('?') : String(query);
      if (sql.includes('"EscrowHold" WHERE "orderId" = ANY(')) {
        expect(sql).toContain('ORDER BY "orderId" FOR UPDATE');
        events.push(`holds:${(values[0] as string[]).join(',')}`);
      }
      if (sql.includes('FROM "Brand" WHERE "_id" = ANY(')) {
        expect(sql).toContain('ORDER BY "_id" FOR NO KEY UPDATE');
        events.push(`brands:${[...(values[0] as string[])].sort().join(',')}`);
      }
      return queryRaw(query, ...values);
    });
    await service.ensureHoldsForPaidOrders(
      tx,
      [
        makeOrder({ id: 'order_b', brandId: 'brand_2' }),
        makeOrder({ id: 'order_a', brandId: 'brand_1' }),
      ],
      2000,
      'NGN',
    );
    expect(tx.escrowHold.createMany).toHaveBeenCalledTimes(1);
    expect(tx.escrowHold.createMany.mock.calls[0][0].data.map((row: any) => row.orderId)).toEqual(['order_a', 'order_b']);
    expect(events).toEqual(['holds:order_a,order_b', 'brands:brand_1,brand_2']);
  });

  it('refuses to post when a hold cannot be locked for every order', async () => {
    const { service, tx, ledgerService } = buildHarness('SPLIT');
    tx.escrowHold.createMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      service.ensureHoldsForPaidOrders(tx, [makeOrder({ id: 'order_a' })], 1000, 'NGN'),
    ).rejects.toMatchObject({ response: { code: 'ESCROW_HOLD_CARDINALITY_MISMATCH' } });
    expect(ledgerService.postStandardOrderPaymentReceived).not.toHaveBeenCalled();
  });
  it('shares snapshot creation and reuses written split holds without per-order reloads', async () => {
    const { service, tx, holds, ledgerService, snapshotService } =
      buildHarness('SPLIT');
    const orders = Array.from({ length: 26 }, (_, index) =>
      makeOrder({ id: `order_${index}` }),
    );
    await service.ensureHoldsForPaidOrders(tx, orders, 26000, 'NGN');
    expect(snapshotService.createFromCalculations).toHaveBeenCalledTimes(1);
    expect(snapshotService.getByOrderId).not.toHaveBeenCalled();
    expect(tx.escrowHold.findUnique).not.toHaveBeenCalled();
    expect(
      ledgerService.postStandardOrderPaymentReceived,
    ).toHaveBeenCalledTimes(26);
    expect(
      ledgerService.postStandardOrderShipmentRelease,
    ).toHaveBeenCalledTimes(26);
    expect(
      holds.every(
        (hold) =>
          hold.firstReleasedAt &&
          hold.status === EscrowHoldStatus.PARTIALLY_RELEASED,
      ),
    ).toBe(true);
  });
  it('creates a default standard-order hold after paid sync without brand wallet credit', async () => {
    const { service, tx, holds, ledgerService } = buildHarness('HOLD');

    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    expect(holds).toHaveLength(1);
    expect(holds[0].status).toBe(EscrowHoldStatus.HELD);
    expect(holds[0].firstReleasedAt).toBeNull();
    expect(
      ledgerService.postStandardOrderPaymentReceived,
    ).toHaveBeenCalledTimes(1);
    expect(
      ledgerService.postStandardOrderShipmentRelease,
    ).not.toHaveBeenCalled();
  });

  it('stores default hold values as 0 upfront and full final net release', async () => {
    const { service, tx, holds } = buildHarness('HOLD');

    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    expect(Number(holds[0].firstReleaseAmount)).toBe(0);
    expect(Number(holds[0].firstReleaseNetAmount)).toBe(0);
    expect(Number(holds[0].secondReleaseAmount)).toBe(1000);
    expect(Number(holds[0].secondReleaseCommissionAmount)).toBe(100);
    expect(Number(holds[0].secondReleaseNetAmount)).toBe(900);
  });

  it('schedules final release for a HELD hold after buyer delivery confirmation', async () => {
    const { service, tx, holds } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    await service.markBuyerDeliveryConfirmed(tx, 'order_1');

    expect(holds[0].status).toBe(EscrowHoldStatus.HELD);
    expect(holds[0].secondReleaseEligibleAt).toBeInstanceOf(Date);
    expect(holds[0].secondReleaseCondition).toBe(
      EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED,
    );
  });

  it('releases at the saved 48-hour boundary, not one millisecond early', async () => {
    jest.useFakeTimers();
    try {
      const confirmedAt = new Date('2026-05-05T10:00:00.000Z');
      jest.setSystemTime(confirmedAt);
      const { service, tx, holds, orders, ledgerService } = buildHarness('HOLD');
      await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
      Object.assign(orders.get('order_1'), { status: 'DELIVERED', buyerConfirmedDeliveryAt: confirmedAt });
      await service.markBuyerDeliveryConfirmed(tx, 'order_1');

      const eligibleAt = new Date('2026-05-07T10:00:00.000Z');
      expect(holds[0].secondReleaseEligibleAt).toEqual(eligibleAt);
      jest.setSystemTime(eligibleAt.getTime() - 1);
      expect(await service.releaseEligibleFinalPortions()).toBe(0);
      expect(holds[0].status).toBe(EscrowHoldStatus.HELD);
      expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();

      jest.setSystemTime(eligibleAt);
      expect(await service.releaseEligibleFinalPortions()).toBe(1);
      expect(ledgerService.postStandardOrderFinalRelease).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not release a refund-in-progress even after its previous delay has elapsed', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-05-05T10:00:00.000Z'));
      const { service, tx, holds, ledgerService } = buildHarness('HOLD');
      await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
      await service.markBuyerDeliveryConfirmed(tx, 'order_1');
      await service.reserveRefund(tx, { orderId: 'order_1', refundId: 'refund_1', reason: 'buyer refund' });
      expect(holds[0].status).toBe(EscrowHoldStatus.REFUND_PENDING);
      expect(holds[0].secondReleaseEligibleAt).toBeNull();
      jest.setSystemTime(new Date('2026-05-07T10:00:00.000Z'));
      expect(await service.releaseEligibleFinalPortions()).toBe(0);
      await service.releaseFinalPortionNow(tx, 'order_1');
      expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not settle a shipped standard order even with stale receipt eligibility', async () => {
    const { service, tx, holds, orders, ledgerService } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    Object.assign(orders.get('order_1'), {
      status: 'SHIPPED',
      buyerConfirmedDeliveryAt: null,
    });
    holds[0].secondReleaseCondition = EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED;
    holds[0].secondReleaseEligibleAt = new Date('2026-05-05T09:00:00Z');

    expect(await service.releaseEligibleFinalPortions()).toBe(0);
    expect(holds[0].status).toBe(EscrowHoldStatus.HELD);
    expect(holds[0].secondReleasedAt).toBeNull();
    expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();
  });

  it('does not settle a delivered standard order while its order dispute is active', async () => {
    const { service, tx, holds, orders, ledgerService } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    Object.assign(orders.get('order_1'), {
      status: 'DELIVERED',
      buyerConfirmedDeliveryAt: now,
    });
    holds[0].secondReleaseCondition = EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED;
    holds[0].secondReleaseEligibleAt = new Date('2026-05-05T09:00:00Z');
    tx.dispute.findMany.mockResolvedValue([{ targetType: 'ORDER' }]);

    expect(await service.releaseEligibleFinalPortions()).toBe(0);
    expect(tx.dispute.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ targetId: 'order_1' }),
    }));
    expect(holds[0].status).toBe(EscrowHoldStatus.HELD);
    expect(holds[0].secondReleasedAt).toBeNull();
    expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();
  });

  it('releases eligible final portion for a HELD hold', async () => {
    const { service, tx, holds, orders, ledgerService } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    Object.assign(orders.get('order_1'), { status: 'DELIVERED', buyerConfirmedDeliveryAt: now });
    holds[0].secondReleaseCondition = EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED;
    holds[0].secondReleaseEligibleAt = new Date('2026-05-05T09:00:00.000Z');

    const count = await service.releaseEligibleFinalPortions();

    expect(count).toBe(1);
    expect(holds[0].status).toBe(EscrowHoldStatus.RELEASED);
    expect(ledgerService.postStandardOrderFinalRelease).toHaveBeenCalledTimes(
      1,
    );
    expect(Number(holds[0].secondReleaseNetAmount)).toBe(900);
  });

  it('admin manual final release works when no upfront release happened', async () => {
    const { service, tx, holds, ledgerService } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    await service.releaseFinalPortionNow(tx, 'order_1');

    expect(holds[0].firstReleasedAt).toBeNull();
    expect(holds[0].status).toBe(EscrowHoldStatus.RELEASED);
    expect(
      ledgerService.postStandardOrderShipmentRelease,
    ).not.toHaveBeenCalled();
    expect(ledgerService.postStandardOrderFinalRelease).toHaveBeenCalledTimes(
      1,
    );
  });

  it('auto-confirms delivered HELD orders after timeout', async () => {
    const { service, tx, holds, orders } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    orders.set('order_1', {
      id: 'order_1',
      status: 'DELIVERED',
      deliveredAt: new Date('2026-04-01T10:00:00.000Z'),
      buyerConfirmedDeliveryAt: null,
    });

    const count = await service.autoConfirmDeliveredOrders();

    expect(count).toBe(1);
    expect(orders.get('order_1').buyerConfirmedDeliveryAt).toBeInstanceOf(Date);
    expect(holds[0].secondReleaseCondition).toBe(
      EscrowReleaseCondition.BUYER_TIMEOUT,
    );
  });

  it('admin-enabled standard-order split release credits the upfront tranche after payment', async () => {
    const { service, tx, holds, ledgerService } = buildHarness('SPLIT');

    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    expect(holds[0].status).toBe(EscrowHoldStatus.PARTIALLY_RELEASED);
    expect(Number(holds[0].firstReleaseAmount)).toBe(300);
    expect(Number(holds[0].firstReleaseNetAmount)).toBe(270);
    expect(
      ledgerService.postStandardOrderShipmentRelease,
    ).toHaveBeenCalledTimes(1);
  });

  it('split-release final confirmation releases only the remaining tranche', async () => {
    const { service, tx, holds, orders, ledgerService } = buildHarness('SPLIT');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    Object.assign(orders.get('order_1'), { status: 'DELIVERED', buyerConfirmedDeliveryAt: now });
    holds[0].secondReleaseCondition = EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED;
    holds[0].secondReleaseEligibleAt = new Date('2026-05-05T09:00:00.000Z');

    await service.releaseEligibleFinalPortions();

    expect(holds[0].status).toBe(EscrowHoldStatus.RELEASED);
    expect(Number(holds[0].secondReleaseAmount)).toBe(700);
    expect(Number(holds[0].secondReleaseNetAmount)).toBe(630);
    expect(ledgerService.postStandardOrderFinalRelease).toHaveBeenCalledTimes(
      1,
    );
  });

  it('refund before any release reserves only held escrow and settles on confirmation', async () => {
    const { service, tx, holds, ledgerService, brandBalanceService } =
      buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    const reserved = await service.reserveRefund(tx, {
      orderId: 'order_1',
      refundId: 'refund_1',
      reason: 'buyer refund',
    });

    expect(holds[0].status).toBe(EscrowHoldStatus.REFUND_PENDING);
    expect(reserved!.split.unreleasedGross.toFixed(2)).toBe('1000.00');
    expect(reserved!.split.releasedNet.toFixed(2)).toBe('0.00');
    expect(ledgerService.postStandardOrderRefundReserved).toHaveBeenCalledTimes(
      1,
    );
    expect(brandBalanceService.raiseAdjustment).not.toHaveBeenCalled();

    await service.releaseFinalPortionNow(tx, 'order_1');
    expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();

    await service.settleRefund(tx, {
      orderId: 'order_1',
      refundId: 'refund_1',
      captureCurrency: 'NGN',
      captureAmount: decimal(1000),
    });
    expect(holds[0].status).toBe(EscrowHoldStatus.REFUNDED);
    expect(holds[0].refundedAt).toBeInstanceOf(Date);
    expect(ledgerService.postStandardOrderRefundSettled).toHaveBeenCalledTimes(
      1,
    );

    await service.reserveRefund(tx, {
      orderId: 'order_1',
      refundId: 'refund_1',
      reason: 'again',
    });
    await service.settleRefund(tx, {
      orderId: 'order_1',
      refundId: 'refund_1',
      captureCurrency: 'NGN',
      captureAmount: decimal(1000),
    });
    expect(ledgerService.postStandardOrderRefundReserved).toHaveBeenCalledTimes(
      1,
    );
    expect(ledgerService.postStandardOrderRefundSettled).toHaveBeenCalledTimes(
      1,
    );
  });

  it('refund after upfront release claws back the released net exactly once', async () => {
    const { service, tx, holds, ledgerService, brandBalanceService } =
      buildHarness('SPLIT');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    const reserved = await service.reserveRefund(tx, {
      orderId: 'order_1',
      refundId: 'refund_2',
      reason: 'buyer refund',
    });

    expect(holds[0].status).toBe(EscrowHoldStatus.REFUND_PENDING);
    expect(reserved!.split.releasedGross.toFixed(2)).toBe('300.00');
    expect(reserved!.split.releasedCommission.toFixed(2)).toBe('30.00');
    expect(reserved!.split.releasedNet.toFixed(2)).toBe('270.00');
    expect(reserved!.split.unreleasedGross.toFixed(2)).toBe('700.00');
    expect(brandBalanceService.raiseAdjustment).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        type: 'REFUND_CLAWBACK',
        orderId: 'order_1',
        currency: 'NGN',
        sourceKey: 'standard-order-refund:refund_2',
      }),
    );
    const call = (brandBalanceService.raiseAdjustment as jest.Mock).mock
      .calls[0][1];
    expect(call.amount.toFixed(2)).toBe('270.00');
    expect(ledgerService.postStandardOrderRefundReserved).toHaveBeenCalledTimes(
      1,
    );
  });

  it('settling a refund that was never reserved is refused', async () => {
    const { service, tx } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    await expect(
      service.settleRefund(tx, {
        orderId: 'order_1',
        refundId: 'refund_3',
        captureCurrency: 'NGN',
        captureAmount: decimal(1000),
      }),
    ).rejects.toThrow('ESCROW_HOLD_NOT_REFUND_PENDING');
  });

  it('frozen hold blocks final release', async () => {
    const { service, tx, holds, ledgerService } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');
    await service.freezeHold(tx, 'order_1', 'admin_1', 'dispute');

    await service.releaseFinalPortionNow(tx, 'order_1');

    expect(holds[0].status).toBe(EscrowHoldStatus.FROZEN);
    expect(ledgerService.postStandardOrderFinalRelease).not.toHaveBeenCalled();
  });

  it('repeated finance sync does not duplicate snapshot or ledger transactions', async () => {
    const { service, tx, holds, snapshots, ledgerTransactions } =
      buildHarness('HOLD');
    const order = makeOrder();

    await service.ensureHoldsForPaidOrders(tx, [order], 1000, 'NGN');
    await service.ensureHoldsForPaidOrders(tx, [order], 1000, 'NGN');

    expect(holds).toHaveLength(1);
    expect(snapshots.size).toBe(1);
    expect(ledgerTransactions.size).toBe(1);
    expect(ledgerTransactions.has('payment:order_1')).toBe(true);
  });

  it('repeated final release does not duplicate ledger transaction', async () => {
    const { service, tx, holds, ledgerTransactions } = buildHarness('HOLD');
    await service.ensureHoldsForPaidOrders(tx, [makeOrder()], 1000, 'NGN');

    await service.releaseFinalPortionNow(tx, 'order_1');
    await service.releaseFinalPortionNow(tx, 'order_1');

    expect(holds[0].status).toBe(EscrowHoldStatus.RELEASED);
    expect(ledgerTransactions.size).toBe(2);
    expect(ledgerTransactions.has('payment:order_1')).toBe(true);
    expect(ledgerTransactions.has('final:order_1')).toBe(true);
  });
});
