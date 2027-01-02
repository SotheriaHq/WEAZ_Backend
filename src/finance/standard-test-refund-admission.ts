/** Exact SIT-only, owner-approved standard shopper cancellation refund.
 * A protected runtime scope is not a global REFUND switch. No provider POST
 * is possible without the existing durable canonical refund lease, current
 * selected approver authority, one APPLIED capture and a one-use audit marker.
 * Configuration is deliberately absent by default and owner provisioning is
 * a separate reviewed operation. The protected host adapter must verify the
 * personally posted exact owner commitment, stable owner ID, unedited comment,
 * release, runtime and expiry before setting this configuration. */
import { Prisma, StandardOrderRefund } from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { paystackMerchant, sandboxActorAllowed } from '../common/utils/paystack-secret';
import { toExactMinorUnits } from '../common/utils/money.util';
import { selectedSitSuperAdminBindingAuthSelect, selectedSitSuperAdminEffectiveDeadline } from '../auth/access/selected-sit-superadmin-normal-authority';
import { presentPaymentBreakdown } from '../payment/payment-breakdown';
import type { RefundCapture, RefundTarget } from './refund-provider.client';

type Tx = Prisma.TransactionClient;
type Row = StandardOrderRefund & {capture: RefundCapture; buyerId: string | null};
const EVENT = 'SIT_EXACT_STANDARD_TEST_REFUND_ADMITTED';
const SOURCE = 'standard-order-refunds';
const deny = (): never => { throw new ConflictException('SIT_EXACT_STANDARD_TEST_REFUND_REQUIRES_RECONCILIATION'); };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ref = /^[A-Za-z0-9_:-]{1,120}$/;
const digits = /^[1-9][0-9]{0,14}$/;
const hex = /^[a-f0-9]{64}$/;
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const keys = ['version','orderId','attemptId','permitId','buyerId','sellerId','variantId','reference','transactionId','merchantId','currency','netMinor','feeMinor','grossMinor','approverId','approverBindingId','approverAuthVersion','ownerNonceDigest','ownerCommentId','approvalDigest','issuedAt','expiresAt'] as const;
export type StandardTestRefundScope = {
  version: 'aru-standard-test-refund-v1'; orderId: string; attemptId: string; permitId: string;
  buyerId: string; sellerId: string; variantId: string; reference: string; transactionId: string;
  merchantId: string; currency: 'NGN'; netMinor: string; feeMinor: string; grossMinor: string;
  approverId: string; approverBindingId: string; approverAuthVersion: number; ownerNonceDigest: string; ownerCommentId: string; approvalDigest: string;
  issuedAt: string; expiresAt: string;
};
export function standardTestRefundOwnerCommitment(s:Omit<StandardTestRefundScope,'approvalDigest'>|StandardTestRefundScope) {
  const v=s as unknown as Record<string,unknown>;
  return createHash('sha256').update(JSON.stringify(keys.filter(k=>k!=='approvalDigest'&&k!=='ownerCommentId').map(k=>v[k]))).digest('hex');
}
const validDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s;
export function readStandardTestRefundScope(env=process.env, now=Date.now()): StandardTestRefundScope | null {
  if (env.APP_ENV!=='sit' || env.PAYSTACK_DEPLOYMENT!=='sit' || env.PAYSTACK_EXECUTION_SUSPENDED!=='false' ||
      env.PAYSTACK_REFUND_ENABLED!=='false' || env.PAYSTACK_STANDARD_TEST_REFUND_ENABLED!=='true' ||
      !Number.isFinite(now) || !env.PAYSTACK_STANDARD_TEST_REFUND_SCOPE) return null;
  try {
    const raw=env.PAYSTACK_STANDARD_TEST_REFUND_SCOPE;
    if(raw.length>4096)return null;
    const s=JSON.parse(raw) as StandardTestRefundScope;
    if(!s || Object.keys(s).length!==keys.length || keys.some(k=>!Object.prototype.hasOwnProperty.call(s,k)) ||
       // Canonical compact serialization rejects duplicate, reordered and unknown keys.
       JSON.stringify(Object.fromEntries(keys.map(k=>[k,s[k]])))!==raw ||
       s.version!=='aru-standard-test-refund-v1' || s.currency!=='NGN' ||
       [s.orderId,s.attemptId,s.permitId,s.buyerId,s.sellerId,s.variantId,s.approverId,s.approverBindingId].some(v=>typeof v!=='string'||!uuid.test(v)) ||
       typeof s.reference!=='string'||!ref.test(s.reference)||typeof s.transactionId!=='string'||!digits.test(s.transactionId)||
       typeof s.merchantId!=='string'||!digits.test(s.merchantId)||
       [s.netMinor,s.feeMinor,s.grossMinor].some(v=>typeof v!=='string'||!digits.test(v)) ||
       BigInt(s.netMinor)+BigInt(s.feeMinor)!==BigInt(s.grossMinor) ||
       !Number.isSafeInteger(s.approverAuthVersion)||s.approverAuthVersion<0||
       typeof s.ownerNonceDigest!=='string'||!hex.test(s.ownerNonceDigest)||typeof s.ownerCommentId!=='string'||!/^[1-9][0-9]{0,19}$/.test(s.ownerCommentId)||
       typeof s.approvalDigest!=='string'||!hex.test(s.approvalDigest)||s.approvalDigest!==standardTestRefundOwnerCommitment(s)||
       !validDate(s.issuedAt)||!validDate(s.expiresAt)||
       Date.parse(s.issuedAt)>now||now>=Date.parse(s.expiresAt)||
       Date.parse(s.expiresAt)-Date.parse(s.issuedAt)>15*60_000||
       paystackMerchant(env)!==s.merchantId||!sandboxActorAllowed(s.buyerId,env))return null;
    return Object.freeze(s);
  }catch{return null;}
}
const digest=(s:StandardTestRefundScope)=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
const same=(a:StandardTestRefundScope,b:StandardTestRefundScope)=>digest(a)===digest(b);
export type StandardTestRefundAdmission = Readonly<{kind:'standard-sit-refund-v1';scope:StandardTestRefundScope;scopeDigest:string;refundId:string;leaseToken:string;preparedAt:number;validUntil:number}>;
type ClockSample={trustedMs:number;dbMs:number;wallMs:number;monoMs:number};
const POST_MARGIN_MS=10_000;
const prepared=new WeakMap<StandardTestRefundAdmission,ClockSample>();
const verified=new WeakMap<StandardTestRefundAdmission,{wallMs:number;monoMs:number}>();
const submitted=new WeakSet<StandardTestRefundAdmission>();
const freshPostAuthorization=new WeakMap<StandardTestRefundAdmission,ClockSample&{deadline:number}>();
function elapsedSince(sample:{wallMs:number;monoMs:number}) {
  const wall=Date.now(),mono=performance.now(),elapsed=mono-sample.monoMs;
  if(![wall,mono,elapsed].every(Number.isFinite)||wall<sample.wallMs||elapsed<0)return deny();
  return {wall,elapsed};
}
function conservativeNow(sample:ClockSample) {
  const {wall,elapsed}=elapsedSince(sample);
  return Math.max(wall,sample.trustedMs+elapsed);
}
export function isStandardTestRefundAdmission(v: unknown): v is StandardTestRefundAdmission {
  return object(v).kind==='standard-sit-refund-v1';
}
function captureMatches(c:RefundCapture,s:StandardTestRefundScope) {
  const proof=presentPaymentBreakdown(c); const request=object(c.requestSnapshot); const response=object(c.responseSnapshot);
  return c.provider==='PAYSTACK'&&c.providerMode==='test'&&c.paystackEnvironment==='test'&&
    c.paystackMerchantId===s.merchantId&&c.providerTransactionId===s.transactionId&&c.reference===s.reference&&
    c.status==='PAID'&&c.currency==='NGN'&&!c.refundByTransactionId&&
    typeof request.customerFeeAcceptedAt==='string'&&request.customerFeeLegacyReconciled!==true&&
    response.hasActivePaystackDispute!==true&&response.hasLostPaystackChargeback!==true&&
    proof?.evidence==='VERIFIED'&&String(proof.transactionNetMinor)===s.netMinor&&
    String(proof.processingFeeMinor)===s.feeMinor&&String(proof.totalDebitedMinor)===s.grossMinor&&
    toExactMinorUnits(c.amount,'NGN')===BigInt(s.netMinor);
}
export function checkedStandardAdmissionGross(c:RefundCapture,a:StandardTestRefundAdmission):bigint {
  const clock=prepared.get(a);if(!clock)return deny();
  const now=conservativeNow(clock),s=readStandardTestRefundScope(process.env,now);
  if(!s||!same(s,a.scope)||now>=a.validUntil||!captureMatches(c,s))return deny();
  return BigInt(s.grossMinor);
}
export function markStandardAdmissionVerified(c:RefundCapture,a:StandardTestRefundAdmission) {
  checkedStandardAdmissionGross(c,a); verified.set(a,{wallMs:Date.now(),monoMs:performance.now()});
}
export function markStandardAdmissionSubmitted(c:RefundCapture,t:RefundTarget,a:StandardTestRefundAdmission) {
  checkedStandardAdmissionGross(c,a);
  const when=verified.get(a),authorized=freshPostAuthorization.get(a);
  if(submitted.has(a)||!when||!authorized)return deny();
  const now=conservativeNow(authorized),s=readStandardTestRefundScope(process.env,now);
  if(!s||!same(s,a.scope)||elapsedSince(when).elapsed>60_000||elapsedSince(authorized).elapsed>10_000||
    now+POST_MARGIN_MS>=authorized.deadline||c.sandboxSubjectId!==a.scope.buyerId||
    t.currency!=='NGN'||toExactMinorUnits(t.amount,'NGN')!==BigInt(a.scope.netMinor))return deny();
  submitted.add(a);
}
async function trustedNow(tx:Tx):Promise<ClockSample> {
  const startWall=Date.now(),startMono=performance.now();
  const [value]=await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AS now`;
  const db=value?.now instanceof Date?value.now.getTime():NaN,wallMs=Date.now(),monoMs=performance.now(),elapsed=monoMs-startMono;
  if(![db,startWall,startMono,wallMs,monoMs,elapsed].every(Number.isFinite)||wallMs<startWall||elapsed<0||elapsed>5000||Math.abs(db-wallMs)>30_000)return deny();
  // Add the entire measured sampling duration, which upper-bounds time since
  // the database's sample. Monotonic elapsed time then carries that offset
  // through the provider verification and very short POST admission gate.
  return {trustedMs:Math.max(db+elapsed,wallMs,startWall+elapsed),dbMs:db,wallMs,monoMs};
}
async function currentAuthority(tx:Tx,s:StandardTestRefundScope) {
  // NOWAIT observes concurrent reauthorization/revocation without lock inversion.
  await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${s.approverId}::uuid FOR SHARE NOWAIT`;
  const u=await tx.user.findUnique({where:{id:s.approverId},select:{status:true,role:true,authVersion:true,mustResetPassword:true,selectedSitSuperAdminBinding:selectedSitSuperAdminBindingAuthSelect}});
  const clock=await trustedNow(tx),now=clock.trustedMs;
  const current=readStandardTestRefundScope(process.env,now);
  if(!current||!same(current,s))return deny();
  if(!u||u.status!=='ACTIVE'||u.role!=='SuperAdmin'||u.authVersion!==s.approverAuthVersion||u.mustResetPassword||u.selectedSitSuperAdminBinding?.id!==s.approverBindingId)return deny();
  const deadline=selectedSitSuperAdminEffectiveDeadline(u.selectedSitSuperAdminBinding,now);
  if(deadline===null||!Number.isFinite(deadline)||now>=deadline||Date.parse(s.expiresAt)>deadline)return deny();
  return {deadline:Math.min(deadline,Date.parse(s.expiresAt)),now,clock};
}
export async function hasStandardTestRefundAdmission(tx:Pick<Tx,'paymentEvent'>,attemptId:string) {
  return (await tx.paymentEvent.count({where:{paymentAttemptId:attemptId,type:EVENT}}))>0;
}
async function exactContext(tx:Tx,row:Row,s:StandardTestRefundScope,leaseToken:string) {
  if(row.orderId!==s.orderId||row.paymentAttemptId!==s.attemptId||row.buyerId!==s.buyerId||
    row.trigger!=='SHOPPER_CANCEL'||row.actorId!==s.buyerId||row.reason!=='SHOPPER_CANCELLED_IN_WINDOW'||
    row.requestKey!==`standard-order:${s.orderId}:refund`||row.status!=='SUBMITTING'||
    row.leaseToken!==leaseToken||row.attempts!==1||row.submissionGeneration!==0||row.providerRefundId||
    row.provider!=='PAYSTACK'||row.currency!=='NGN'||toExactMinorUnits(row.amount,'NGN')!==BigInt(s.netMinor)||
    !captureMatches(row.capture,s))return deny();
  const [order,permit,attempt,hold,captures,orders,refunds,customRefunds,recovery,captureRefunds,identities]=await Promise.all([
    tx.order.findUnique({where:{id:s.orderId}}),tx.standardDeliveryPilotPermit.findUnique({where:{id:s.permitId}}),
    tx.paymentAttempt.findUnique({where:{id:s.attemptId},select:{buyerId:true,checkoutSessionId:true,status:true,reference:true,providerTransactionId:true,orderIds:true}}),
    tx.escrowHold.findUnique({where:{orderId:s.orderId}}),
    tx.paymentCaptureEvidence.findMany({where:{paymentAttemptId:s.attemptId},take:2}),
    tx.order.count({where:{paymentReference:s.reference}}),
    tx.standardOrderRefund.count({where:{paymentAttemptId:s.attemptId}}),
    tx.customOrderQueueRefund.count({where:{paymentAttemptId:s.attemptId}}),
    tx.lateCaptureRecovery.count({where:{paymentAttemptId:s.attemptId}}),
    tx.paymentCaptureRefund.count({where:{paymentAttemptId:s.attemptId}}),
    tx.providerRefundIdentity.count({where:{paymentAttemptId:s.attemptId}})
  ]);
  const terms=object(order?.acceptedStandardSellerTerms);
  if(!order||order.buyerId!==s.buyerId||order.brandId!==s.sellerId||order.paymentReference!==s.reference||
    order.status!=='CANCELLED'||order.paymentStatus!=='PAID'||order.currency!=='NGN'||order.cancellationWindow!=='24h'||
    row.createdAt.getTime()<Math.max(order.createdAt.getTime(),Date.parse(s.issuedAt))||row.createdAt.getTime()>=order.createdAt.getTime()+24*3600_000||
    toExactMinorUnits(order.totalAmount,'NGN')!==BigInt(s.netMinor)||
    !permit||permit.id!==s.permitId||permit.shopperId!==s.buyerId||permit.sellerId!==s.sellerId||
    permit.variantId!==s.variantId||permit.merchant!==s.merchantId||permit.reference!==s.reference||!permit.quoteId||!permit.checkoutSessionId||
    !attempt||attempt.status!=='PAID'||attempt.buyerId!==s.buyerId||attempt.reference!==s.reference||
    attempt.providerTransactionId!==s.transactionId||attempt.checkoutSessionId!==permit.checkoutSessionId||
    attempt.orderIds.length!==1||attempt.orderIds[0]!==s.orderId||order.unifiedCheckoutSessionId!==permit.checkoutSessionId||
    terms.version!==1||terms.pilotPermitId!==s.permitId||terms.quoteId!==permit.quoteId||terms.checkoutSessionId!==permit.checkoutSessionId||
    terms.paymentAttemptId!==s.attemptId||terms.sellerId!==s.sellerId||terms.cancellationWindow!=='24h'||
    typeof terms.cancellationPolicyVersion!=='string'||!terms.cancellationPolicyVersion||
    typeof terms.returnsPolicyVersion!=='string'||!terms.returnsPolicyVersion||
    !hold||hold.id!==row.escrowHoldId||hold.status!=='REFUND_PENDING'||hold.frozenAt||hold.firstReleasedAt||hold.secondReleasedAt||
    hold.brandId!==s.sellerId||hold.currency!=='NGN'||toExactMinorUnits(hold.totalAmount,'NGN')!==BigInt(s.netMinor)||
    captures.length!==1||captures[0].disposition!=='APPLIED'||captures[0].provider!=='PAYSTACK'||
    captures[0].environment!=='test'||captures[0].paystackMerchantId!==s.merchantId||
    captures[0].providerTransactionId!==s.transactionId||captures[0].reference!==s.reference||
    captures[0].currency!=='NGN'||captures[0].amountMinor!==BigInt(s.grossMinor)||
    captures[0].createdAt<permit.issuedAt||captures[0].createdAt>=permit.expiresAt||
    orders!==1||refunds!==1||customRefunds||recovery||captureRefunds||identities)return deny();
  const bound=await tx.paymentEvent.findMany({where:{paymentAttemptId:s.attemptId,type:'STANDARD_DELIVERY_PILOT_BOUND'},take:2});
  const evidence=object(bound[0]?.payload);
  if(bound.length!==1||bound[0].source!=='standard-delivery-pilot'||!bound[0].processedAt||
    bound[0].processedAt<permit.issuedAt||bound[0].processedAt>=permit.expiresAt||
    (permit.revokedAt&&permit.revokedAt<=bound[0].processedAt)||
    evidence.pilotPermitId!==s.permitId||evidence.quoteId!==permit.quoteId||evidence.reference!==s.reference)return deny();
  return currentAuthority(tx,s);
}
/** Existing canonical capture+order+refund locks held by caller. */
export async function prepareStandardTestRefundAdmission(tx:Tx,row:Row,leaseToken:string):Promise<StandardTestRefundAdmission|null>{
  if(await hasStandardTestRefundAdmission(tx,row.paymentAttemptId))return deny();
  const s=readStandardTestRefundScope();
  if(!s||(s.orderId!==row.orderId&&s.attemptId!==row.paymentAttemptId))return null;
  if(s.orderId!==row.orderId||s.attemptId!==row.paymentAttemptId)return deny();
  const time=await exactContext(tx,row,s,leaseToken);
  const a=Object.freeze({kind:'standard-sit-refund-v1' as const,scope:s,scopeDigest:digest(s),refundId:row.id,leaseToken,preparedAt:time.now,validUntil:Math.min(time.deadline,time.now+120_000)});
  await tx.paymentEvent.create({data:{paymentAttemptId:s.attemptId,type:EVENT,source:SOURCE,payload:{refundId:row.id,scopeDigest:a.scopeDigest,approvalDigest:s.approvalDigest,ownerCommentId:s.ownerCommentId,ownerNonceDigest:s.ownerNonceDigest,reference:s.reference,netMinor:s.netMinor,grossMinor:s.grossMinor}}});
  prepared.set(a,time.clock);return a;
}
/** Fresh current lock/approval immediately before provider POST, no network in transaction. */
export async function authorizeStandardTestRefundPost(tx:Tx,row:Row,a:StandardTestRefundAdmission){
  const s=readStandardTestRefundScope();
  const clock=prepared.get(a);
  if(!s||!clock||!same(s,a.scope)||conservativeNow(clock)>=a.validUntil||row.id!==a.refundId)return deny();
  const events=await tx.paymentEvent.findMany({where:{paymentAttemptId:s.attemptId,type:EVENT},take:2});
  const payload=object(events[0]?.payload);
  if(events.length!==1||events[0].source!==SOURCE||payload.refundId!==a.refundId||
     payload.scopeDigest!==a.scopeDigest||payload.approvalDigest!==s.approvalDigest||payload.ownerCommentId!==s.ownerCommentId||payload.ownerNonceDigest!==s.ownerNonceDigest)return deny();
  const time=await exactContext(tx,row,s,a.leaseToken),deadline=Math.min(a.validUntil,time.deadline);
  if(time.clock.dbMs<clock.dbMs||time.clock.wallMs<clock.wallMs||time.clock.monoMs<clock.monoMs)return deny();
  // A shorter second sampling duration can have a smaller conservative upper
  // bound even when raw clocks are monotonic. Carry forward the larger bound.
  const postClock={...time.clock,trustedMs:Math.max(time.clock.trustedMs,conservativeNow(clock))};
  if(conservativeNow(postClock)+POST_MARGIN_MS>=deadline)return deny();
  freshPostAuthorization.set(a,{...postClock,deadline});
}
