import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { ConflictException, Injectable } from '@nestjs/common';
import {
  AdminDisputeStatus,
  BrandBalanceAdjustmentType,
  EscrowHoldStatus,
  EscrowHold,
  EscrowReleaseCondition,
  OrderStatus,
  PaymentStatus,
  Prisma,
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementReleaseMode,
  SettlementSnapshot,
} from '@prisma/client';
import { BrandBalanceService } from './brand-balance.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { LedgerService, StandardRefundSplit } from './ledger.service';
import {
  SettlementCalculationInput,
  SettlementCalculatorService,
} from './settlement-calculator.service';
import { SettlementSnapshotService } from './settlement-snapshot.service';
import { loadDeliverySettlementCandidates } from './standard-order-settlement-query';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import { lockPaymentAttempt } from 'src/payment/payment-attempt-query';
import { hasActiveOrLostPaystackDispute } from './brand-financial-safety';

type OrderSettlementInput = {
  id: string;
  brandId: string;
  buyerId: string | null;
  createdAt?: Date | string | null;
  totalAmount: Prisma.Decimal | number;
  shippingCost?: Prisma.Decimal | number | null;
  discountAmount?: Prisma.Decimal | number | null;
};

const RELEASABLE: EscrowHoldStatus[] = [
  EscrowHoldStatus.HELD,
  EscrowHoldStatus.PARTIALLY_RELEASED,
];

