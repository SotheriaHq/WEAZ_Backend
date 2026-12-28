import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { loadBrandPosition } from 'src/finance/brand-position-query';

type Money = Prisma.Decimal | number | string;
type Credit = {
  id: string;
  amount: Money;
  createdAt: Date;
  transaction: {
    referenceType: string | null;
    referenceId: string | null;
    idempotencyKey: string;
    type: string;
  } | null;
  payoutSourceAllocations: { amount: Money }[];
};
const zero = () => new Prisma.Decimal(0);
const decimal = (amount: Money) => new Prisma.Decimal(amount);
const positive = (amount: Prisma.Decimal) => Prisma.Decimal.max(0, amount);
function fail(): never {
  throw new BadRequestException('Payout source attribution requires reconciliation. No payout was reserved.');
}
const keyOf = (orderId: string | null, customOrderId: string | null) =>
  orderId && !customOrderId ? `ORDER:${orderId}` :
    customOrderId && !orderId ? `CUSTOMORDER:${customOrderId}` : null;

type Source = { id: string; orderKey: string; stage: number; createdAt: Date; available: Prisma.Decimal };

/**
 * Only brands with a recorded refund clawback use this path. Existing source
 * reservations are immutable history. A historical release credit is capped
 * by its current authoritative release stage; the refund adjustment itself is
 * NOT a second debit. Recovery explicitly linked to another earned order then
 * consumes that order's surviving source capacity.
 *
 * The recovery records identify an order, not a stage. Within that order we
 * retain FIFO allocation (shipment/acceptance before final on tied timestamps).
 * Unexplained totals are not allocated to an arbitrary source.
 * The caller holds the brand lock, and the new pending payout is already in tx.
 */
