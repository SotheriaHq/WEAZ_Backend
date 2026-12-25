import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { readIsolatedRefundScope } from './isolated-refund-profile';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import type { PrismaService } from 'src/prisma/prisma.service';
import { bindObservedIsolatedStage } from 'src/finance/isolated-commerce-stage-observations';
import { lockIsolatedCommerceStage } from 'src/finance/isolated-commerce-stage-authority';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, AdminAuditAction } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { paystackExecutionEnabled, paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { presentPaymentBreakdown, PaymentBreakdownAttempt } from 'src/payment/payment-breakdown';
import { isPaymentReviewActive } from 'src/payment/payment-review-state';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import type { QueueRefundContext } from 'src/custom-orders/queue/queue-refund-query';

type Tx=Prisma.TransactionClient;
const TTL_MS=10*60_000;
const reject=()=>new ConflictException('SIT_EXACT_TEST_REFUND_PERMIT_REQUIRES_RECONCILIATION');
const unavailable=(code?: string)=>new ForbiddenException(code ? {message:'Exact sandbox refund admission is unavailable',code} : 'Exact sandbox refund admission is unavailable');
const object=(value:unknown):Record<string,unknown>=>value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:{};

export type TestRefundPermitRequest={reference:string;disputeId:string;netMinor:string;grossMinor:string;reason:string};
type OriginCapture=PaymentBreakdownAttempt & {paystackMerchantId?:string|null;paystackEnvironment?:string|null};
function activeMerchant(buyerId:string|null|undefined, diagnostic=false) {
  const deny=(category:string):never=>{throw unavailable(diagnostic ? 'SIT_TEST_REFUND_GUARD_'+category : undefined);};
  if(process.env.APP_ENV?.trim().toLowerCase()!=='sit' ||
     process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase()!=='sit')return deny('ENVIRONMENT');
  if(process.env.PAYSTACK_EXECUTION_SUSPENDED!=='false')return deny('EXECUTION_SUSPENDED');
  if(!paystackExecutionEnabled('REFUND'))return deny('REFUND_DISABLED');
  if(!sandboxActorAllowed(buyerId))return deny('SHOPPER_NOT_ADMITTED');
  try {
    if(getLiveSecurityContext()?.operation.privateCommerce===true){
      const manifest=readPrivateApiScope();if(manifest.buyerId!==buyerId)return deny('SHOPPER_NOT_ADMITTED');
      return manifest.merchantId;
    }
    if(process.env.ARU_ISOLATED_REFUND_RUNTIME==='exact-refund-worker-v1'){
      const scope=readIsolatedRefundScope();if(scope.buyerId!==buyerId)return deny('SHOPPER_NOT_ADMITTED');
      return scope.merchantId;
    }
    return paystackMerchant();
  }catch{return deny('MERCHANT_UNAVAILABLE');}
}
function verifiedGross(capture:OriginCapture,buyerId:string|null|undefined, diagnostic=false) {
  const merchant=activeMerchant(buyerId,diagnostic);
  const evidence=presentPaymentBreakdown(capture);
  const request=object(capture.requestSnapshot);
  if(capture.provider!=='PAYSTACK'||capture.providerMode!=='test'||capture.paystackEnvironment!=='test'||
    capture.paystackMerchantId!==merchant||capture.status!=='PAID'||capture.currency!=='NGN'||
    typeof request.customerFeeAcceptedAt!=='string'||request.customerFeeLegacyReconciled===true||
    typeof capture.providerTransactionId!=='string'||!/^\d+$/.test(capture.providerTransactionId)||
    !evidence||evidence.evidence!=='VERIFIED'||evidence.processingFeeMinor===null||evidence.processingFeeMinor<=0||
    evidence.totalDebitedMinor===null||evidence.totalDebitedMinor!==evidence.transactionNetMinor+evidence.processingFeeMinor)
    throw reject();
  return {merchantId:merchant,transactionId:capture.providerTransactionId,netMinor:BigInt(evidence.transactionNetMinor),
    feeMinor:BigInt(evidence.processingFeeMinor),grossMinor:BigInt(evidence.totalDebitedMinor)};
}
async function assertSingleAppliedCapture(tx:Tx,attemptId:string,reference:string,proof:{transactionId:string;merchantId:string;grossMinor:bigint}) {
  const evidence=await tx.paymentCaptureEvidence.findMany({where:{paymentAttemptId:attemptId}});
  if(evidence.length!==1||evidence[0].disposition!=='APPLIED'||evidence[0].provider!=='PAYSTACK'||
     evidence[0].environment!=='test'||evidence[0].paystackMerchantId!==proof.merchantId||
     evidence[0].providerTransactionId!==proof.transactionId||evidence[0].reference!==reference||
     evidence[0].currency!=='NGN'||evidence[0].amountMinor!==proof.grossMinor)throw reject();
}
async function noOtherHistory(tx:Tx,attemptId:string,permittedRefundId?:string) {
  if(await tx.standardOrderRefund.count({where:{paymentAttemptId:attemptId}}) ||
     await tx.customOrderQueueRefund.count({where:{paymentAttemptId:attemptId,...(permittedRefundId?{id:{not:permittedRefundId}}:{})}}) ||
     await tx.lateCaptureRecovery.count({where:{paymentAttemptId:attemptId}}) ||
     await tx.paymentCaptureRefund.count({where:{paymentAttemptId:attemptId}}) ||
     await tx.providerRefundIdentity.count({where:{paymentAttemptId:attemptId}}) ||
     await tx.paymentCaptureEvidence.count({where:{paymentAttemptId:attemptId,disposition:'EXCESS_REVIEW'}}))throw reject();
}
async function currentRefundAuthorities(tx:Tx,approverId:string,claimantId:string) {
  const approver=await tx.user.findUnique({where:{id:approverId},select:{role:true,status:true,authVersion:true,mustResetPassword:true}});
  const claimant=await tx.user.findUnique({where:{id:claimantId},select:{role:true,status:true,authVersion:true,mustResetPassword:true}});
  if(!approver||approver.role!=='SuperAdmin'||approver.status!=='ACTIVE'||approver.mustResetPassword||
     !claimant||claimant.status!=='ACTIVE'||claimant.mustResetPassword||!['Admin','SuperAdmin'].includes(claimant.role)||
     (claimant.role!=='SuperAdmin'&&!(await tx.adminPermissionGrant.count({where:{userId:claimantId,permissionCode:'disputes.refund'}}))))throw reject();
  return {approver,claimant};
}
async function eligible(tx:Tx,orderId:string,disputeId:string,approverId:string,reference:string,diagnostic=false) {
  const order=await tx.customOrder.findUnique({where:{id:orderId}});
  const dispute=await tx.customOrderDispute.findUnique({where:{id:disputeId}});
  if(!order||!dispute||dispute.customOrderId!==orderId||order.paymentReference!==reference||order.currency!=='NGN'||
     order.paymentStatus!=='PAID'||order.status!=='DISPUTED'||order.lane!=='ACTIVE'||!order.activatedAt||
     !['OPEN','BRAND_RESPONDED','ADMIN_REVIEW'].includes(dispute.status)||dispute.resolution||dispute.proposedResolution||
     dispute.openedById!==order.buyerId||!dispute.claimedByAdminId||!dispute.claimedAt||dispute.handoverToAdminId||dispute.claimedByAdminId===approverId)
    throw reject();
  const authority=await currentRefundAuthorities(tx,approverId,dispute.claimedByAdminId);
  const attempt=await tx.paymentAttempt.findUnique({where:{reference}});
  if(!attempt||attempt.buyerId!==order.buyerId||(attempt.customOrderId&&attempt.customOrderId!==order.id)||Date.now()-attempt.createdAt.getTime()>24*3600000)throw reject();
  const snapshot=object(attempt.responseSnapshot);
  if(isPaymentReviewActive(snapshot)||snapshot.hasActivePaystackDispute||snapshot.hasLostPaystackChargeback)throw reject();
  const evidence=verifiedGross(attempt,order.buyerId,diagnostic);
  await assertSingleAppliedCapture(tx,attempt.id,reference,evidence);
  if(toExactMinorUnits(String(object(order.buyerPriceSummaryJson).grandTotal),'NGN')!==evidence.netMinor||
     await tx.order.count({where:{paymentReference:reference}})!==0||
     await tx.customOrder.count({where:{paymentReference:reference}})!==1)throw reject();
  await noOtherHistory(tx,attempt.id);
  return {order,dispute,attempt,...authority,...evidence};
}

export async function previewTestRefundPermit(tx:Tx,orderId:string,disputeId:string,approverId:string,reference:string) {
  const e=await eligible(tx,orderId,disputeId,approverId,reference,true);
  const permits=await tx.paystackTestRefundPermit.findMany({where:{paymentAttemptId:e.attempt.id}});
  if(permits.some(p=>p.consumedAt))throw reject();
  return {
    orderId,disputeId,reference,currency:'NGN',netMinor:e.netMinor.toString(),grossMinor:e.grossMinor.toString(),feeMinor:e.feeMinor.toString(),
    expectedRefundMinor:e.netMinor.toString(),claimedAdminId:e.dispute.claimedByAdminId,
    activePermit:permits.some(p=>!p.revokedAt&&p.expiresAt.getTime()>Date.now()),ttlSeconds:TTL_MS/1000,
    description:'One-use TEST-only permission to verify the actual gross capture and submit only the existing net refund. Not a refund request or fee reimbursement.',
  };
}

export function assertPermitApprovalContext(actorId:string) {
  const context=getLiveSecurityContext();
  if(!context||context.operation.actor.id!==actorId||context.operation.actor.role!=='SuperAdmin'||
     context.operation.method!=='POST'||context.operation.route!=='/admin/custom-order-queue/orders/:id/test-fee-refund-permit'||
     context.operation.policy.sensitivity!=='CRITICAL_CHANGE'||!context.operation.proof)throw unavailable();
}

export async function issueTestRefundPermit(tx:Tx,orderId:string,approverId:string,request:TestRefundPermitRequest) {
  const head=await tx.paymentAttempt.findUnique({where:{reference:request.reference},select:{id:true}});
  if(!head)throw reject();
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${head.id}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id=${orderId}::uuid FOR UPDATE`;
  const e=await eligible(tx,orderId,request.disputeId,approverId,request.reference);
  if(request.netMinor!==e.netMinor.toString()||request.grossMinor!==e.grossMinor.toString())throw reject();
  const [clock]=await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const now=clock.now;
  const history=await tx.paystackTestRefundPermit.findMany({where:{paymentAttemptId:e.attempt.id}});
  if(history.some(p=>p.consumedAt||(!p.revokedAt&&p.expiresAt>now)))throw reject();
  await tx.paystackTestRefundPermit.updateMany({where:{paymentAttemptId:e.attempt.id,consumedAt:null,revokedAt:null,expiresAt:{lte:now}},data:{revokedAt:now}});
  const permit=await tx.paystackTestRefundPermit.create({data:{
    paymentAttemptId:e.attempt.id,customOrderId:orderId,disputeId:request.disputeId,reference:request.reference,
    transactionId:e.transactionId,merchantId:e.merchantId,buyerId:e.order.buyerId,
    claimedAdminId:e.dispute.claimedByAdminId!,claimedAt:e.dispute.claimedAt!,claimedAdminAuthVersion:e.claimant.authVersion,approvedById:approverId,approvedByAuthVersion:e.approver.authVersion,
    netMinor:e.netMinor,feeMinor:e.feeMinor,grossMinor:e.grossMinor,reason:request.reason.trim(),
    issuedAt:now,expiresAt:new Date(now.getTime()+TTL_MS),
  }});
  await tx.adminAuditLog.create({data:{
    id:randomUUID(),actorUserId:approverId,action:AdminAuditAction.ADMIN_SIT_TEST_REFUND_PERMIT_ISSUE,targetType:'PaystackTestRefundPermit',targetId:permit.id,
    metadata:{purpose:'EXACT_TEST_REFUND_PERMIT_ISSUED',orderId,disputeId:request.disputeId,reference:request.reference,
      expectedNetMinor:e.netMinor.toString(),verifiedGrossMinor:e.grossMinor.toString(),expiresAt:permit.expiresAt.toISOString()},
  }});
  return {id:permit.id,status:'ISSUED',expiresAt:permit.expiresAt,reference:permit.reference,expectedRefundMinor:permit.netMinor.toString()};
}

export type ExactTestFeeRefundAdmission={
  permitId:string;reference:string;transactionId:string;merchantId:string;buyerId:string;
  netMinor:bigint;feeMinor:bigint;grossMinor:bigint;consumedAt:number;validUntil:number;
};
const minted=new WeakSet<object>();
/** Called only while canonical fresh refund claim and parent capture locks are held. */
export async function consumeTestRefundPermit(tx:Tx,row:QueueRefundContext,owner:string):Promise<ExactTestFeeRefundAdmission|null> {
  const permit=await tx.paystackTestRefundPermit.findFirst({where:{paymentAttemptId:row.paymentAttemptId},orderBy:[{issuedAt:'desc'},{id:'desc'}]});
  if(!permit)return null;
  const [clock]=await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const now=clock.now;
  const proof=verifiedGross(row.paymentAttempt,row.customOrder.buyerId);
  await assertSingleAppliedCapture(tx,row.paymentAttemptId,row.paymentAttempt.reference,proof);
  const snapshot=object(row.paymentAttempt.responseSnapshot);
  const dispute=await tx.customOrderDispute.findUnique({where:{id:permit.disputeId}});
  const breakdown=object(row.breakdownJson);
  if(permit.consumedAt||permit.revokedAt||permit.expiresAt<=now||permit.issuedAt>now||
    permit.customOrderId!==row.customOrderId||permit.reference!==row.paymentAttempt.reference||
    permit.transactionId!==proof.transactionId||permit.merchantId!==proof.merchantId||permit.buyerId!==row.customOrder.buyerId||
    permit.netMinor!==proof.netMinor||permit.grossMinor!==proof.grossMinor||permit.feeMinor!==proof.feeMinor||
    row.status!=='SUBMITTING'||row.attempts!==1||row.leaseToken!==owner||row.providerRefundId||
    row.kind!=='CANCELLATION'||row.requestKey!==('custom-order:'+row.customOrderId+':cancellation')||row.createdAt<permit.issuedAt||
    row.currency!=='NGN'||toExactMinorUnits(row.amount,'NGN')!==permit.netMinor||
    breakdown.refundKind!=='POST_ACTIVE_FULL'||breakdown.actorId!==permit.claimedAdminId||
    row.customOrder.lane!=='TERMINAL'||!row.customOrder.cancelledAt||
    !dispute||dispute.customOrderId!==row.customOrderId||dispute.status!=='RESOLVED'||
    !['FULL_REFUND','CANCEL_AND_REFUND'].includes(String(dispute.resolution))||
    dispute.resolvedByAdminId!==permit.claimedAdminId||!dispute.resolvedAt||dispute.resolvedAt<permit.issuedAt||
    isPaymentReviewActive(snapshot)||snapshot.hasActivePaystackDispute||snapshot.hasLostPaystackChargeback)
    throw reject();
  const authority=await currentRefundAuthorities(tx,permit.approvedById,permit.claimedAdminId);
  if(dispute.claimedByAdminId!==permit.claimedAdminId||dispute.claimedAt?.getTime()!==permit.claimedAt.getTime()||dispute.handoverToAdminId||
     authority.approver.authVersion!==permit.approvedByAuthVersion||authority.claimant.authVersion!==permit.claimedAdminAuthVersion)throw reject();
  await noOtherHistory(tx,row.paymentAttemptId,row.id);
  const result=await tx.paystackTestRefundPermit.updateMany({where:{id:permit.id,consumedAt:null,revokedAt:null,expiresAt:{gt:now}},data:{
    consumedAt:now,consumedRefundId:row.id,consumedLeaseToken:owner,
  }});
  if(result.count!==1)throw reject();
  await tx.paymentEvent.create({data:{
    paymentAttemptId:row.paymentAttemptId,type:'SIT_EXACT_TEST_REFUND_PERMIT_CONSUMED',source:'custom-order-queue-refund-worker',
    payload:{permitId:permit.id,refundId:row.id,reference:permit.reference,netMinor:permit.netMinor.toString(),grossMinor:permit.grossMinor.toString()},
  }});
  const admission=Object.freeze({permitId:permit.id,reference:permit.reference,transactionId:permit.transactionId,merchantId:permit.merchantId,buyerId:permit.buyerId,
    netMinor:permit.netMinor,feeMinor:permit.feeMinor,grossMinor:permit.grossMinor,consumedAt:now.getTime(),validUntil:Math.min(permit.expiresAt.getTime(),now.getTime()+120_000)});
  minted.add(admission);
  return admission;
}
export function checkedAdmissionGross(capture:OriginCapture,admission:ExactTestFeeRefundAdmission):bigint {
  const now=Date.now();
  if(!minted.has(admission)||now<admission.consumedAt-5000||now>=admission.validUntil||capture.reference!==admission.reference)
    throw reject();
  const proof=verifiedGross(capture,admission.buyerId);
  if(proof.transactionId!==admission.transactionId||proof.merchantId!==admission.merchantId||
     proof.netMinor!==admission.netMinor||proof.feeMinor!==admission.feeMinor||proof.grossMinor!==admission.grossMinor)throw reject();
  return proof.grossMinor;
}

const submitted=new WeakSet<object>();
const verified=new WeakMap<object,number>();
export function markExactAdmissionVerified(capture:OriginCapture,admission:ExactTestFeeRefundAdmission) {checkedAdmissionGross(capture,admission);verified.set(admission,Date.now());}
/** A consumed permit authorizes one POST even within the same process. */
export function markExactAdmissionSubmitted(capture:OriginCapture,admission:ExactTestFeeRefundAdmission) {
  checkedAdmissionGross(capture,admission);
  const observed=verified.get(admission);
  if(submitted.has(admission)||observed===undefined||Date.now()-observed>60_000)throw reject();
  submitted.add(admission);
}


/** Recheck current authority after provider GET, immediately before single POST.
 * Durable event denies any second authorization even after a process restart.
 */
export async function authorizeConsumedPermitPost(tx:Tx,row:QueueRefundContext,admission:ExactTestFeeRefundAdmission) {
  checkedAdmissionGross(row.paymentAttempt,admission);
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${row.paymentAttemptId}::uuid FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM "CustomOrderQueueRefund" WHERE id=${row.id}::uuid FOR UPDATE`;
  const permit=await tx.paystackTestRefundPermit.findUnique({where:{id:admission.permitId}});
  const fresh=await tx.customOrderQueueRefund.findUnique({where:{id:row.id}});
  if(!permit||!fresh||permit.consumedRefundId!==row.id||permit.consumedLeaseToken!==row.leaseToken||
    fresh.status!=='SUBMITTING'||fresh.attempts!==1||fresh.providerRefundId||fresh.leaseToken!==row.leaseToken)throw reject();
  const capture=await tx.paymentAttempt.findUniqueOrThrow({where:{id:row.paymentAttemptId}});
  const currentProof=verifiedGross(capture,row.customOrder.buyerId);
  checkedAdmissionGross(capture,admission);
  await assertSingleAppliedCapture(tx,row.paymentAttemptId,capture.reference,currentProof);
  const review=object(capture.responseSnapshot);
  if(isPaymentReviewActive(review)||review.hasActivePaystackDispute||review.hasLostPaystackChargeback)throw reject();
  const dispute=await tx.customOrderDispute.findUnique({where:{id:permit.disputeId}});
  if(!dispute||dispute.customOrderId!==row.customOrderId||dispute.status!=='RESOLVED'||
    !['FULL_REFUND','CANCEL_AND_REFUND'].includes(String(dispute.resolution))||dispute.resolvedByAdminId!==permit.claimedAdminId||
    dispute.claimedByAdminId!==permit.claimedAdminId||dispute.claimedAt?.getTime()!==permit.claimedAt.getTime()||dispute.handoverToAdminId)throw reject();
  const authority=await currentRefundAuthorities(tx,permit.approvedById,permit.claimedAdminId);
  if(authority.approver.authVersion!==permit.approvedByAuthVersion||authority.claimant.authVersion!==permit.claimedAdminAuthVersion)throw reject();
  await noOtherHistory(tx,row.paymentAttemptId,row.id);
  const authorized=await tx.paymentEvent.createMany({data:[{paymentAttemptId:row.paymentAttemptId,type:'SIT_EXACT_TEST_REFUND_POST_AUTHORIZED',source:'custom-order-queue-refund-worker',
    providerEventKey:'sit-exact-refund-permit:'+permit.id+':post',processedAt:new Date(),payload:{permitId:permit.id,refundId:row.id,reference:permit.reference,netMinor:permit.netMinor.toString()}}],skipDuplicates:true});
  if(authorized.count!==1)throw reject();
}

export async function admitExactTestRefundResolution(tx:Tx, disputeId:string, permitId:string, actorId:string) {
  const context=getLiveSecurityContext();
  if(!context || context.transaction!==tx || context.operation.method!=='POST' ||
    context.operation.route!=='/admin/dispute-queue/:id/test-fee-refund-resolution' ||
    context.operation.actor.id!==actorId || !context.operation.proof ||
    context.operation.path!==('/admin/dispute-queue/'+disputeId+'/test-fee-refund-resolution') ||
    object(context.operation.body).permitId!==permitId || Object.keys(object(context.operation.body)).length!==1 ||
    context.operation.policy.sensitivity!=='CRITICAL_CHANGE'||context.operation.policy.scope!=='ADMIN' ||
    !['disputes.resolve','disputes.refund'].every(code=>context.operation.requiredAdminPermissions.includes(code))) throw unavailable();
  const initial=await tx.paystackTestRefundPermit.findUnique({where:{id:permitId}});
  if(!initial || initial.disputeId!==disputeId || initial.claimedAdminId!==actorId) throw reject();
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${initial.paymentAttemptId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id=${initial.customOrderId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "CustomOrderDispute" WHERE id=${disputeId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "PaystackTestRefundPermit" WHERE id=${permitId}::uuid FOR UPDATE`;
  const permit=await tx.paystackTestRefundPermit.findUniqueOrThrow({where:{id:permitId}});
  const [clock]=await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  if(permit.revokedAt || permit.consumedAt || permit.expiresAt<=clock.now || permit.issuedAt>clock.now) throw reject();
  const e=await eligible(tx,permit.customOrderId,disputeId,permit.approvedById,permit.reference);
  if(e.attempt.id!==permit.paymentAttemptId || e.order.buyerId!==permit.buyerId ||
     e.dispute.claimedByAdminId!==actorId || e.dispute.claimedAt?.getTime()!==permit.claimedAt.getTime() ||
     e.claimant.authVersion!==permit.claimedAdminAuthVersion || e.approver.authVersion!==permit.approvedByAuthVersion ||
     e.merchantId!==permit.merchantId || e.transactionId!==permit.transactionId || e.netMinor!==permit.netMinor ||
     e.grossMinor!==permit.grossMinor || e.feeMinor!==permit.feeMinor) throw reject();
  return {orderId:permit.customOrderId,paymentAttemptId:permit.paymentAttemptId,netMinor:permit.netMinor};
}

export async function issueIsolatedTestRefundPermit(prisma:PrismaService,pilotId:string,orderId:string,actorId:string,request:TestRefundPermitRequest){
  if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1')throw unavailable();
  assertPermitApprovalContext(actorId);
  return withSecurityTransaction(prisma,async tx=>{
    const {run}=await lockIsolatedCommerceStage(tx,pilotId,'CLAIMED');
    if(run.orderId!==orderId||run.disputeId!==request.disputeId||run.reference!==request.reference||
       run.approverId!==actorId||run.netMinor?.toString()!==request.netMinor||run.grossMinor?.toString()!==request.grossMinor)throw reject();
    const result=await issueTestRefundPermit(tx,orderId,actorId,request);
    await bindObservedIsolatedStage(tx,pilotId,'PERMIT',result.id);
    return result;
  });
}
