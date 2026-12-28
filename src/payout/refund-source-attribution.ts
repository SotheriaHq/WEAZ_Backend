import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { loadBrandPosition, RESERVED_PAYOUT_STATUSES } from 'src/finance/brand-position-query';

type Money = Prisma.Decimal | number | string;
type Credit = {
  id: string;
  amount: Money;
  balanceAfter: Money;
  account: { code: string; currency: string; type: string };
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

type SourceAllocation = {
  available: Prisma.Decimal;
  escrowHoldId: string | null;
  releaseStage: 'SHIPMENT_PORTION' | 'FINAL_PORTION' | null;
};
type Source = SourceAllocation & {
  id: string;
  orderKey: string;
  cap: Prisma.Decimal;
  refundCap: Prisma.Decimal;
  original: Prisma.Decimal;
  reserved: Prisma.Decimal;
  walletRecovery: Prisma.Decimal;
};

/**
 * Only brands with a recorded refund clawback use this path. Existing source
 * reservations are immutable history. A historical release credit is capped
 * by its current authoritative release stage; the refund adjustment itself is
 * NOT a second debit. Recovery explicitly linked to another earned order then
 * consumes that order's surviving source capacity.
 *
 * A recovery record identifies the triggering order, not proof of its funding.
 * Require its amount to match the immutable credit wallet balance trace, per
 * source stage. This avoids transaction timestamp ordering and never infers
 * a stage or an unrelated source from the aggregate alone.
 * The caller holds the brand lock, and the new pending payout is already in tx.
 */
export async function refundAdjustedPayoutSources(
  tx: Prisma.TransactionClient,
  brandId: string,
  currency: string,
  payoutId: string,
  creditEntries: Credit[],
  frozenOrderIds: ReadonlySet<string>,
  requestedAmount: number,
): Promise<Map<string, SourceAllocation> | null> {
  const adjustments = await tx.brandBalanceAdjustment.findMany({
    where: { brandId, currency, type: 'REFUND_CLAWBACK' },
    select: { orderId: true, customOrderId: true, amount: true, recoveredAmount: true, recoveries: {
      select: { orderId: true, customOrderId: true, currency: true, amount: true },
    } },
  });
  if (!adjustments.length) return null;

  const [holds, allocations, previousPayouts] = await Promise.all([
    tx.escrowHold.findMany({ where: { brandId, currency }, select: {
      id: true, orderId: true, status: true, refundedAt: true,
      firstReleasedAt: true, firstReleaseNetAmount: true,
      secondReleasedAt: true, secondReleaseNetAmount: true,
    } }),
    tx.customOrderLedgerAllocation.findMany({ where: { customOrder: { brandId }, currency }, select: {
      customOrderId: true, allocationType: true, status: true, netBrandAmount: true,
    } }),
    tx.payout.findMany({ where: {
      id: { not: payoutId }, brandId, currency, status: { in: [...RESERVED_PAYOUT_STATUSES, 'PAID'] },
    }, select: { amount: true, ledgerSourceAllocations: { select: { ledgerEntryId: true, amount: true, currency: true, escrowHoldId: true, releaseStage: true } } } }),
  ]);
  const knownCredits = new Set(creditEntries.map(credit => credit.id));
  const priorReservedByCredit = new Map<string, Prisma.Decimal>();
  const priorMetadata = new Map<string, Array<{ escrowHoldId: string | null; releaseStage: string | null }>>();
  for (const payout of previousPayouts) {
    let total = zero();
    for (const allocation of payout.ledgerSourceAllocations) {
      if (allocation.currency !== currency || !decimal(allocation.amount).gt(0) || !knownCredits.has(allocation.ledgerEntryId)) fail();
      total = total.plus(allocation.amount);
      const metadata = priorMetadata.get(allocation.ledgerEntryId) ?? [];
      metadata.push({ escrowHoldId: allocation.escrowHoldId, releaseStage: allocation.releaseStage });
      priorMetadata.set(allocation.ledgerEntryId, metadata);
      priorReservedByCredit.set(allocation.ledgerEntryId, (priorReservedByCredit.get(allocation.ledgerEntryId) ?? zero()).plus(allocation.amount));
    }
    if (!total.equals(payout.amount)) fail();
  }
  const byOrder = new Map(holds.map(row => [row.orderId, row]));
  const byCustomStage = new Map(allocations.map(row => [`${row.customOrderId}:${row.allocationType}`, row]));
  const stages = new Set<string>();
  const sources: Source[] = [];
  const bySource = new Map<string, SourceAllocation>();

  for (const credit of creditEntries) {
    if (credit.account?.code !== `BRAND_WALLET:${brandId}` || credit.account.currency !== currency || credit.account.type !== 'LIABILITY' || !decimal(credit.amount).isFinite() || !decimal(credit.amount).gt(0)) fail();
    const t = credit.transaction;
    const reference = String(t?.referenceType ?? '').toUpperCase();
    const id = t?.referenceId;
    let cap = zero(), stage = 0;
    let escrowHoldId: string | null = null;
    let releaseStage: SourceAllocation['releaseStage'] = null;
    if (!t || !id) fail();
    // A payout reversal restores the wallet; it is not a new source earning.
    // Current paid/active reservations and aggregate reconciliation below
    // determine whether the original credit is available again.
    if (reference === 'PAYOUT' && t.type === 'REVERSAL') {
      if (priorReservedByCredit.has(credit.id)) fail();
      continue;
    }
    if (t.type !== 'ESCROW_RELEASE') fail();
    if (reference === 'ORDER') {
      const hold = byOrder.get(id);
      if (!hold) fail();
      const prefix = `ledger:order:${id}:`;
      if (t.idempotencyKey === prefix + 'shipment_release') {
        stage = 0;
        releaseStage = 'SHIPMENT_PORTION';
        if (hold.firstReleasedAt) cap = decimal(hold.firstReleaseNetAmount);
      } else if (t.idempotencyKey === prefix + 'final_release') {
        stage = 1;
        releaseStage = 'FINAL_PORTION';
        if (hold.secondReleasedAt) cap = decimal(hold.secondReleaseNetAmount);
      } else fail();
      escrowHoldId = hold.id;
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
      if (['PAYOUT_ELIGIBLE', 'PAID_OUT'].includes(allocation.status)) {
        cap = decimal(allocation.netBrandAmount);
      }
    } else fail();

    if ((priorMetadata.get(credit.id) ?? []).some(previous => previous.escrowHoldId !== escrowHoldId || previous.releaseStage !== releaseStage)) fail();
    const orderKey = `${reference}:${id}`;
    const stageKey = `${orderKey}:${stage}`;
    if (stages.has(stageKey) || cap.isNegative() || cap.gt(decimal(credit.amount))) fail();
    stages.add(stageKey);
    const reserved = credit.payoutSourceAllocations.reduce((sum, row) => sum.plus(row.amount), zero());
    const original = decimal(credit.amount);
    if (reserved.isNegative() || reserved.gt(original) || !reserved.equals(priorReservedByCredit.get(credit.id) ?? zero())) fail();
    if (credit.balanceAfter == null || !decimal(credit.balanceAfter).isFinite()) fail();
    // Wallet liability credits increase balance; only the portion that
    // actually fills a negative pre-credit wallet is proven debt recovery.
    const walletRecovery = Prisma.Decimal.min(original, positive(original.minus(credit.balanceAfter)));
    const refundCap = cap;
    if (reference === 'CUSTOMORDER' && frozenOrderIds.has(id)) cap = zero();
    const source = { id: credit.id, orderKey, cap, refundCap, original, reserved, walletRecovery,
      escrowHoldId, releaseStage, available: positive(cap.minus(reserved)) };
    sources.push(source);
  }

  // Reverse completeness: a missing ledger credit cannot cancel an
  // unexplained recovery in the aggregate. Every positive eligible release
  // stage must be represented by its exact canonical wallet credit.
  for (const hold of holds) {
    if (hold.refundedAt || ['REFUNDED', 'REFUND_PENDING'].includes(hold.status)) continue;
    if (hold.firstReleasedAt && decimal(hold.firstReleaseNetAmount).gt(0) && (!hold.orderId || !stages.has(`ORDER:${hold.orderId}:0`))) fail();
    if (hold.secondReleasedAt && decimal(hold.secondReleaseNetAmount).gt(0) && (!hold.orderId || !stages.has(`ORDER:${hold.orderId}:1`))) fail();
  }
  for (const allocation of allocations) {
    if (!['PAYOUT_ELIGIBLE', 'PAID_OUT'].includes(allocation.status) || !decimal(allocation.netBrandAmount).gt(0) || frozenOrderIds.has(allocation.customOrderId)) continue;
    const stage = allocation.allocationType === 'BRAND_ACCEPTANCE_PORTION' ? 0 : allocation.allocationType === 'JUMP_FEE' ? 1 : allocation.allocationType === 'FINAL_COMPLETION_PORTION' ? 2 : null;
    if (stage == null || !stages.has(`CUSTOMORDER:${allocation.customOrderId}:${stage}`)) fail();
  }

  // Sum non-self recoveries once. A recovery on the refunded order itself
  // cannot be subtracted again: its own release cap has already been reduced.
  // If it actually recovered from other available earnings, the final exact
  // aggregate comparison refuses the unidentified source instead of guessing.
  const recoveredByOrder = new Map<string, Prisma.Decimal>();
  const clawbackByOrigin = new Map<string, Prisma.Decimal>();
  const selfRecoveredByOrigin = new Map<string, Prisma.Decimal>();
  for (const adjustment of adjustments) {
    const origin = keyOf(adjustment.orderId, adjustment.customOrderId);
    if (!origin || !decimal(adjustment.amount).gt(0) || decimal(adjustment.recoveredAmount).isNegative() || decimal(adjustment.recoveredAmount).gt(adjustment.amount)) fail();
    clawbackByOrigin.set(origin, (clawbackByOrigin.get(origin) ?? zero()).plus(adjustment.amount));
    let recorded = zero();
    for (const recovery of adjustment.recoveries) {
      const source = keyOf(recovery.orderId, recovery.customOrderId);
      if (!source || recovery.currency !== currency || !decimal(recovery.amount).gt(0)) fail();
      recorded = recorded.plus(recovery.amount);
      if (source === origin) {
        selfRecoveredByOrigin.set(origin, (selfRecoveredByOrigin.get(origin) ?? zero()).plus(recovery.amount));
        continue;
      }
      recoveredByOrder.set(source, (recoveredByOrder.get(source) ?? zero()).plus(recovery.amount));
    }
    if (!recorded.equals(adjustment.recoveredAmount)) fail();
  }
  const reductionByOrder = new Map<string, Prisma.Decimal>();
  for (const source of sources) {
    reductionByOrder.set(source.orderKey, (reductionByOrder.get(source.orderKey) ?? zero()).plus(source.original.minus(source.refundCap)));
  }
  for (const [origin, clawback] of clawbackByOrigin) {
    if (!clawback.equals(reductionByOrder.get(origin) ?? zero())) fail();
    const self = selfRecoveredByOrigin.get(origin) ?? zero();
    const unreservedOriginal = sources.filter(source => source.orderKey === origin)
      .reduce((sum, source) => sum.plus(positive(source.original.minus(source.reserved).minus(source.walletRecovery))), zero());
    if (self.gt(unreservedOriginal)) fail();
  }
  for (const [orderKey, reduction] of reductionByOrder) {
    if (!reduction.equals(clawbackByOrigin.get(orderKey) ?? zero())) fail();
  }
  // A negative-fill credit with surviving capacity is not free earnings
  // merely because the recovery record is absent, self-labelled or waived.
  // Only a fully depleted current source can safely have no donor proof.
  for (const source of sources) {
    if (source.available.gt(0) && source.walletRecovery.gt(0) && !recoveredByOrder.has(source.orderKey)) fail();
  }
  for (const [orderKey, amount] of recoveredByOrder) {
    const candidates = sources.filter(source => source.orderKey === orderKey);
    if (!candidates.length) fail();
    const proven = candidates.reduce((sum, source) => sum.plus(source.walletRecovery), zero());
    if (!proven.equals(amount)) fail();
    for (const source of candidates) {
      // Existing reservations cannot consume the same historical credit as
      // verified recovery. A reduced cap reflects a later authoritative
      // refund; never shift historical recovery to an unrelated source.
      if (source.reserved.plus(source.walletRecovery).gt(source.original)) fail();
      source.available = positive(source.cap.minus(source.reserved).minus(source.walletRecovery));
    }
  }
  for (const source of sources) bySource.set(source.id, {
    available: source.available, escrowHoldId: source.escrowHoldId, releaseStage: source.releaseStage,
  });
  const sourceTotal = sources.reduce((sum, source) => sum.plus(source.available), zero());
  const { position } = await loadBrandPosition(tx, brandId, currency);
  const expectedAvailable = position.plus(requestedAmount);
  if (!sourceTotal.equals(expectedAvailable) || expectedAvailable.lt(requestedAmount)) fail();
  return bySource;
}