@Injectable()
export class StandardOrderEscrowService {
  private finalReleaseCursor: { eligibleAt: Date; id: string } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly systemConfigService: SystemConfigService,
    private readonly ledgerService: LedgerService,
    private readonly settlementCalculatorService: SettlementCalculatorService,
    private readonly settlementSnapshotService: SettlementSnapshotService,
    private readonly brandBalance: BrandBalanceService,
  ) {}

  async lockHoldByOrderId(
    tx: Prisma.TransactionClient,
    orderId: string,
  ): Promise<EscrowHold | null> {
    const rows = await tx.$queryRaw<EscrowHold[]>`
      SELECT * FROM "EscrowHold" WHERE "orderId" = ${orderId}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  private async lockHoldById(
    tx: Prisma.TransactionClient,
    holdId: string,
  ): Promise<EscrowHold | null> {
    const rows = await tx.$queryRaw<EscrowHold[]>`
      SELECT * FROM "EscrowHold" WHERE id = ${holdId}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  async ensureHoldsForPaidOrders(
    tx: Prisma.TransactionClient,
    orders: OrderSettlementInput[],
    settlementAmount: Prisma.Decimal | number,
    currency: string,
    buyerConfirmationImmediate = false,
  ) {
    const settlement = new Prisma.Decimal(String(settlementAmount));
    if (!orders.length || !settlement.greaterThan(0)) {
      return;
    }

    const orderGrossAmounts = orders.map(
      (order) => new Prisma.Decimal(String(order.totalAmount ?? 0)),
    );
    const totalGross = orderGrossAmounts.reduce(
      (sum, amount) => sum.plus(amount),
      new Prisma.Decimal(0),
    );
    if (!totalGross.greaterThan(0)) {
      return;
    }

    let remainingSettlement = settlement;
    const calculationInputs: SettlementCalculationInput[] = orders.map(
      (order, index) => {
        const effectiveAt = order.createdAt
          ? new Date(order.createdAt)
          : undefined;
        const proportionalAmount =
          index === orders.length - 1
            ? remainingSettlement
            : settlement
                .times(orderGrossAmounts[index])
                .dividedBy(totalGross)
                .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
        remainingSettlement = remainingSettlement.minus(proportionalAmount);

        return {
          orderType: SettlementOrderType.STANDARD_ORDER,
          orderId: order.id,
          brandId: order.brandId,
          grossAmount: proportionalAmount.toNumber(),
          currency,
          effectiveAt:
            effectiveAt && !Number.isNaN(effectiveAt.getTime())
              ? effectiveAt
              : new Date(),
        };
      },
    );
    const calculations = await this.settlementCalculatorService.calculateBatch(
      calculationInputs,
      tx,
    );
    const snapshots =
      await this.settlementSnapshotService.createFromCalculations(
        buyerConfirmationImmediate ? calculations.map(calculation => ({ ...calculation, buyerConfirmationImmediate: true })) : calculations,
        tx,
      );
    const ordered = orders
      .map((order, index) => ({ order, snapshot: snapshots[index] }))
      .sort((left, right) => (left.order.id < right.order.id ? -1 : left.order.id > right.order.id ? 1 : 0));
    await tx.escrowHold.createMany({
      skipDuplicates: true,
      data: ordered.map(({ order, snapshot }) => ({
          orderId: order.id,
          brandId: order.brandId,
          buyerId: order.buyerId,
          totalAmount: snapshot.grossAmount,
          commissionRate: snapshot.commissionRate,
          commissionAmount: snapshot.commissionAmount,
          netBrandAmount: snapshot.brandNetAmount,
          currency,
          firstReleaseAmount: snapshot.upfrontReleaseGrossAmount,
          firstReleaseCommissionAmount: snapshot.upfrontReleaseCommissionAmount,
          firstReleaseNetAmount: snapshot.upfrontReleaseNetBrandAmount,
          secondReleaseAmount: snapshot.finalReleaseGrossAmount,
          secondReleaseCommissionAmount: snapshot.finalReleaseCommissionAmount,
          secondReleaseNetAmount: snapshot.finalReleaseNetBrandAmount,
          status: EscrowHoldStatus.HELD,
      })),
    });
    const orderIds = ordered.map(({ order }) => order.id);
    const locked = await tx.$queryRaw<EscrowHold[]>`
      SELECT * FROM "EscrowHold" WHERE "orderId" = ANY(${orderIds}::uuid[])
      ORDER BY "orderId" FOR UPDATE`;
    const holds = new Map<string, EscrowHold>();
    for (const hold of locked) if (hold.orderId) holds.set(hold.orderId, hold);
    if (holds.size !== orderIds.length)
      throw new ConflictException({
        code: 'ESCROW_HOLD_CARDINALITY_MISMATCH',
        message: 'Payment settlement could not reserve every order. Retry shortly.',
      });
    const brandIds = [...new Set(orders.map((order) => order.brandId))];
    const lockedBrands = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "_id" AS id FROM "Brand" WHERE "_id" = ANY(${brandIds}::uuid[])
      ORDER BY "_id" FOR NO KEY UPDATE`;
    if (lockedBrands.length !== brandIds.length)
      throw new ConflictException({
        code: 'ESCROW_BRAND_LOCK_MISMATCH',
        message: 'Payment settlement could not find every brand. Retry shortly.',
      });
    for (const { order, snapshot } of ordered) {
      const hold = holds.get(order.id)!;

      await this.ledgerService.postStandardOrderPaymentReceived(tx, hold);
      if (this.shouldReleaseUpfront(snapshot, hold)) {
        await this.releaseUpfrontHold(tx, hold, snapshot);
      }
    }
  }

  async releaseShipmentPortion(tx: Prisma.TransactionClient, orderId: string) {
    return this.releaseStandardOrderUpfrontPortion(tx, orderId);
  }

  async releaseStandardOrderUpfrontPortion(
    tx: Prisma.TransactionClient,
    orderId: string,
  ) {
    const hold = await this.lockHoldByOrderId(tx, orderId);
    if (
      !hold ||
      hold.firstReleasedAt ||
      !RELEASABLE.includes(hold.status) ||
      hold.firstReleaseAmount.lessThanOrEqualTo(0)
    ) {
      return hold;
    }

    const snapshot = await this.settlementSnapshotService.getByOrderId(
      orderId,
      tx,
    );
    if (!snapshot || !this.shouldReleaseUpfront(snapshot, hold)) {
      return hold;
    }

    return this.releaseUpfrontHold(tx, hold, snapshot);
  }

  private async releaseUpfrontHold(
    tx: Prisma.TransactionClient,
    hold: EscrowHold,
    snapshot: SettlementSnapshot,
  ) {
    if (
      !this.shouldReleaseUpfront(snapshot, hold) ||
      hold.firstReleaseAmount.lessThanOrEqualTo(0)
    )
      return hold;

    const nextStatus = hold.secondReleasedAt
      ? EscrowHoldStatus.RELEASED
      : EscrowHoldStatus.PARTIALLY_RELEASED;

    const updated = await tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        firstReleasedAt: new Date(),
        status: nextStatus,
      },
    });

    await this.brandBalance.lockBrand(tx, updated.brandId);
    await this.ledgerService.postStandardOrderShipmentRelease(tx, updated);
    await this.brandBalance.reconcileRecoveries(
      tx,
      updated.brandId,
      updated.currency,
      {
        orderId: updated.orderId,
      },
    );
    return updated;
  }

  /** Lock the exact current capture/order/dispute context before the buyer CAS.
   * Historical and unknown snapshots keep their original timing and branch. */
  async prepareBuyerDeliveryConfirmation(tx: Prisma.TransactionClient, orderId: string) {
    const snapshot = await this.settlementSnapshotService.getByOrderId(orderId, tx);
    if (snapshot?.buyerConfirmationImmediate !== true || snapshot.orderType !== SettlementOrderType.STANDARD_ORDER ||
      snapshot.finalReleaseTrigger !== SettlementFinalReleaseTrigger.BUYER_CONFIRMATION) return false;
    await this.lockFinalReleaseContext(tx, orderId);
    return true;
  }

  /** Called only after the explicit, actor-bound buyer receipt CAS in the same transaction. */
  async releaseBuyerConfirmedFinalPortion(tx: Prisma.TransactionClient, orderId: string, buyerId: string) {
    if (!(await this.prepareBuyerDeliveryConfirmation(tx, orderId))) {
      throw new ConflictException('ORDER_CONFIRMATION_SETTLEMENT_POLICY_CHANGED');
    }
    const order = await tx.order.findUnique({ where: { id: orderId }, select: {
      buyerId: true, status: true, paymentStatus: true, buyerConfirmedDeliveryAt: true, paymentReference: true,
    } });
    if (!order || order.buyerId !== buyerId || order.status !== OrderStatus.DELIVERED ||
      order.paymentStatus !== PaymentStatus.PAID || !order.buyerConfirmedDeliveryAt || !order.paymentReference) {
      throw new ConflictException('ORDER_CONFIRMATION_SETTLEMENT_REQUIRED');
    }
    const capture = await tx.paymentAttempt.findUnique({where:{reference:order.paymentReference},select:{
      buyerId:true, orderIds:true, subjectType:true, unifiedCheckoutManifestJson:true,
    }});
    const manifest = capture?.unifiedCheckoutManifestJson;
    if (!capture || capture.buyerId !== buyerId || !capture.orderIds.includes(orderId) ||
      capture.subjectType !== 'UNIFIED_CHECKOUT' || manifest === null || typeof manifest !== 'object' ||
      Array.isArray(manifest) || manifest.standardSettlementAdmission !== 'BUYER_CONFIRMATION_IMMEDIATE_V1') {
      throw new ConflictException('ORDER_CONFIRMATION_CAPTURE_CHANGED');
    }
    if (!(await this.lockHoldByOrderId(tx, orderId))) {
      throw new ConflictException('ORDER_SETTLEMENT_REQUIRES_REVIEW');
    }
    // Existing release path already checks actor, captured payment, refund, order/sizing/provider
    // disputes, frozen holds and exactly-once ledger posting; no provider call is made.
    const released = await this.releaseFinalPortionNow(tx, orderId, EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED);
    // An active order/sizing/provider dispute may leave a releasable hold unchanged.
    // Preserve the prior recorded delay and scheduled recovery instead of stranding
    // an already-confirmed receipt. Frozen/refund paths retain existing behavior.
    if (released && !released.secondReleasedAt && RELEASABLE.includes(released.status)) {
      return this.markBuyerDeliveryConfirmed(tx, orderId);
    }
    return released;
  }

  async markBuyerDeliveryConfirmed(
    tx: Prisma.TransactionClient,
    orderId: string,
    condition: EscrowReleaseCondition = EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED,
  ) {
    const hold = await this.lockHoldByOrderId(tx, orderId);
    if (!hold || hold.secondReleasedAt || !RELEASABLE.includes(hold.status)) {
      return hold;
    }

    const settlementHours = await this.getSettlementHoursForOrder(tx, orderId);
    return this.markDeliveryEligibility(tx, hold, settlementHours, condition);
  }

  private async markDeliveryEligibility(
    tx: Prisma.TransactionClient,
    hold: EscrowHold,
    settlementHours: number,
    condition: EscrowReleaseCondition,
  ) {
    const now = new Date();
    return tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        secondReleaseEligibleAt: new Date(
          now.getTime() + settlementHours * 60 * 60 * 1000,
        ),
        secondReleaseCondition: condition,
      },
    });
  }

  async autoConfirmDeliveredOrders() {
    const candidates = await loadDeliverySettlementCandidates(this.prisma);
    const needsFallback = candidates.some(
      (row) =>
        row.autoReleaseDays === null || row.settlementDelayHours === null,
    );
    const [fallbackDays, fallbackHours] = needsFallback
      ? await Promise.all([
          this.getAutoReleaseDays(),
          this.getSettlementHours(),
        ])
      : [0, 0];
    let confirmedCount = 0;

    for (const candidate of candidates) {
      const autoReleaseDays = candidate.autoReleaseDays ?? fallbackDays;
      const threshold = new Date(
        Date.now() - autoReleaseDays * 24 * 60 * 60 * 1000,
      );
      if (candidate.deliveredAt > threshold) {
        continue;
      }

      const confirmed = await withSecurityTransaction(this.prisma, async (tx) => {
        const updated = await tx.order.updateMany({
          where: { id: candidate.orderId!, buyerConfirmedDeliveryAt: null },
          data: { buyerConfirmedDeliveryAt: new Date() },
        });
        const hold = await this.lockHoldByOrderId(tx, candidate.orderId!);
        if (
          hold &&
          !hold.secondReleasedAt &&
          RELEASABLE.includes(hold.status)
        ) {
          await this.markDeliveryEligibility(
            tx,
            hold,
            candidate.settlementDelayHours ?? fallbackHours,
            EscrowReleaseCondition.BUYER_TIMEOUT,
          );
        }
        return updated.count > 0;
      });
      if (confirmed) confirmedCount += 1;
    }

    return confirmedCount;
  }

  async releaseEligibleFinalPortions() {
    const cursor = this.finalReleaseCursor;
    const candidates = await this.prisma.escrowHold.findMany({
      where: {
        status: { in: RELEASABLE },
        refundedAt: null,
        secondReleasedAt: null,
        secondReleaseEligibleAt: { lte: new Date() },
        ...(cursor ? { OR: [
          { secondReleaseEligibleAt: { gt: cursor.eligibleAt } },
          { secondReleaseEligibleAt: cursor.eligibleAt, id: { gt: cursor.id } },
        ] } : {}),
      },
      select: { id: true, orderId: true, secondReleaseEligibleAt: true },
      take: 200,
      orderBy: [{ secondReleaseEligibleAt: 'asc' }, { id: 'asc' }],
    });
    const last = candidates.at(-1);
    this.finalReleaseCursor = candidates.length === 200 && last?.secondReleaseEligibleAt
      ? { eligibleAt: last.secondReleaseEligibleAt, id: last.id }
      : null;

    let released = 0;
    for (const candidate of candidates) {
      const hold = await withSecurityTransaction(this.prisma, async (tx) => {
        if (candidate.orderId) await this.lockFinalReleaseContext(tx, candidate.orderId);
        return this.releaseFinalPortionByHoldId(tx, candidate.id, true);
      });
      if (hold?.secondReleasedAt) released += 1;
    }

    return released;
  }

  async releaseFinalPortionNow(
    tx: Prisma.TransactionClient,
    orderId: string,
    condition: EscrowReleaseCondition = EscrowReleaseCondition.MANUAL_ADMIN,
  ) {
    await this.lockFinalReleaseContext(tx, orderId);
    const existing = await this.lockHoldByOrderId(tx, orderId);
    if (existing?.secondReleasedAt) return null;
    if (!existing || !RELEASABLE.includes(existing.status)) return existing;

    if (!(await this.canReleaseWithoutDispute(tx, existing, false))) return existing;
    await tx.escrowHold.update({
      where: { id: existing.id },
      data: {
        secondReleaseEligibleAt: new Date(),
        secondReleaseCondition: condition,
      },
    });

    return this.releaseFinalPortionByHoldId(tx, existing.id, false);
  }

  async freezeHold(
    tx: Prisma.TransactionClient,
    orderId: string,
    frozenById: string,
    reason: string,
  ) {
    const hold = await this.lockHoldByOrderId(tx, orderId);
    if (!hold || !RELEASABLE.includes(hold.status)) {
      return hold;
    }

    return tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        status: EscrowHoldStatus.FROZEN,
        frozenAt: new Date(),
        frozenById,
        frozenReason: reason.trim().slice(0, 255),
      },
    });
  }

  async unfreezeHold(tx: Prisma.TransactionClient, orderId: string) {
    const hold = await this.lockHoldByOrderId(tx, orderId);
    if (!hold || hold.status !== EscrowHoldStatus.FROZEN) {
      return hold;
    }

    const nextStatus = hold.secondReleasedAt
      ? EscrowHoldStatus.RELEASED
      : hold.firstReleasedAt
        ? EscrowHoldStatus.PARTIALLY_RELEASED
        : EscrowHoldStatus.HELD;

    return tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        status: nextStatus,
        frozenAt: null,
        frozenById: null,
        frozenReason: null,
      },
    });
  }

  async reserveRefund(
    tx: Prisma.TransactionClient,
    params: { orderId: string; refundId: string; reason: string },
  ): Promise<{ hold: EscrowHold; split: StandardRefundSplit } | null> {
    const hold = await this.lockHoldByOrderId(tx, params.orderId);
    if (!hold) return null;
    const split = this.ledgerService.standardRefundSplit(hold);
    if (
      hold.status === EscrowHoldStatus.REFUND_PENDING ||
      hold.status === EscrowHoldStatus.REFUNDED
    ) {
      return { hold, split };
    }
    if (hold.status === EscrowHoldStatus.FORFEITED) {
      throw new Error('ESCROW_HOLD_FORFEITED');
    }

    const updated = await tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        status: EscrowHoldStatus.REFUND_PENDING,
        refundReason: params.reason.trim().slice(0, 255),
        secondReleaseEligibleAt: null,
        secondReleaseCondition: EscrowReleaseCondition.REFUND_COMPLETED,
      },
    });

    await this.brandBalance.lockBrand(tx, hold.brandId);
    await this.ledgerService.postStandardOrderRefundReserved(tx, {
      refundId: params.refundId,
      orderId: params.orderId,
      brandId: hold.brandId,
      currency: hold.currency,
      totalAmount: hold.totalAmount,
      split,
    });

    if (split.releasedNet.greaterThan(0)) {
      await this.brandBalance.raiseAdjustment(tx, {
        brandId: hold.brandId,
        type: BrandBalanceAdjustmentType.REFUND_CLAWBACK,
        amount: split.releasedNet,
        currency: hold.currency,
        reason: `Refund issued to the shopper on a released standard order (${params.reason.trim().slice(0, 120)})`,
        orderId: params.orderId,
        sourceKey: `standard-order-refund:${params.refundId}`,
      });
    }

    return { hold: updated, split };
  }

  async settleRefund(
    tx: Prisma.TransactionClient,
    params: {
      orderId: string;
      refundId: string;
      captureCurrency: string;
      captureAmount: Prisma.Decimal;
      exchangeRateSnapshotId?: string | null;
    },
  ) {
    const hold = await this.lockHoldByOrderId(tx, params.orderId);
    if (!hold) throw new Error('ESCROW_HOLD_MISSING');
    if (hold.status === EscrowHoldStatus.REFUNDED) return hold;
    if (hold.status !== EscrowHoldStatus.REFUND_PENDING) {
      throw new Error('ESCROW_HOLD_NOT_REFUND_PENDING');
    }
    const updated = await tx.escrowHold.update({
      where: { id: hold.id },
      data: { status: EscrowHoldStatus.REFUNDED, refundedAt: new Date() },
    });
    await this.ledgerService.postStandardOrderRefundSettled(tx, {
      refundId: params.refundId,
      orderId: params.orderId,
      currency: hold.currency,
      totalAmount: hold.totalAmount,
      captureCurrency: params.captureCurrency,
      captureAmount: params.captureAmount,
      exchangeRateSnapshotId: params.exchangeRateSnapshotId,
    });
    return updated;
  }

  async getReleasedBalance(brandId: string, currency = 'NGN') {
    const [row] = await this.prisma.$queryRaw<
      Array<{ released: Prisma.Decimal }>
    >`
      SELECT COALESCE(SUM(
        CASE WHEN "firstReleasedAt" IS NOT NULL THEN "firstReleaseNetAmount" ELSE 0 END +
        CASE WHEN "secondReleasedAt" IS NOT NULL THEN "secondReleaseNetAmount" ELSE 0 END), 0) AS released
      FROM "EscrowHold"
      WHERE "brandId" = ${brandId}::uuid AND currency = ${currency}
        AND status NOT IN ('REFUNDED', 'REFUND_PENDING') AND "refundedAt" IS NULL`;
    return new Prisma.Decimal(row?.released ?? 0);
  }

  private shouldReleaseUpfront(
    snapshot: {
      orderType: SettlementOrderType;
      releaseMode: SettlementReleaseMode;
      upfrontReleaseEnabled: boolean;
      upfrontReleaseGrossAmount: Prisma.Decimal;
    },
    hold: {
      firstReleasedAt: Date | null;
      status: EscrowHoldStatus;
    },
  ) {
    return (
      snapshot.orderType === SettlementOrderType.STANDARD_ORDER &&
      snapshot.releaseMode === SettlementReleaseMode.SPLIT_RELEASE &&
      snapshot.upfrontReleaseEnabled &&
      new Prisma.Decimal(snapshot.upfrontReleaseGrossAmount).greaterThan(0) &&
      !hold.firstReleasedAt &&
      RELEASABLE.includes(hold.status)
    );
  }

  private async lockFinalReleaseContext(tx: Prisma.TransactionClient, orderId: string) {
    const head = await tx.order.findUnique({ where: { id: orderId }, select: { paymentReference: true } });
    if (head?.paymentReference) await lockPaymentAttempt(tx, head.paymentReference);
    await tx.$queryRaw`SELECT "_id" FROM "Order" WHERE "_id" = ${orderId}::uuid FOR UPDATE`;
    const current = await tx.order.findUnique({ where: { id: orderId }, select: { paymentReference: true } });
    if (current?.paymentReference !== head?.paymentReference) throw new ConflictException('ORDER_PAYMENT_REFERENCE_CHANGED');
    await lockForTransaction(tx, `order-dispute-${orderId.toLowerCase()}`);
  }

  private async canReleaseWithoutDispute(tx: Prisma.TransactionClient, hold: EscrowHold, scheduled: boolean) {
    if (!hold.orderId || hold.refundedAt) return false;
    const order = await tx.order.findUnique({ where: { id: hold.orderId }, select: {
      brandId: true, buyerId: true, status: true, paymentStatus: true, paymentReference: true, buyerConfirmedDeliveryAt: true,
    } });
    if (!order || order.brandId !== hold.brandId || order.buyerId !== hold.buyerId || order.paymentStatus !== PaymentStatus.PAID) return false;
    if (scheduled) {
      const historicalAuthority = hold.secondReleaseCondition === EscrowReleaseCondition.MANUAL_ADMIN ||
        hold.secondReleaseCondition === EscrowReleaseCondition.DISPUTE_RESOLVED;
      const receiptCondition = hold.secondReleaseCondition === EscrowReleaseCondition.BUYER_DELIVERY_CONFIRMED ||
        hold.secondReleaseCondition === EscrowReleaseCondition.BUYER_TIMEOUT;
      if (!historicalAuthority && (!receiptCondition || order.status !== OrderStatus.DELIVERED || !order.buyerConfirmedDeliveryAt)) return false;
    }
    const disputes = await tx.dispute.findMany({ where: { targetId: hold.orderId, status: { in: [
      AdminDisputeStatus.OPEN, AdminDisputeStatus.ASSIGNED, AdminDisputeStatus.IN_PROGRESS, AdminDisputeStatus.REOPENED,
    ] } }, select: { targetType: true } });
    if (disputes.some(dispute => dispute.targetType.trim().toUpperCase() === 'ORDER')) return false;
    if (await tx.sizingDispute.findFirst({ where: { orderItem: { orderId: hold.orderId }, status: { in: ['OPEN', 'IN_PROGRESS'] } }, select: { id: true } })) return false;
    if (order.paymentReference) {
      const capture = await tx.paymentAttempt.findUnique({ where: { reference: order.paymentReference }, select: { status: true, responseSnapshot: true } });
      if (!capture || !['PAID', 'PARTIALLY_REFUNDED'].includes(capture.status) || hasActiveOrLostPaystackDispute(capture.responseSnapshot)) return false;
    }
    return true;
  }

  private async releaseFinalPortionByHoldId(
    tx: Prisma.TransactionClient,
    holdId: string,
    requireEligible: boolean,
  ) {
    const hold = await this.lockHoldById(tx, holdId);
    if (requireEligible && hold?.secondReleasedAt) return null;
    if (
      !hold ||
      hold.secondReleasedAt ||
      !RELEASABLE.includes(hold.status) ||
      (requireEligible &&
        (!hold.secondReleaseEligibleAt ||
          hold.secondReleaseEligibleAt.getTime() > Date.now()))
    ) {
      return hold;
    }

    if (!(await this.canReleaseWithoutDispute(tx, hold, requireEligible))) return hold;
    const updated = await tx.escrowHold.update({
      where: { id: hold.id },
      data: {
        secondReleasedAt: new Date(),
        status: EscrowHoldStatus.RELEASED,
      },
    });

    await this.brandBalance.lockBrand(tx, updated.brandId);
    if (updated.secondReleaseAmount.greaterThan(0)) {
      await this.ledgerService.postStandardOrderFinalRelease(tx, updated);
    }
    await this.brandBalance.reconcileRecoveries(
      tx,
      updated.brandId,
      updated.currency,
      {
        orderId: updated.orderId,
      },
    );

    return updated;
  }

  private async getSettlementHoursForOrder(
    tx: Prisma.TransactionClient,
    orderId: string,
  ) {
    const snapshot = await this.settlementSnapshotService.getByOrderId(
      orderId,
      tx,
    );
    if (snapshot) {
      return snapshot.settlementDelayHours;
    }
    return this.getSettlementHours();
  }

  private async getSettlementHours() {
    return this.systemConfigService.getNumber(
      'finance.standardEscrow.settlementHours',
    );
  }

  private async getAutoReleaseDays() {
    return this.systemConfigService.getNumber(
      'finance.standardEscrow.autoReleaseDays',
    );
  }
}
