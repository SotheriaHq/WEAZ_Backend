import { ConflictException } from '@nestjs/common';
import type { PaymentAttempt, Prisma } from '@prisma/client';
import { approvedPaystackHostedUrl } from './paystack-transport';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { readShopperPilot } from './standard-delivery-pilot';
import { paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';

const WINDOW_MS = 5 * 60 * 1000;
const ENABLED = 'STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED';
const SCOPE = 'STANDARD_DELIVERY_LATE_CAPTURE_TEST_SCOPE';
const fields = ['permitId','shopperId','sellerId','variantId','quoteId','merchant'] as const;
type Scope = Record<typeof fields[number],string>;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const rejected = () => new ConflictException('The exact late-capture test checkout is no longer eligible');

function readScope(env: NodeJS.ProcessEnv): Scope | null {
  if (env[ENABLED] !== 'true' || env.APP_ENV?.trim().toLowerCase() !== 'sit' ||
    env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit') return null;
  try {
    const raw=env[SCOPE] ?? '';
    const config=JSON.parse(raw);
    if (!config || typeof config !== 'object' || Array.isArray(config) ||
      Object.keys(config).length !== fields.length ||
      JSON.stringify(Object.fromEntries(fields.map(key=>[key,config[key]])))!==raw ||
      fields.some(k=>typeof config[k]!=='string' || (k !== 'merchant' && !uuid.test(config[k]))) ||
      config.merchant!==paystackMerchant(env) || config.merchant!==env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID ||
      env.PAYSTACK_CUSTOMER_FEE_POLICY!==PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
      !sandboxActorAllowed(config.shopperId,env)) return null;
    return config as Scope;
  } catch { return null; }
}
export type LateTestBoundScope = Scope & {
  checkoutSessionId: string; reference: string; destinationId: string;
  provider: string; providerMode: string; currency: string; channel: string;
  hostedCardOnly: boolean; reservedSingleStandardLine: boolean; admittedAt: Date;
};
type BoundDb = Pick<Prisma.TransactionClient,'standardDeliveryPilotPermit'>;
export type LateTestWindow = Readonly<{ scope: Scope; reference: string; checkoutSessionId: string; deadline: Date }>;

/**
 * Called exclusively inside the normal admission transaction AFTER bindShopperPilot
 * consumes the exact independently issued one-use permit. This is a duration override
 * for one accepted quote, not a new payment authority or a terminal-state transition.
 */
export async function exactLateTestWindow(db: BoundDb, bound: LateTestBoundScope,
  env: NodeJS.ProcessEnv=process.env): Promise<LateTestWindow|null> {
  const configured=readScope(env);
  if (!configured || configured.permitId!==bound.permitId) return null;
  if (fields.some(k=>configured[k]!==bound[k]) ||
    bound.destinationId!=='ng-la' || bound.provider!=='PAYSTACK' || bound.providerMode!=='live' ||
    bound.currency!=='NGN' || bound.channel!=='CARD' || !bound.hostedCardOnly || !bound.reservedSingleStandardLine ||
    !uuid.test(bound.checkoutSessionId) || !/^TH-UC-[0-9]+-[a-f0-9]{8}$/.test(bound.reference) ||
    !Number.isFinite(bound.admittedAt.getTime())) throw rejected();
  const permit=await db.standardDeliveryPilotPermit.findUnique({where:{id:configured.permitId}});
  const checkedAt=new Date();
  if (!permit || permit.shopperId!==bound.shopperId || permit.sellerId!==bound.sellerId ||
    permit.variantId!==bound.variantId || permit.merchant!==bound.merchant ||
    permit.quoteId!==bound.quoteId || permit.checkoutSessionId!==bound.checkoutSessionId ||
    permit.reference!==bound.reference || permit.revokedAt || permit.issuedAt>bound.admittedAt ||
    permit.expiresAt<=checkedAt || bound.admittedAt>checkedAt || checkedAt.getTime()>=bound.admittedAt.getTime()+WINDOW_MS) throw rejected();
  return Object.freeze({scope:Object.freeze(configured),reference:bound.reference,
    checkoutSessionId:bound.checkoutSessionId,deadline:new Date(bound.admittedAt.getTime()+WINDOW_MS)});
}

export function lateTestWindowAudit(window: LateTestWindow, ordinaryDeadline: Date) {
  return {version:1, permitId:window.scope.permitId, shopperId:window.scope.shopperId,
    sellerId:window.scope.sellerId, variantId:window.scope.variantId, quoteId:window.scope.quoteId,
    merchant:window.scope.merchant, reference:window.reference, checkoutSessionId:window.checkoutSessionId,
    ordinaryHoldDeadlineAt:ordinaryDeadline.toISOString(), holdDeadlineAt:window.deadline.toISOString()};
}

/** Original attempt must already be locked by the caller. No stock counters or
 * state transitions are made here; the normal scheduler owns terminal release.
 * The reservation duration is updated in this same transaction as both others. */
export async function confirmExactLateTestWindow(tx: Prisma.TransactionClient, bound: LateTestBoundScope,
  attempt: PaymentAttempt, originalExpiry: Date, originalHoldDeadline: Date,
  env: NodeJS.ProcessEnv=process.env): Promise<LateTestWindow|null> {
  let window: LateTestWindow|null;
  try { window=await exactLateTestWindow(tx,bound,env); }
  catch (error) { if (error instanceof ConflictException) return null; throw error; }
  if (!window || attempt.status!=='PROCESSING' || attempt.subjectType!=='UNIFIED_CHECKOUT' ||
    attempt.buyerId!==bound.shopperId || attempt.reference!==bound.reference ||
    attempt.checkoutSessionId!==bound.checkoutSessionId || attempt.provider!=='PAYSTACK' ||
    attempt.providerMode!=='test' || attempt.paystackMerchantId!==bound.merchant || attempt.paystackEnvironment!=='test' ||
    attempt.currency!=='NGN' || attempt.providerReference || attempt.providerTransactionId || attempt.providerAccessCode ||
    attempt.holdReleasedAt || attempt.orderIds.length || attempt.customOrderId ||
    attempt.expiresAt?.getTime()!==originalExpiry.getTime() ||
    attempt.holdDeadlineAt?.getTime()!==originalHoldDeadline.getTime()) return null;
  const snapshot=attempt.responseSnapshot;
  if (!snapshot || typeof snapshot!=='object' || Array.isArray(snapshot) ||
    snapshot.gatewayInitializationStatus!=='PENDING') return null;
  const boundPermit=await tx.standardDeliveryPilotPermit.findUnique({where:{id:bound.permitId}});
  if (!boundPermit) return null;
  await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${boundPermit.issuedById}::uuid FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM "StandardDeliveryPilotPermit" WHERE id=${bound.permitId}::uuid FOR SHARE`;
  const livePermit=await readShopperPilot(tx,bound.shopperId);
  if (!livePermit || livePermit.id!==window.scope.permitId || livePermit.reference!==bound.reference ||
    livePermit.quoteId!==bound.quoteId || livePermit.checkoutSessionId!==bound.checkoutSessionId ||
    livePermit.sellerId!==bound.sellerId || livePermit.variantId!==bound.variantId || livePermit.merchant!==bound.merchant) return null;
  await tx.$queryRaw`SELECT id FROM "CheckoutSession" WHERE id=${bound.checkoutSessionId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "InventoryReservation" WHERE "checkoutSessionId"=${bound.checkoutSessionId}::uuid FOR UPDATE`;
  const session=await tx.checkoutSession.findUnique({where:{id:bound.checkoutSessionId},
    include:{lines:true,inventoryReservations:true}});
  await tx.$queryRaw`SELECT id FROM "StandardDeliveryCheckoutQuote" WHERE id=${bound.quoteId}::uuid FOR SHARE`;
  const quote=await tx.standardDeliveryCheckoutQuote.findUnique({where:{id:bound.quoteId}});
  const events=await tx.paymentEvent.findMany({where:{paymentAttemptId:attempt.id,type:'STANDARD_DELIVERY_PILOT_BOUND'},
    take:2,select:{source:true,processedAt:true,payload:true}});
  if (!session || session.buyerId!==bound.shopperId || session.status!=='PAYMENT_PROCESSING' ||
    session.expiresAt.getTime()!==originalExpiry.getTime() || session.lines.length!==1 ||
    session.inventoryReservations.length!==1 || !quote || quote.buyerId!==bound.shopperId ||
    quote.checkoutSessionId!==bound.checkoutSessionId || !quote.acceptedAt || quote.acceptedAt>=quote.expiresAt ||
    quote.acceptedAt<livePermit.issuedAt || quote.acceptedAt.getTime()>=window.deadline.getTime() ||
    events.length!==1 || events[0].source!=='standard-delivery-pilot' || !events[0].processedAt ||
    events[0].processedAt<quote.acceptedAt || events[0].processedAt>=livePermit.expiresAt) return null;
  const object=(value:unknown):Record<string,unknown>=>value && typeof value==='object' && !Array.isArray(value)
    ? value as Record<string,unknown> : {};
  const request=object(attempt.requestSnapshot);
  let exactNet:bigint;
  try { exactNet=toExactMinorUnits(attempt.amount,'NGN'); } catch { return null; }
  const binding=object(events[0].payload),summary=object(session.summaryJson),offer=object(quote.offer),terms=object(offer.terms);
  const selected=Array.isArray(terms.lines) && terms.lines.length===1 ? object(terms.lines[0]) : {};
  const delivery=Array.isArray(quote.windows) && quote.windows.length===1 ? object(quote.windows[0]) : {};
  if (binding.pilotPermitId!==bound.permitId || binding.reference!==bound.reference || binding.quoteId!==bound.quoteId ||
    summary.standardDeliveryQuoteId!==bound.quoteId || offer.quoteId!==bound.quoteId ||
    terms.version!==2 || terms.buyerId!==bound.shopperId || terms.currency!=='NGN' ||
    terms.feePolicyVersion!==PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY || request.customerFeePolicy!==PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
    typeof terms.netMinor!=='number' || !Number.isSafeInteger(terms.netMinor) || terms.netMinor<=0 ||
    typeof terms.feeMinor!=='number' || !Number.isSafeInteger(terms.feeMinor) || terms.feeMinor<0 ||
    typeof terms.grossMinor!=='number' || !Number.isSafeInteger(terms.grossMinor) ||
    terms.grossMinor!==terms.netMinor+terms.feeMinor || exactNet!==BigInt(terms.netMinor) ||
    selected.sellerId!==bound.sellerId || selected.variantId!==bound.variantId || selected.quantity!==1 ||
    delivery.sellerId!==bound.sellerId || delivery.destinationId!=='ng-la') return null;
  const line=session.lines[0],reservation=session.inventoryReservations[0];
  if (line.lineType!=='STANDARD_ITEM' || line.status!=='RESERVED' || line.brandId!==bound.sellerId ||
    line.quantity!==1 || selected.itemId!==line.productId || line.orderId || line.customOrderId || reservation.checkoutSessionLineId!==line.id ||
    reservation.productId!==line.productId || reservation.productVariantId!==bound.variantId ||
    reservation.quantity!==1 || reservation.status!=='RESERVED' || reservation.releasedAt || reservation.committedAt ||
    reservation.expiresAt.getTime()!==originalExpiry.getTime() || Date.now()>=window.deadline.getTime()) return null;
  const changed=await tx.inventoryReservation.updateMany({where:{id:reservation.id,status:'RESERVED',
    expiresAt:originalExpiry,releasedAt:null,committedAt:null},data:{expiresAt:window.deadline}});
  if (changed.count!==1) return null;
  return window;
}

export function expectedLateTestHostedCard(result: {
  gateway:unknown; providerReference?:unknown; channel?:unknown; status:unknown;
  nextAction?:{type?:unknown}; expiresAt?:unknown; bankAccount?:unknown;
  providerAccessCode?:unknown; authorizationUrl?:unknown;
}, reference:string):boolean {
  return result.gateway==='PAYSTACK' && result.providerReference===reference && result.channel==='CARD' &&
    result.status==='REQUIRES_ACTION' && result.nextAction?.type==='INLINE_POPUP' &&
    !result.expiresAt && !result.bankAccount && typeof result.providerAccessCode==='string' &&
    Boolean(result.providerAccessCode.trim()) && Boolean(approvedPaystackHostedUrl(result.authorizationUrl));
}
