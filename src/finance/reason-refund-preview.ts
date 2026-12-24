import { Prisma } from '@prisma/client';
import { loadBrandPosition } from './brand-position-query';
import { REASON_REFUND_POLICY_VERSION, reasonRefundTerms } from './reason-refund-policy';

type Tx = Prisma.TransactionClient;
type Order={
  id:string;brandId:string;paymentReference:string|null;currency:string;orderRevision:number;
};
const unavailable=(cause:'BRAND_CANCELLATION'|'SHOPPER_VOLUNTARY',order:Order,policyNotice:string)=>({
  version:REASON_REFUND_POLICY_VERSION,cause,currency:order.currency,quoteRevision:order.orderRevision,
  verificationStatus:'REQUIRES_RECONCILIATION' as const,actionable:false as const,policyNotice,
});
const money=(n:bigint)=>new Prisma.Decimal(n.toString()).div(100).toFixed(2);

/**
 * Read-only waiting-order preview after the caller has verified participant,
 * orders.update and, for a brand, payouts.read. A preview cannot authorize a
 * refund. Old records or mixed/previously refunded captures require review.
 */
export async function previewWaitingReasonRefund(tx:Tx,order:Order,buyer:boolean) {
  const cause=buyer?'SHOPPER_VOLUNTARY':'BRAND_CANCELLATION';
  if(buyer) return unavailable(cause,order,'Voluntary cancellation excludes the processing fee unless mandatory consumer rights apply. Applicable cancellation charges must be verified before confirmation.');
  if(!order.paymentReference || order.currency!=='NGN')return unavailable(cause,order,'Original captured payment requires reconciliation.');
  const attempt=await tx.paymentAttempt.findUnique({where:{reference:order.paymentReference},include:{reasonRefundCapture:{include:{components:true}}}});
  const frozen=attempt?.reasonRefundCapture;
  if(!attempt || !frozen || frozen.buyerTermsVersion!==REASON_REFUND_POLICY_VERSION ||
      frozen.providerTransactionId!==attempt.providerTransactionId || frozen.currency!==order.currency)
    return unavailable(cause,order,'Original payment and accepted policy need verification.');
  const dispute=attempt.responseSnapshot as Record<string,unknown>|null;
  if(dispute?.hasActivePaystackDispute || dispute?.hasLostPaystackChargeback ||
    (await tx.standardOrderRefund.count({where:{paymentAttemptId:attempt.id}})) ||
    (await tx.customOrderQueueRefund.count({where:{paymentAttemptId:attempt.id}})) ||
    (await tx.lateCaptureRecovery.count({where:{paymentAttemptId:attempt.id}})) ||
    (await tx.paymentCaptureRefund.count({where:{paymentAttemptId:attempt.id}})) ||
    (await tx.reasonRefundObligation.count({where:{paymentAttemptId:attempt.id}})))
    return unavailable(cause,order,'A previous refund, recovery or dispute must be reconciled before this quote.');
  const components=frozen.components.filter(c=>c.componentKey==='custom:'+order.id || c.componentKey==='jump:'+order.id);
  if(!components.some(c=>c.componentKey==='custom:'+order.id) ||
     components.some(c=>c.brandId!==order.brandId || c.sellerTermsVersion!==REASON_REFUND_POLICY_VERSION || !c.sellerTermsAcceptanceId))
    return unavailable(cause,order,'Brand cancellation terms and the order fee allocation require verification.');
  const jump=components.some(c=>c.kind==='JUMP');
  if(jump && await tx.customOrderLedgerAllocation.count({where:{customOrderId:order.id,allocationType:'JUMP_FEE'}}))
    return unavailable(cause,order,'The paid priority service must be reconciled before determining the eligible principal.');
  const reasonTerms=components.map(c=>reasonRefundTerms({
    authority:{cause:'BRAND_CANCELLATION',actor:'BRAND',evidenceId:'quote-only:'+order.id,sellerTermsVersion:c.sellerTermsVersion!},
    component:{id:c.componentKey,kind:c.kind,principalMinor:c.principalMinor,feeMinor:c.feeMinor,brandId:c.brandId},
    eligiblePrincipalMinor:c.principalMinor,priorPrincipalMinor:0n,priorFeeMinor:0n,originalBuyerTermsVersion:frozen.buyerTermsVersion,
  }));
  const principal=reasonTerms.reduce((sum,t)=>sum+t.principalMinor,0n);
  const fee=reasonTerms.reduce((sum,t)=>sum+t.processingFeeMinor,0n);
  const position=(await loadBrandPosition(tx,order.brandId,order.currency)).position;
  const projected=position.minus(money(fee));
  return {
    version:REASON_REFUND_POLICY_VERSION,cause,currency:order.currency,quoteRevision:order.orderRevision,
    verificationStatus:'VERIFIED' as const,actionable:false as const,
    principalAmount:money(principal),processingFeeReimbursement:money(fee),
    processingFeePayer:fee>0n?'BRAND' as const:'NONE' as const,totalRefundAmount:money(principal+fee),
    brandImpact:{currentAvailable:position.toFixed(2),projectedAvailable:projected.toFixed(2),
      currentDebt:Prisma.Decimal.max(0,position.negated()).toFixed(2),projectedDebt:Prisma.Decimal.max(0,projected.negated()).toFixed(2)},
    policyNotice:'If confirmed under the completed release, this brand funds the allocated processing fee. Insufficient available earnings create a recoverable debt. This is a preview only; no cancellation or refund has been authorized.',
  };
}
