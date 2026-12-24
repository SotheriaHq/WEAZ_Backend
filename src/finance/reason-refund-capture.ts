import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { presentPaymentBreakdown } from 'src/payment/payment-breakdown';
import { allocateVerifiedFee, CaptureComponent, REASON_REFUND_POLICY_VERSION } from './reason-refund-policy';

type Tx = Prisma.TransactionClient;
type Finalized = { paymentAttemptId:string; orderIds:string[]; customOrderIds:string[] };
const record = (x:unknown): Record<string,unknown> =>
  x && typeof x==='object' && !Array.isArray(x) ? x as Record<string,unknown> : {};
const conflict = () => new ConflictException('REFUND_POLICY_CAPTURE_SNAPSHOT_REQUIRES_RECONCILIATION');

/**
 * Paired-release draft only. A checkout must have explicitly accepted the
 * version stamped by the server at initialization, not a client-provided
 * version or the current legal version at refund time. No legacy backfill.
 */
export async function freezeVerifiedReasonRefundCapture(tx:Tx,input:Finalized) {
  await tx.$queryRaw`SELECT id FROM "PaymentAttempt" WHERE id=${input.paymentAttemptId}::uuid FOR UPDATE`;
  const attempt=await tx.paymentAttempt.findUniqueOrThrow({where:{id:input.paymentAttemptId}});
  const stamped=record(attempt.requestSnapshot).reasonRefundBuyerTermsVersion;
  if (stamped!==REASON_REFUND_POLICY_VERSION) return null;
  const proof=presentPaymentBreakdown(attempt);
  if (!attempt.buyerId || !attempt.providerTransactionId || attempt.currency!=='NGN' ||
      !proof || proof.evidence!=='VERIFIED' || proof.processingFeeMinor===null || proof.totalDebitedMinor===null ||
      !attempt.paystackMerchantId || attempt.paystackEnvironment!==attempt.providerMode)
    throw conflict();
  const buyerAcceptance=await tx.legalAcceptance.findFirst({where:{userId:attempt.buyerId,documentKey:'PAYMENT_POLICY',version:stamped,source:'CHECKOUT',acceptedAt:{lte:attempt.createdAt}},select:{id:true}});
  if(!buyerAcceptance)throw conflict();
  const standardIds=[...new Set(input.orderIds)];
  const customIds=[...new Set(input.customOrderIds)];
  if (standardIds.length!==input.orderIds.length || customIds.length!==input.customOrderIds.length) throw conflict();
  const [standard,custom]=await Promise.all([
    tx.order.findMany({where:{id:{in:standardIds},paymentReference:attempt.reference,buyerId:attempt.buyerId},select:{id:true,brandId:true,currency:true,totalAmount:true}}),
    tx.customOrder.findMany({where:{id:{in:customIds},paymentReference:attempt.reference,buyerId:attempt.buyerId},select:{id:true,brandId:true,currency:true,buyerPriceSummaryJson:true,jumpFeeAmount:true}}),
  ]);
  if (standard.length!==standardIds.length || custom.length!==customIds.length ||
      [...standard,...custom].some(row=>row.currency!==attempt.currency)) throw conflict();
  const components:CaptureComponent[]=standard.map(row=>({
    id:'standard:'+row.id,kind:'STANDARD',brandId:row.brandId,
    principalMinor:toExactMinorUnits(row.totalAmount,'NGN'),
  }));
  for(const row of custom) {
    const summary=record(row.buyerPriceSummaryJson);
    const total=toExactMinorUnits(String(summary.grandTotal),'NGN');
    const jump=toExactMinorUnits(row.jumpFeeAmount,'NGN',{allowZero:true});
    if (jump>=total || (jump>0n && toExactMinorUnits(String(summary.queueJumpFee),'NGN',{allowZero:true})!==jump)) throw conflict();
    components.push({id:'custom:'+row.id,kind:'CUSTOM',principalMinor:total-jump,brandId:row.brandId});
    if(jump>0n)components.push({id:'jump:'+row.id,kind:'JUMP',principalMinor:jump,brandId:row.brandId});
  }
  const allocations=allocateVerifiedFee(components,BigInt(proof.transactionNetMinor),BigInt(proof.processingFeeMinor));
  const brandIds=[...new Set(allocations.flatMap(c=>c.brandId?[c.brandId]:[]))];
  const brands=await tx.brand.findMany({where:{id:{in:brandIds}},select:{id:true,ownerId:true}});
  if(brands.length!==brandIds.length)throw conflict();
  const acceptances=await tx.legalAcceptance.findMany({where:{userId:{in:brands.map(b=>b.ownerId)},documentKey:'SELLER_TERMS',version:REASON_REFUND_POLICY_VERSION,acceptedAt:{lte:attempt.createdAt}},orderBy:[{acceptedAt:'asc'},{id:'asc'}],select:{id:true,userId:true,version:true}});
  const sellerEvidence=new Map<string,{sellerTermsVersion:string|null;sellerTermsAcceptanceId:string|null}>(brands.map(b=>{const evidence=acceptances.find(a=>a.userId===b.ownerId);return [b.id,{sellerTermsVersion:evidence?.version??null,sellerTermsAcceptanceId:evidence?.id??null}];}));
  const expected = {
    paymentAttemptId:attempt.id,providerTransactionId:attempt.providerTransactionId,currency:'NGN',
    principalMinor:BigInt(proof.transactionNetMinor),verifiedFeeMinor:BigInt(proof.processingFeeMinor),
    grossMinor:BigInt(proof.totalDebitedMinor),buyerTermsVersion:stamped,
  };
  const existing=await tx.reasonRefundCapture.findUnique({where:{paymentAttemptId:attempt.id},include:{components:true}});
  if(existing) {
    if(Object.entries(expected).some(([key,value])=>existing[key as keyof typeof existing]!==value) || existing.components.length!==allocations.length ||
      allocations.some(c=>!existing.components.some(row=>row.componentKey===c.id && row.kind===c.kind && row.brandId===c.brandId && row.principalMinor===c.principalMinor && row.feeMinor===c.feeMinor && row.sellerTermsVersion===(sellerEvidence.get(c.brandId??'')?.sellerTermsVersion??null) && row.sellerTermsAcceptanceId===(sellerEvidence.get(c.brandId??'')?.sellerTermsAcceptanceId??null))))
      throw conflict();
    return existing;
  }
  return tx.reasonRefundCapture.create({data:{...expected,components:{create:allocations.map(c=>({
    componentKey:c.id,kind:c.kind,brandId:c.brandId,principalMinor:c.principalMinor,feeMinor:c.feeMinor,
    ...sellerEvidence.get(c.brandId??''),
  }))}},include:{components:true}});
}
