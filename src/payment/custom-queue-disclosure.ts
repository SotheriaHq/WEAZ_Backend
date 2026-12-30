import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { CustomOrderQueueService } from 'src/custom-orders/queue/custom-order-queue.service';

export const CUSTOM_QUEUE_DISCLOSURE_VERSION = 'CUSTOM_QUEUE_WAIT_V1';
// Keep either unknown marker visible so a conflicting session/intent version
// is never normalized back to the supported version or legacy absence.
export function resolveStoredQueueDisclosureVersion(session: string | null | undefined, intent: string | null | undefined): string | null {
  const markers=[session,intent].filter((value): value is string => value != null);
  return markers.find(value=>value!==CUSTOM_QUEUE_DISCLOSURE_VERSION) ?? markers[0] ?? null;
}
export const customQueueDisclosureRequired = () => process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED?.trim().toLowerCase() === 'true';
type Db = PrismaService | Prisma.TransactionClient;
type Advisory = 'CAPACITY_AVAILABLE_NOW' | 'WAIT_EXPECTED' | 'UNAVAILABLE';
export type CustomQueueDisclosureLine = {
  lineId: string; intentId: string; brandId: string; brandName: string | null;
  intentDigest: string; intentExpiresAt: Date; currency: string; lineTotalMinor: number;
  jumpFeeMinor: number; prioritySelected: boolean;
};
type Fact = Omit<CustomQueueDisclosureLine, 'intentExpiresAt'> & {
  advisory: Advisory; protectedUpNext: boolean; waitingCount: number;
  priorityAvailable: boolean;
};
export type QueueDisclosureOffer = {
  buyerId: string; version: string; paymentPolicyVersion: string; currency: string;
  totalMinor: number; expiresAt: Date; digest: string; facts: Fact[];
};
export type CustomQueueDisclosureAcceptance = { quoteId: string; version: string; digest: string; accepted: true };
export type QueueDisclosureResponse = {
  status: 'AVAILABLE'; required: boolean; quoteId: string; version: string; paymentPolicyVersion: string;
  digest: string; expiresAt: string; quotedAt: string;
  terms: typeof CUSTOM_QUEUE_DISCLOSURE_TERMS;
  lines: Array<Pick<Fact, 'lineId'|'brandId'|'brandName'|'advisory'|'protectedUpNext'|'waitingCount'|'prioritySelected'|'priorityAvailable'|'jumpFeeMinor'|'lineTotalMinor'|'currency'>>;
} | { status:'UNAVAILABLE'; required:boolean; reason:'QUEUE_ADVISORY_UNAVAILABLE' };

export const CUSTOM_QUEUE_DISCLOSURE_TERMS = {
  waitingDays: 42, retainOpensHoursBeforeExpiry: 48, retainClosesHoursBeforeExpiry: 12,
  cancellationVatWithheld: true, garmentDeductionPercent: 10, jumpDeductionPercent: 10,
  deliveryRefundedInFull: true, paidPriorityPercent: 20, maxConsecutivePriorityPromotions: 2,
  capturedBeforeActive: true, laneAndDatesNotGuaranteed: true,
  // Display-only terms for the existing shopper-choice fee boundary; no fee/refund execution here.
  paidJumpOptional: true, shopperCancellationProcessingFeeRefunded: false,
  companyCausedPaymentRecoverySeparatePolicy: true,
} as const;

export function queueDisclosureRequote(): ConflictException {
  return new ConflictException({ code: 'CUSTOM_QUEUE_DISCLOSURE_REQUOTE_REQUIRED',
    message: 'Review the current custom-order waiting and payment terms again before paying.' });
}
export const unavailableQueueDisclosure = (): QueueDisclosureResponse => ({
  status: 'UNAVAILABLE', required: customQueueDisclosureRequired(), reason: 'QUEUE_ADVISORY_UNAVAILABLE',
});
const positiveMinor = (value:number, allowZero=false) => Number.isSafeInteger(value) && value >= (allowZero ? 0 : 1);

