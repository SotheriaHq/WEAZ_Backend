import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { CustomOrderCheckoutStatus, CustomOrderLane, CustomOrderSourceType, CustomOrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { validate as isUuid } from 'uuid';

type ResubmissionClient = Pick<Prisma.TransactionClient, 'customOrder' | 'customOrderConfiguration' | 'customOrderCheckoutSession'>;
type Source = { brandId: string; sourceType: CustomOrderSourceType; sourceId: string };
export type ExplicitResubmission = Source & { buyerId: string; predecessorId: string; checkoutIntentId?: string };

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Absence distinguishes existing ordinary/legacy snapshots. A malformed marker
// is not an ordinary request and must never receive a duplicate exemption.
export function readScopedResubmissionMarker(snapshot: unknown): string | null {
  const value = jsonRecord(snapshot);
  if (!Object.prototype.hasOwnProperty.call(value, 'resubmissionPredecessorId')) return null;
  const marker = value.resubmissionPredecessorId;
  if (typeof marker !== 'string' || !isUuid(marker)) throw new BadRequestException('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
  return marker;
}

export function readSubmittedScopedResubmissionMarker(snapshot: unknown): string | null {
  const marker = readScopedResubmissionMarker(snapshot);
  if (marker && jsonRecord(snapshot).previousOrderId !== marker) throw new BadRequestException('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
  return marker;
}

// An explicitly cancelled predecessor can own only one unconsumed resubmission
// intent at a time, irrespective of price/measurement edits. Ordinary preview
// hashes and their existing idempotency semantics are unchanged.
export function scopedResubmissionPreviewHash(buyerId: string, predecessorId: string): string {
  return createHash('sha256').update(JSON.stringify(['custom-order-resubmission-v1', buyerId, predecessorId])).digest('hex');
}

export async function lockResubmissionPredecessor(tx: Prisma.TransactionClient, predecessorId: string) {
  await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id = ${predecessorId}::uuid FOR UPDATE`;
}

/** Narrow waiting-cancellation exception; no refund, payment, or ledger mutation. */
export async function assertScopedResubmission(db: ResubmissionClient, args: ExplicitResubmission) {
  if (!isUuid(args.predecessorId)) throw new BadRequestException('CUSTOM_ORDER_PREDECESSOR_MISMATCH');
  const prior = await db.customOrder.findFirst({
    where: { id: args.predecessorId, buyerId: args.buyerId, brandId: args.brandId, sourceType: args.sourceType, sourceId: args.sourceId },
    select: { id: true, lane: true, status: true, paymentStatus: true, cancelledAt: true, activatedAt: true, checkoutIntentId: true,
      checkoutIntent: { select: { id: true, buyerId: true } },
      checkoutSession: { select: { id: true, buyerId: true, checkoutIntentId: true, customOrderId: true, status: true, paidConfirmedAt: true } },
      queueRefunds: { where: { requestKey: `custom-order:${args.predecessorId}:cancellation`, kind: 'CANCELLATION' }, select: { requestKey: true, kind: true, breakdownJson: true }, take: 2 },
    },
  });
  if (!prior) throw new NotFoundException('Cancelled source order not found');
  const linked = prior.checkoutSession;
  const cancelledWaiting = prior.lane === CustomOrderLane.TERMINAL && prior.cancelledAt instanceof Date && Number.isFinite(prior.cancelledAt.getTime()) && prior.activatedAt === null;
  const expectedPayment = (prior.status === CustomOrderStatus.REFUND_IN_PROGRESS && prior.paymentStatus === PaymentStatus.PAID) ||
    (prior.status === CustomOrderStatus.CLOSED && prior.paymentStatus === PaymentStatus.REFUNDED);
  const refund = prior.queueRefunds.length === 1 ? prior.queueRefunds[0] : null;
  // Waiting cancellation uses the exact cancellation request key without the
  // post-active refundKind marker. Unknown or post-active provenance is denied.
  const waitingRefund = refund && refund.requestKey === `custom-order:${prior.id}:cancellation` && refund.kind === 'CANCELLATION' &&
    refund.breakdownJson && typeof refund.breakdownJson === 'object' && !Array.isArray(refund.breakdownJson) &&
    !Object.prototype.hasOwnProperty.call(refund.breakdownJson, 'refundKind') &&
    ['captureAmount', 'vatAmount', 'deliveryAmount', 'garmentCharge', 'jumpCharge', 'refundAmount'].every(key => typeof jsonRecord(refund.breakdownJson)[key] === 'number' && Number.isFinite(jsonRecord(refund.breakdownJson)[key] as number));
  if (!cancelledWaiting || !expectedPayment || !waitingRefund || !prior.checkoutIntentId || prior.checkoutIntent?.id !== prior.checkoutIntentId || prior.checkoutIntent?.buyerId !== args.buyerId ||
      !linked || linked.buyerId !== args.buyerId || linked.customOrderId !== prior.id || linked.checkoutIntentId !== prior.checkoutIntentId ||
      linked.status !== CustomOrderCheckoutStatus.PAID_CONFIRMED || !(linked.paidConfirmedAt instanceof Date) || !Number.isFinite(linked.paidConfirmedAt.getTime()) || args.checkoutIntentId === prior.checkoutIntentId) {
    throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  }
  // A predecessor is never a reusable exemption for another already-placed
  // successor (even if that successor later finishes or is cancelled).
  if (await db.customOrder.findFirst({ where: { predecessorOrderId: prior.id }, select: { id: true } })) {
    throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_ALREADY_USED');
  }
  const [configurations, otherOrders] = await Promise.all([
    db.customOrderConfiguration.findMany({ where: { sourceType: args.sourceType, sourceId: args.sourceId }, select: { id: true } }),
    db.customOrder.findMany({ where: { buyerId: args.buyerId, sourceType: args.sourceType, sourceId: args.sourceId, id: { not: prior.id } }, select: { id: true, status: true, paymentStatus: true } }),
  ]);
  // Preserve all unrelated duplicate guards and fail closed on an ambiguous
  // historical order instead of treating every refund as terminal.
  if (otherOrders.some(row => row.status !== CustomOrderStatus.COMPLETED)) throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_DUPLICATE');
  if (!configurations.length) throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  const completed = new Set(otherOrders.map(row => row.id));
  const sessions = await db.customOrderCheckoutSession.findMany({ where: { buyerId: args.buyerId, checkoutIntent: { configurationId: { in: configurations.map(row => row.id) } } },
    select: { id: true, checkoutIntentId: true, customOrderId: true, status: true } });
  // Exclude only the exact finalized predecessor and exact current, unplaced
  // intent. A contradictory extra session cannot disappear in a broad filter.
  if (!sessions.some(session => session.id === linked.id && session.customOrderId === prior.id && session.checkoutIntentId === prior.checkoutIntentId && session.status === CustomOrderCheckoutStatus.PAID_CONFIRMED))
    throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_NOT_AVAILABLE');
  for (const session of sessions) {
    if (session.id === linked.id && session.customOrderId === prior.id && session.checkoutIntentId === prior.checkoutIntentId && session.status === CustomOrderCheckoutStatus.PAID_CONFIRMED) continue;
    if (args.checkoutIntentId && session.checkoutIntentId === args.checkoutIntentId && !session.customOrderId && session.status !== CustomOrderCheckoutStatus.PAID_CONFIRMED && session.status !== CustomOrderCheckoutStatus.ABANDONED) continue;
    if (session.customOrderId && completed.has(session.customOrderId) && session.status === CustomOrderCheckoutStatus.PAID_CONFIRMED) continue;
    throw new ConflictException('CUSTOM_ORDER_RESUBMISSION_DUPLICATE');
  }
  return { predecessorId: prior.id, oldIntentId: prior.checkoutIntentId, oldSessionId: linked.id };
}
