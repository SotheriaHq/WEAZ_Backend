import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { BrandBalanceService } from './brand-balance.service';
import { LedgerService } from './ledger.service';
import { isPaymentReviewActive } from 'src/payment/payment-review-state';
import { REASON_REFUND_POLICY_VERSION, RefundAuthority, reasonRefundTerms } from './reason-refund-policy';

type Tx=Prisma.TransactionClient;
type SourceType='STANDARD'|'CUSTOM';
type Input={
  paymentAttemptId:string; sourceType:SourceType; sourceId:string;
  authority:RefundAuthority; actorId:string|null;
  eligible:readonly {componentKey:string;principalMinor:bigint}[];
};
const hold=()=>new ConflictException('REASON_REFUND_CAPTURE_REQUIRES_RECONCILIATION');
const major=(value:bigint)=>new Prisma.Decimal(value.toString()).div(100).toFixed(2);

/**
 * Draft accounting bridge, deliberately not connected to an execution command.
 * The canonical net request is already reserved in the same transaction; this
 * function separately reserves fee liabilities, never calls the provider and
 * never widens existing provider execution gates.
 */
export async function reserveReasonRefundFee(
  tx:Tx,ledger:LedgerService,balance:BrandBalanceService,input:Input,
) {
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${input.paymentAttemptId}::uuid FOR UPDATE`;
  const attempt=await tx.paymentAttempt.findUniqueOrThrow({where:{id:input.paymentAttemptId},include:{reasonRefundCapture:{include:{components:true}}}});
  const cap=attempt.reasonRefundCapture;
  if(!cap || cap.currency!=='NGN' || cap.buyerTermsVersion!==REASON_REFUND_POLICY_VERSION ||
     cap.providerTransactionId!==attempt.providerTransactionId || cap.provider!==attempt.provider || cap.environment!==attempt.paystackEnvironment || cap.merchantId!==attempt.paystackMerchantId || cap.principalMinor!==toExactMinorUnits(attempt.amount,attempt.currency))throw hold();
  const snapshot=attempt.responseSnapshot as Record<string,unknown>|null;
  if(isPaymentReviewActive(snapshot??{}) || snapshot?.hasActivePaystackDispute || snapshot?.hasLostPaystackChargeback ||
      await tx.lateCaptureRecovery.count({where:{paymentAttemptId:attempt.id}}) ||
      await tx.paymentCaptureRefund.count({where:{paymentAttemptId:attempt.id}}))
    throw hold();
  const [standard,custom,obligations]=await Promise.all([
    tx.standardOrderRefund.findMany({where:{paymentAttemptId:attempt.id}}),
    tx.customOrderQueueRefund.findMany({where:{paymentAttemptId:attempt.id}}),
    tx.reasonRefundObligation.findMany({where:{paymentAttemptId:attempt.id,status:{not:'VOIDED'}}}),
  ]);
  const netRows=[
    ...standard.map(row=>({...row,sourceType:'STANDARD' as const,componentPrefix:'standard:'+row.orderId})),
    ...custom.map(row=>({...row,sourceType:'CUSTOM' as const,componentPrefix:'custom:'+row.customOrderId})),
  ];
  const current=netRows.find(row=>row.id===input.sourceId && row.sourceType===input.sourceType);
  if(!current || current.currency!=='NGN')throw hold();
  const evidence=await tx.paymentEvent.findFirst({where:{id:input.authority.evidenceId,paymentAttemptId:attempt.id,type:'REASON_REFUND_AUTHORITY_APPROVED',source:'reason-refund-authorized-command',processedAt:{not:null}},select:{payload:true}});
  const decision=evidence?.payload as Record<string,unknown>|null;
  if(!decision || decision.sourceType!==input.sourceType || decision.sourceId!==input.sourceId ||
     decision.cause!==input.authority.cause || decision.actorType!==input.authority.actor || decision.actorId!==input.actorId)
    throw hold();
  if(!input.eligible.length || new Set(input.eligible.map(e=>e.componentKey)).size!==input.eligible.length ||
      input.eligible.reduce((sum,e)=>sum+e.principalMinor,0n)!==toExactMinorUnits(current.amount,'NGN'))
    throw hold();
  const originalKeys=input.sourceType==='STANDARD'
    ? [current.componentPrefix]
    : [current.componentPrefix,current.componentPrefix.replace(/^custom:/,'jump:')];
  if(input.eligible.some(e=>!originalKeys.includes(e.componentKey)))throw hold();
  const existing=obligations.filter(row=>row.netSourceType===input.sourceType && row.netSourceId===input.sourceId);
  if(existing.length) {
    if(existing.length!==input.eligible.length || input.eligible.some(e=>!existing.some(row=>row.componentKey===e.componentKey && row.principalMinor===e.principalMinor &&
      row.cause===input.authority.cause && row.evidenceId===input.authority.evidenceId && row.actorId===input.actorId)))
      throw hold();
    return existing;
  }
  // Unknown or previously attempted current refunds must not be repurposed.
  if(current.status!=='REQUESTED' || current.attempts!==0 || current.providerRefundId || current.leaseToken || current.lockedAt)throw hold();
  for(const previous of netRows.filter(row=>row.id!==current.id || row.sourceType!==current.sourceType)) {
    const linked=obligations.filter(row=>row.netSourceType===previous.sourceType && row.netSourceId===previous.id);
    // Across shared captures, prior independently settled, exactly matched
    // refunds may coexist. Ambiguous/legacy/partial histories need Finance.
    if(previous.currency!=='NGN' || previous.status!=='SETTLED' || !previous.providerRefundId ||
      !linked.length || linked.some(row=>row.status!=='SETTLED' || row.providerRefundId!==previous.providerRefundId) ||
      linked.reduce((sum,r)=>sum+r.principalMinor,0n)!==toExactMinorUnits(previous.amount,'NGN'))throw hold();
  }
  if(obligations.some(row=>!netRows.some(net=>net.sourceType===row.netSourceType && net.id===row.netSourceId)))throw hold();
  const netExposure=netRows.reduce((sum,row)=>sum+toExactMinorUnits(row.amount,'NGN'),0n);
  if(netExposure>cap.principalMinor)throw hold();
  const terms=input.eligible.map(e=>{
    const frozen=cap.components.find(c=>c.componentKey===e.componentKey);
    if(!frozen || (input.authority.cause==='BRAND_CANCELLATION' &&
        (frozen.sellerTermsVersion!==REASON_REFUND_POLICY_VERSION || !frozen.sellerTermsAcceptanceId)))throw hold();
    const prior=obligations.filter(row=>row.componentKey===e.componentKey);
    return {frozen,terms:reasonRefundTerms({
      authority:input.authority,component:{id:frozen.componentKey,kind:frozen.kind,brandId:frozen.brandId,principalMinor:frozen.principalMinor,feeMinor:frozen.feeMinor},
      eligiblePrincipalMinor:e.principalMinor,priorPrincipalMinor:prior.reduce((sum,row)=>sum+row.principalMinor,0n),
      priorFeeMinor:prior.reduce((sum,row)=>sum+row.feeMinor,0n),originalBuyerTermsVersion:cap.buyerTermsVersion,
    })};
  });
  const feeExposure=obligations.reduce((sum,row)=>sum+row.feeMinor,0n)+terms.reduce((sum,row)=>sum+row.terms.processingFeeMinor,0n);
  if(feeExposure>cap.verifiedFeeMinor || netExposure+feeExposure>cap.grossMinor)throw hold();
  const result=[];
  for(const {frozen,terms:term} of terms) {
    const sourceKey='reason-refund:'+input.sourceType+':'+input.sourceId+':'+frozen.componentKey;
    const amount=major(term.processingFeeMinor);
    const brandFunded=term.processingFeePayer==='BRAND';
    if(brandFunded && !frozen.brandId)throw hold();
    let adjustmentId:string|null=null, reservationLedgerId:string|null=null;
    if(term.processingFeeMinor>0n) {
      if(brandFunded) adjustmentId=(await balance.raiseAdjustment(tx,{
        brandId:frozen.brandId!,type:'REFUND_FEE_REIMBURSEMENT',amount,currency:'NGN',
        reason:'Brand-funded payment processing fee reimbursement',sourceKey:'brand:'+sourceKey,
        orderId:input.sourceType==='STANDARD'?current.componentPrefix.slice('standard:'.length):null,
        customOrderId:input.sourceType==='CUSTOM'?current.componentPrefix.slice('custom:'.length):null,
      })).id;
      const journal=await ledger.postTransaction(tx,{
        idempotencyKey:'ledger:'+sourceKey,type:'REVERSAL',description:'Reserve separately owed processing fee reimbursement',
        referenceType:'ReasonRefundFee',referenceId:input.sourceId,totalAmount:amount,currency:'NGN',
        lines:[
          brandFunded
            ? {code:'BRAND_WALLET:'+frozen.brandId,name:'Brand Wallet '+frozen.brandId,type:'LIABILITY' as const,subType:'BRAND_AVAILABLE',entityType:'BRAND',entityId:frozen.brandId!,direction:'DEBIT' as const,amount}
            : {code:'SYSTEM:REFUND_FEE_REIMBURSEMENT_EXPENSE',name:'Refund Fee Reimbursement Expense',type:'EXPENSE' as const,subType:'REFUND_FEE_REIMBURSEMENT_EXPENSE',isSystemAccount:true,direction:'DEBIT' as const,amount},
          {code:'SYSTEM:REFUND_PAYABLE',name:'Refund Payable',type:'LIABILITY',subType:'REFUND_PAYABLE',isSystemAccount:true,direction:'CREDIT',amount},
        ],
      });
      reservationLedgerId=journal.id;
    }
    const quoteHash=createHash('sha256').update(JSON.stringify({sourceKey,policyVersion:term.version,authority:input.authority,principal:term.principalMinor.toString(),fee:term.processingFeeMinor.toString(),payer:term.processingFeePayer,actor:input.actorId})).digest('hex');
    result.push(await tx.reasonRefundObligation.create({data:{
      paymentAttemptId:attempt.id,componentKey:frozen.componentKey,sourceKey,netSourceType:input.sourceType,netSourceId:input.sourceId,
      cause:term.cause,feePayer:term.processingFeePayer,actorId:input.actorId,evidenceId:term.evidenceId,policyVersion:term.version,
      buyerTermsVersion:cap.buyerTermsVersion,sellerTermsVersion:brandFunded?frozen.sellerTermsVersion:null,
      principalMinor:term.principalMinor,feeMinor:term.processingFeeMinor,currency:'NGN',quoteHash,brandAdjustmentId:adjustmentId,reservationLedgerId,
    }}));
  }
  return result;
}