export async function buildQueueDisclosureOffer(db: Db, queue: CustomOrderQueueService,
  input: { buyerId:string; lines:CustomQueueDisclosureLine[]; currency:string; totalMinor:number;
    paymentPolicyVersion:string; contextDigest:string; now:Date; expiresAt:Date }, lockBrands=false): Promise<QueueDisclosureOffer | null> {
  if (!input.lines.length || input.lines.length > 100 || !input.paymentPolicyVersion ||
    !/^[a-f0-9]{64}$/.test(input.contextDigest) || !positiveMinor(input.totalMinor) || !Number.isFinite(input.now.getTime())) return null;
  const unique = new Set(input.lines.map(line => line.lineId));
  if (unique.size !== input.lines.length || new Set(input.lines.map(line => line.intentId)).size !== input.lines.length ||
    input.lines.some(line => !line.brandId || !line.intentId || !line.lineId || line.currency !== input.currency ||
      !/^[a-f0-9]{64}$/.test(line.intentDigest) || !positiveMinor(line.lineTotalMinor) ||
      !positiveMinor(line.jumpFeeMinor,true) || line.prioritySelected !== (line.jumpFeeMinor > 0) ||
      line.jumpFeeMinor > line.lineTotalMinor || line.intentExpiresAt <= input.now)) return null;
  const brands = [...new Set(input.lines.map(line => line.brandId))].sort();
  if (lockBrands) for (const brandId of brands) await queue.lockBrand(db as Prisma.TransactionClient, brandId);
  const facts:Fact[] = [];
  for (const brandId of brands) {
    const selected = input.lines.filter(line => line.brandId === brandId);
    const [capacity, counts] = await Promise.all([
      queue.capacity(db, brandId, input.now),
      db.customOrder.groupBy({ by:['lane'], where:{brandId,lane:{in:['PENDING','UP_NEXT','ACTIVE']}}, _count:true }),
    ]);
    const count = (lane:string) => counts.find(row => row.lane === lane)?._count ?? 0;
    const waitingCount = count('PENDING') + count('UP_NEXT');
    const protectedUpNext = count('UP_NEXT') > 0;
    const slots = capacity.active === null ? Infinity : Math.max(0, capacity.active - count('ACTIVE'));
    const priorityAvailable = Boolean(capacity.queueJumpAllowed && capacity.brand.queueJumpEnabled && capacity.intakeAllowed &&
      (waitingCount > 0 || slots === 0));
    const advisory:Advisory = !capacity.intakeAllowed || selected.some(line=>line.prioritySelected&&!priorityAvailable)
      ? 'UNAVAILABLE' : waitingCount > 0 || slots < selected.length ? 'WAIT_EXPECTED' : 'CAPACITY_AVAILABLE_NOW';
    for (const {intentExpiresAt: _,...line} of selected) facts.push({...line,advisory,protectedUpNext,waitingCount,priorityAvailable});
  }
  facts.sort((a,b)=>a.lineId.localeCompare(b.lineId));
  const expiresAt = new Date(Math.min(input.expiresAt.getTime(), ...input.lines.map(line=>line.intentExpiresAt.getTime())));
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= input.now) return null;
  const material = facts.map(fact=>({lineId:fact.lineId,intentId:fact.intentId,brandId:fact.brandId,
    intentDigest:fact.intentDigest,currency:fact.currency,lineTotalMinor:fact.lineTotalMinor,jumpFeeMinor:fact.jumpFeeMinor,
    prioritySelected:fact.prioritySelected,priorityAvailable:fact.prioritySelected?fact.priorityAvailable:null,
    advisory:fact.advisory}));
  const digest = createHash('sha256').update(JSON.stringify({buyerId:input.buyerId,
    version:CUSTOM_QUEUE_DISCLOSURE_VERSION,paymentPolicyVersion:input.paymentPolicyVersion,currency:input.currency,
    totalMinor:input.totalMinor,contextDigest:input.contextDigest,terms:CUSTOM_QUEUE_DISCLOSURE_TERMS,lines:material})).digest('hex');
  return { buyerId:input.buyerId,version:CUSTOM_QUEUE_DISCLOSURE_VERSION,paymentPolicyVersion:input.paymentPolicyVersion,
    currency:input.currency,totalMinor:input.totalMinor,expiresAt,digest,facts };
}

