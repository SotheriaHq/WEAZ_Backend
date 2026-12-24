import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { isPaymentReviewActive } from 'src/payment/payment-review-state';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { LedgerService } from './ledger.service';
import type { ProviderRefund } from './refund-provider.client';

type Tx=Prisma.TransactionClient;
type Key={paymentAttemptId:string;sourceType:'STANDARD'|'CUSTOM';sourceId:string};
const fail=()=>new ConflictException('REASON_REFUND_EXECUTION_REQUIRES_RECONCILIATION');
const major=(n:bigint)=>new Prisma.Decimal(n.toString()).div(100);

async function context(tx:Tx,key:Key) {
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${key.paymentAttemptId}::uuid FOR UPDATE`;
  if(key.sourceType==='STANDARD')await tx.$queryRaw`SELECT id FROM "StandardOrderRefund" WHERE id=${key.sourceId}::uuid FOR UPDATE`;
  else await tx.$queryRaw`SELECT id FROM "CustomOrderQueueRefund" WHERE id=${key.sourceId}::uuid FOR UPDATE`;
  const row=key.sourceType==='STANDARD'
    ? await tx.standardOrderRefund.findUniqueOrThrow({where:{id:key.sourceId}})
    : await tx.customOrderQueueRefund.findUniqueOrThrow({where:{id:key.sourceId}});
  const attempt=await tx.paymentAttempt.findUniqueOrThrow({where:{id:key.paymentAttemptId},include:{reasonRefundCapture:true}});
  const cap=attempt.reasonRefundCapture;
  if(!cap || row.paymentAttemptId!==attempt.id || row.currency!=='NGN' ||
     cap.provider!==attempt.provider || cap.environment!==attempt.paystackEnvironment || cap.merchantId!==attempt.paystackMerchantId ||
     cap.providerTransactionId!==attempt.providerTransactionId || cap.currency!==attempt.currency ||
     cap.principalMinor!==toExactMinorUnits(attempt.amount,attempt.currency))throw fail();
  const obligations=await tx.reasonRefundObligation.findMany({where:{paymentAttemptId:attempt.id,netSourceType:key.sourceType,netSourceId:row.id,status:{not:'VOIDED'}}});
  if(!obligations.length || obligations.reduce((sum,o)=>sum+o.principalMinor,0n)!==toExactMinorUnits(row.amount,'NGN'))throw fail();
  const fee=obligations.reduce((sum,o)=>sum+o.feeMinor,0n);
  const gross=toExactMinorUnits(row.amount,'NGN')+fee;
  if(gross>cap.grossMinor || fee>cap.verifiedFeeMinor)throw fail();
  return {row,attempt,cap,obligations,target:{currency:'NGN',amount:major(gross)},fee};
}
async function updateSource(tx:Tx,key:Key,data:{status?:string;leaseToken?:string|null;lockedAt?:Date|null;attempts?:{increment:number};providerRefundId?:string;lastError?:string|null}) {
  return key.sourceType==='STANDARD'
    ? tx.standardOrderRefund.update({where:{id:key.sourceId},data})
    : tx.customOrderQueueRefund.update({where:{id:key.sourceId},data});
}
const isExactTest=(reference:string,provider:string,mode:string,env:string|null)=>
  process.env.REASON_REFUND_POLICY_EXECUTION_ENABLED==='true' &&
  process.env.PAYSTACK_EXECUTION_SUSPENDED==='false' && process.env.PAYSTACK_REFUND_ENABLED==='true' &&
  provider==='PAYSTACK' && mode==='test' && env==='test' &&
  (process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES??'').split(',').map(x=>x.trim()).filter(Boolean).includes(reference);

/** Draft dedicated claim; no provider call. Legacy net-only claims are blocked by
 * migration guard whenever reason obligations exist. The eventual worker must
 * use this claim plus verified gross capture before the single provider POST.
 */
export async function claimReasonRefundExecution(tx:Tx,key:Key) {
  const c=await context(tx,key);
  const snapshot=c.attempt.responseSnapshot as Record<string,unknown>|null;
  if(isPaymentReviewActive(snapshot??{}) || snapshot?.hasActivePaystackDispute || snapshot?.hasLostPaystackChargeback ||
    await tx.lateCaptureRecovery.count({where:{paymentAttemptId:key.paymentAttemptId}}) ||
    await tx.paymentCaptureRefund.count({where:{paymentAttemptId:key.paymentAttemptId}}))throw fail();
  if(!isExactTest(c.attempt.reference,c.attempt.provider,c.attempt.providerMode,c.attempt.paystackEnvironment) ||
    c.row.status!=='REQUESTED' || c.row.attempts!==0 || c.row.providerRefundId || c.row.leaseToken || c.row.lockedAt ||
    c.obligations.some(o=>o.status!=='RESERVED'||o.providerRefundId||o.submissionLeaseToken))throw fail();
  const leaseToken=randomUUID();
  await tx.reasonRefundObligation.updateMany({where:{id:{in:c.obligations.map(o=>o.id)}},data:{status:'SUBMITTING',submissionLeaseToken:leaseToken}});
  await updateSource(tx,key,{status:'SUBMITTING',leaseToken,lockedAt:new Date(),attempts:{increment:1}});
  return {leaseToken,target:c.target,reference:c.attempt.reference,providerTransactionId:c.attempt.providerTransactionId};
}
function verifyResult(c:Awaited<ReturnType<typeof context>>,refund:ProviderRefund) {
  if(!refund.id || refund.currency!==c.target.currency ||
     !refund.amount.equals(c.target.amount) ||
     refund.transactionId!==c.cap.providerTransactionId || refund.transactionReference!==c.attempt.reference)
     throw fail();
}
/** Link an already obtained, exactly verified provider response. No POST or lookup. */
export async function linkReasonRefundExecution(tx:Tx,key:Key,leaseToken:string,refund:ProviderRefund) {
  const c=await context(tx,key); verifyResult(c,refund);
  if(c.row.status!=='SUBMITTING' || c.row.leaseToken!==leaseToken ||
     c.obligations.some(o=>o.status!=='SUBMITTING'||o.submissionLeaseToken!==leaseToken))throw fail();
  const [origin]=await tx.$queryRaw<Array<{origin:string}>>`SELECT aru_refund_origin(p) AS origin FROM "PaymentAttempt" p WHERE p.id=${key.paymentAttemptId}::uuid`;
  if(!origin?.origin)throw fail();
  await tx.providerRefundIdentity.createMany({data:[{provider:'PAYSTACK',origin:origin.origin,
    providerRefundId:refund.id,paymentAttemptId:c.attempt.id,
    standardRefundId:key.sourceType==='STANDARD'?key.sourceId:null,customRefundId:key.sourceType==='CUSTOM'?key.sourceId:null}],skipDuplicates:true});
  const owned=await tx.providerRefundIdentity.findFirst({where:{provider:'PAYSTACK',origin:origin.origin,providerRefundId:refund.id,paymentAttemptId:c.attempt.id,
    standardRefundId:key.sourceType==='STANDARD'?key.sourceId:null,customRefundId:key.sourceType==='CUSTOM'?key.sourceId:null}});
  if(!owned)throw fail();
  await tx.reasonRefundObligation.updateMany({where:{id:{in:c.obligations.map(o=>o.id)}},data:{providerRefundId:refund.id}});
  await updateSource(tx,key,{status:'PROCESSING',providerRefundId:refund.id});
}
/** A lost response preserves reservations; no blind retry is allowed. */
export async function markReasonRefundAmbiguous(tx:Tx,key:Key,leaseToken:string) {
  const c=await context(tx,key);
  if(!['SUBMITTING','PROCESSING'].includes(c.row.status) || c.row.leaseToken!==leaseToken ||
      c.obligations.some(o=>o.status!=='SUBMITTING'||o.submissionLeaseToken!==leaseToken))throw fail();
  await tx.reasonRefundObligation.updateMany({where:{id:{in:c.obligations.map(o=>o.id)}},data:{status:'AMBIGUOUS'}});
  await updateSource(tx,key,{status:'NEEDS_ATTENTION',leaseToken:null,lockedAt:null,lastError:'REASON_REFUND_PROVIDER_OUTCOME_UNKNOWN'});
}
/** Complete only the fee liability after the verified canonical net settlement
 * has been recorded in the same transaction. A linked refund survives removal
 * of the test allowlist; no second submission is authorized.
 */
export async function settleReasonRefundFee(tx:Tx,ledger:LedgerService,key:Key,refund:ProviderRefund) {
  const c=await context(tx,key); verifyResult(c,refund);
  if(refund.state!=='PROCESSED' || c.row.status!=='SETTLED' || c.row.providerRefundId!==refund.id ||
    c.obligations.some(o=>!['SUBMITTING','AMBIGUOUS','SETTLED'].includes(o.status)||o.providerRefundId!==refund.id))throw fail();
  const canonicalKey=key.sourceType==='STANDARD'
    ? 'ledger:order:'+(c.row as {orderId:string}).orderId+':refund_settled:'+key.sourceId
    : 'ledger:custom-order:'+(c.row as {customOrderId:string}).customOrderId+':queue_refund_settled:'+key.sourceId;
  const netJournal=await tx.ledgerTransaction.findUnique({where:{idempotencyKey:canonicalKey}});
  if(!netJournal || netJournal.currency!=='NGN' || !netJournal.totalAmount.equals(c.row.amount) || netJournal.type!=='REFUND_ISSUED')throw fail();
  for(const obligation of c.obligations) {
    if(obligation.status==='SETTLED')continue;
    const amount=major(obligation.feeMinor);
    const feeJournal=obligation.feeMinor>0n ? await ledger.postTransaction(tx,{
      idempotencyKey:'settlement:'+obligation.sourceKey,type:'REFUND_ISSUED',description:'Verified provider processing fee reimbursement',
      referenceType:'ReasonRefundFee',referenceId:key.sourceId,totalAmount:amount,currency:'NGN',
      lines:[
        {code:'SYSTEM:REFUND_PAYABLE',name:'Refund Payable',type:'LIABILITY',subType:'REFUND_PAYABLE',isSystemAccount:true,direction:'DEBIT',amount},
        {code:'SYSTEM:GATEWAY_RECEIVABLES',name:'Gateway Receivables',type:'ASSET',subType:'GATEWAY_RECEIVABLES',isSystemAccount:true,direction:'CREDIT',amount},
      ],
    }):netJournal;
    await tx.reasonRefundObligation.update({where:{id:obligation.id},data:{status:'SETTLED',settlementLedgerId:feeJournal.id}});
  }
}