export async function refundAdjustedPayoutSources(
  tx: Prisma.TransactionClient,
  brandId: string,
  currency: string,
  creditEntries: Credit[],
  frozenOrderIds: ReadonlySet<string>,
  requestedAmount: number,
): Promise<Map<string, Prisma.Decimal> | null> {
  const adjustments = await tx.brandBalanceAdjustment.findMany({
    where: { brandId, currency, type: 'REFUND_CLAWBACK', status: { not: 'WAIVED' } },
    select: { orderId: true, customOrderId: true, recoveries: {
      select: { orderId: true, customOrderId: true, currency: true, amount: true },
    } },
  });
  if (!adjustments.length) return null;

  const [holds, allocations] = await Promise.all([
    tx.escrowHold.findMany({ where: { brandId, currency }, select: {
      orderId: true, status: true, refundedAt: true,
      firstReleasedAt: true, firstReleaseNetAmount: true,
      secondReleasedAt: true, secondReleaseNetAmount: true,
    } }),
    tx.customOrderLedgerAllocation.findMany({ where: { customOrder: { brandId }, currency }, select: {
      customOrderId: true, allocationType: true, status: true, netBrandAmount: true,
    } }),
  ]);
  const byOrder = new Map(holds.map(row => [row.orderId, row]));
  const byCustomStage = new Map(allocations.map(row => [`${row.customOrderId}:${row.allocationType}`, row]));
  const stages = new Set<string>();
  const sources: Source[] = [];
  const bySource = new Map<string, Prisma.Decimal>();

  for (const credit of creditEntries) {
    const t = credit.transaction;
    const reference = String(t?.referenceType ?? '').toUpperCase();
    const id = t?.referenceId;
    let cap = zero(), stage = 0;
    if (!t || !id) fail();
    // A payout reversal restores the wallet; it is not a new source earning.
    // Current paid/active reservations and aggregate reconciliation below
    // determine whether the original credit is available again.
    if (reference === 'PAYOUT' && t.type === 'REVERSAL') continue;
    if (t.type !== 'ESCROW_RELEASE') fail();
    if (reference === 'ORDER') {
      const hold = byOrder.get(id);
      if (!hold) fail();
      const prefix = `ledger:order:${id}:`;
      if (t.idempotencyKey === prefix + 'shipment_release') {
        stage = 0;
        if (hold.firstReleasedAt) cap = decimal(hold.firstReleaseNetAmount);
      } else if (t.idempotencyKey === prefix + 'final_release') {
        stage = 1;
        if (hold.secondReleasedAt) cap = decimal(hold.secondReleaseNetAmount);
      } else fail();
      if (hold.refundedAt || ['REFUNDED', 'REFUND_PENDING'].includes(hold.status)) cap = zero();
    } else if (reference === 'CUSTOMORDER') {
      const prefix = `ledger:custom-order:${id}:`;
      const customStage = t.idempotencyKey === prefix + 'acceptance_release' ? 'BRAND_ACCEPTANCE_PORTION' :
        t.idempotencyKey === prefix + 'jump_release' ? 'JUMP_FEE' :
        t.idempotencyKey === prefix + 'final_release' ? 'FINAL_COMPLETION_PORTION' : null;
      if (!customStage) fail();
      stage = customStage === 'BRAND_ACCEPTANCE_PORTION' ? 0 : customStage === 'JUMP_FEE' ? 1 : 2;
      const allocation = byCustomStage.get(`${id}:${customStage}`);
      if (!allocation) fail();
      if (['PAYOUT_ELIGIBLE', 'PAID_OUT'].includes(allocation.status) && !frozenOrderIds.has(id)) {
        cap = decimal(allocation.netBrandAmount);
      }
    } else fail();

    const orderKey = `${reference}:${id}`;
    const stageKey = `${orderKey}:${stage}`;
    if (stages.has(stageKey) || cap.isNegative() || cap.gt(decimal(credit.amount))) fail();
    stages.add(stageKey);
    const reserved = credit.payoutSourceAllocations.reduce((sum, row) => sum.plus(row.amount), zero());
    if (reserved.isNegative() || reserved.gt(decimal(credit.amount))) fail();
    const source = { id: credit.id, orderKey, stage, createdAt: credit.createdAt, available: positive(cap.minus(reserved)) };
    sources.push(source);
  }

  // Sum non-self recoveries once. A recovery on the refunded order itself
  // cannot be subtracted again: its own release cap has already been reduced.
  // If it actually recovered from other available earnings, the final exact
  // aggregate comparison refuses the unidentified source instead of guessing.
  const recoveredByOrder = new Map<string, Prisma.Decimal>();
  for (const adjustment of adjustments) {
    const origin = keyOf(adjustment.orderId, adjustment.customOrderId);
    if (!origin) fail();
    for (const recovery of adjustment.recoveries) {
      const source = keyOf(recovery.orderId, recovery.customOrderId);
      if (!source || recovery.currency !== currency || !decimal(recovery.amount).gt(0)) fail();
      if (source === origin) continue;
      recoveredByOrder.set(source, (recoveredByOrder.get(source) ?? zero()).plus(recovery.amount));
    }
  }
  for (const [orderKey, amount] of recoveredByOrder) {
    const candidates = sources.filter(source => source.orderKey === orderKey)
      .sort((a,b) => +a.createdAt - +b.createdAt || a.stage - b.stage || a.id.localeCompare(b.id));
    if (!candidates.length) fail();
    let remaining = amount;
    for (const source of candidates) {
      const taken = Prisma.Decimal.min(source.available, remaining);
      source.available = source.available.minus(taken);
      remaining = remaining.minus(taken);
    }
    // A later refund can reduce the donor's cap to zero. Do not charge its
    // historical recovery to an unrelated source; aggregate proof below
    // must still account for the exact present position.
  }
  for (const source of sources) bySource.set(source.id, source.available);
  const sourceTotal = sources.reduce((sum, source) => sum.plus(source.available), zero());
  const { position } = await loadBrandPosition(tx, brandId, currency);
  const expectedAvailable = position.plus(requestedAmount);
  if (!sourceTotal.equals(expectedAvailable) || expectedAvailable.lt(requestedAmount)) fail();
  return bySource;
}