export async function issueQueueDisclosure(db: Db, offer: QueueDisclosureOffer, now:Date): Promise<QueueDisclosureResponse> {
  if (offer.facts.some(fact=>fact.advisory === 'UNAVAILABLE')) return unavailableQueueDisclosure();
  // Retain at most the short-lived nonce/digest, not another copy of private checkout data.
  await db.customQueueDisclosureQuote.deleteMany({where:{buyerId:offer.buyerId,expiresAt:{lte:now}}});
  const row=await db.customQueueDisclosureQuote.create({data:{buyerId:offer.buyerId,version:offer.version,
    materialDigest:offer.digest,expiresAt:offer.expiresAt}});
  return {status:'AVAILABLE',required:customQueueDisclosureRequired(),quoteId:row.id,
    version:offer.version,paymentPolicyVersion:offer.paymentPolicyVersion,digest:offer.digest,
    quotedAt:now.toISOString(),expiresAt:offer.expiresAt.toISOString(),terms:CUSTOM_QUEUE_DISCLOSURE_TERMS,
    lines:offer.facts.map(({intentId:_,intentDigest:__,...fact})=>fact)};
}

export async function assertQueueDisclosure(db:Db, offer:QueueDisclosureOffer|null,
  acceptance:CustomQueueDisclosureAcceptance|undefined, now:Date) {
  if (!offer || !acceptance || acceptance.accepted !== true || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(acceptance.quoteId) || acceptance.version !== offer.version ||
      acceptance.digest !== offer.digest || offer.facts.some(fact=>fact.advisory==='UNAVAILABLE')) throw queueDisclosureRequote();
  const row = await db.customQueueDisclosureQuote.findFirst({where:{id:acceptance.quoteId,buyerId:offer.buyerId,
    version:offer.version,materialDigest:offer.digest,expiresAt:{gt:now},acceptedAt:null,checkoutSessionId:null}});
  if (!row) throw queueDisclosureRequote();
  return row;
}

export async function consumeQueueDisclosure(tx:Prisma.TransactionClient, offer:QueueDisclosureOffer,
  acceptance:CustomQueueDisclosureAcceptance, checkoutSessionId:string, now:Date) {
  if (acceptance.accepted !== true || acceptance.version !== offer.version || acceptance.digest !== offer.digest ||
      offer.facts.some(fact=>fact.advisory==='UNAVAILABLE')) throw queueDisclosureRequote();
  const result = await tx.customQueueDisclosureQuote.updateMany({where:{id:acceptance.quoteId,buyerId:offer.buyerId,
    version:offer.version,materialDigest:offer.digest,expiresAt:{gt:new Date(Math.max(now.getTime(),Date.now()))},acceptedAt:null,checkoutSessionId:null},
    data:{acceptedAt:now,checkoutSessionId}});
  if (result.count !== 1) throw queueDisclosureRequote();
  return {quoteId:acceptance.quoteId,version:offer.version,paymentPolicyVersion:offer.paymentPolicyVersion,
    digest:offer.digest,acceptedAt:now.toISOString(),currency:offer.currency,totalMinor:offer.totalMinor,
    terms:CUSTOM_QUEUE_DISCLOSURE_TERMS,lines:offer.facts.map(({intentDigest:_,...fact})=>fact)};
}

export function requireQueueDisclosureOffer(offer:QueueDisclosureOffer|null):QueueDisclosureOffer {
  if (!offer) throw new ServiceUnavailableException('Custom order waiting terms are unavailable. Refresh checkout.');
  return offer;
}
