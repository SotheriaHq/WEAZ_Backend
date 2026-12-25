import {isPrivateLocalEventKind,stagePrivateLocalEvent} from './isolated-commerce-local-outbox';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { lockCurrentSecurityActor } from 'src/auth/access/security-actor';
import { paystackMerchant } from 'src/common/utils/paystack-secret';
import { presentPaymentBreakdown } from 'src/payment/payment-breakdown';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { lockIsolatedCommerceStage } from './isolated-commerce-stage-authority';

type Action='PRICE'|'BAG'|'CAPTURE'|'ACCEPT'|'EXTENSION'|'DISPUTE'|'CLAIM'|'PERMIT'|'HANDOFF';
const transitions={
 PRICE:['EMPTY','PREVIEWED','/custom-orders/price-preview','buyer'],
 BAG:['PREVIEWED','BAGGED','/custom-orders','buyer'],
 CAPTURE:['INITIALIZED','CAPTURED','/payment/verify','buyer'],
 ACCEPT:['CAPTURED','BRAND_ACCEPTED','/brands/:brandId/custom-orders/:id/accept','sellerOwner'],
 EXTENSION:['BRAND_ACCEPTED','EXTENSION_REQUESTED','/brands/:brandId/custom-orders/:id/extension-requests','sellerOwner'],
 DISPUTE:['EXTENSION_REQUESTED','DISPUTE_OPEN','/custom-orders/:id/extension-requests/:requestId/respond','buyer'],
 CLAIM:['DISPUTE_OPEN','CLAIMED','/admin/dispute-queue/:id/claim','claimant'],
 PERMIT:['CLAIMED','PERMIT_ISSUED','/admin/custom-order-queue/orders/:id/test-fee-refund-permit','approver'],
 HANDOFF:['PERMIT_ISSUED','HANDOFF','/admin/dispute-queue/:id/test-fee-refund-resolution','claimant'],
} as const;
const reject=()=>new ConflictException('ISOLATED_COMMERCE_OBSERVATION_MISMATCH');

export async function bindObservedIsolatedStage(tx:Prisma.TransactionClient,pilotId:string,action:Action,resourceId:string) {
 const live=getLiveSecurityContext(), [stage,next,route,actorKind]=transitions[action];
 if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1'||process.env.APP_ENV!=='sit'||!live||
    live.transaction!==tx||live.operation.method!=='POST'||live.operation.route!==route)throw new ForbiddenException('Live isolated transaction required');
 const {run,now}=await lockIsolatedCommerceStage(tx,pilotId,stage);
 if((live.operation.privateCommerce===true?readPrivateApiScope().merchantId:paystackMerchant())!==run.merchantId)throw reject();
 const actor=live.operation.actor, current=await lockCurrentSecurityActor(tx,actor);
 if(current.session.riskState!=='NORMAL'||actor.id!==run[`${actorKind}Id`]||actor.authVersion!==run[`${actorKind}AuthVersion`]||
   ((actorKind==='buyer'||actorKind==='sellerOwner')?actor.role!=='User':actorKind==='approver'?actor.role!=='SuperAdmin':!['Admin','SuperAdmin'].includes(actor.role)))throw reject();
 if((action==='PERMIT'||action==='HANDOFF')&&(!live.operation.proof||live.operation.policy.sensitivity!=='CRITICAL_CHANGE'||live.operation.policy.scope!=='ADMIN'))throw reject();
 const path=live.operation.path;
 if(action==='DISPUTE'&&path!==('/custom-orders/'+run.orderId+'/extension-requests/'+run.extensionRequestId+'/respond')||action==='CLAIM'&&path!==('/admin/dispute-queue/'+run.disputeId+'/claim')||action==='PERMIT'&&path!==('/admin/custom-order-queue/orders/'+run.orderId+'/test-fee-refund-permit')||action==='HANDOFF'&&path!==('/admin/dispute-queue/'+run.disputeId+'/test-fee-refund-resolution'))throw reject();
 const data:Prisma.IsolatedCommercePilotUpdateInput={stage:next,version:{increment:1}};
 if(action==='PRICE'){
   const intent=await tx.customOrderCheckoutIntent.findUnique({where:{id:resourceId}});
   if(!intent||intent.buyerId!==run.buyerId||intent.configurationId!==run.configurationId||
      intent.configurationVersionId!==run.configurationVersionId||intent.currency!=='NGN'||intent.expiresAt<=now||
      intent.consumedAt||await tx.paymentAttempt.count({where:{buyerId:run.buyerId}}))throw reject();
   const config=await tx.customOrderConfiguration.findUnique({where:{id:run.configurationId},include:{brand:true}});
   if(!config||config.brand.ownerId!==run.sellerOwnerId)throw reject();
   data.intentId=intent.id;
 } else if(action==='BAG'){
   const session=await tx.customOrderCheckoutSession.findUnique({where:{id:resourceId},include:{checkoutIntent:true}});
   if(!session||session.buyerId!==run.buyerId||session.checkoutIntentId!==run.intentId||
      session.checkoutIntent.buyerId!==run.buyerId||session.checkoutIntent.configurationId!==run.configurationId||
      session.checkoutIntent.configurationVersionId!==run.configurationVersionId||session.checkoutIntent.expiresAt<=now||
      session.customOrderId||session.lastAttemptId||session.attemptsCount!==0||session.status!=='SUBMITTED'||
      await tx.customOrderCheckoutSession.count({where:{buyerId:run.buyerId}})!==1||await tx.paymentAttempt.count({where:{buyerId:run.buyerId}}))throw reject();
   data.customSessionId=session.id;
 } else if(action==='CAPTURE'){
   if(!run.reference||!run.netMinor||!run.unifiedSessionId||!run.customSessionId)throw reject();
   const attempt=await tx.paymentAttempt.findUnique({where:{reference:run.reference}});
   const order=await tx.customOrder.findUnique({where:{id:resourceId}});
   const session=await tx.customOrderCheckoutSession.findUnique({where:{id:run.customSessionId}});
   if(!attempt||!order||!session||attempt.buyerId!==run.buyerId||attempt.checkoutSessionId!==run.unifiedSessionId||
     attempt.checkoutIntentId!==run.intentId||attempt.provider!=='PAYSTACK'||attempt.providerMode!=='test'||attempt.paystackEnvironment!=='test'||
     attempt.paystackMerchantId!==run.merchantId||attempt.status!=='PAID'||attempt.currency!=='NGN'||
     session.customOrderId!==order.id||session.lastAttemptId!==attempt.id||order.buyerId!==run.buyerId||
     order.paymentReference!==run.reference||order.paymentStatus!=='PAID'||order.currency!=='NGN'||
     await tx.paymentAttempt.count({where:{buyerId:run.buyerId}})!==1||
     await tx.order.count({where:{paymentReference:run.reference}})!==0||
     await tx.customOrder.count({where:{paymentReference:run.reference}})!==1)throw reject();
   const requested=attempt.requestSnapshot as Record<string,unknown>|null;
   if(typeof requested?.customerFeeAcceptedAt!=='string'||requested.customerFeeLegacyReconciled===true)throw reject();
   const evidence=presentPaymentBreakdown(attempt);
   if(!evidence||evidence.evidence!=='VERIFIED'||evidence.processingFeeMinor===null||evidence.processingFeeMinor<=0||
     evidence.totalDebitedMinor===null||BigInt(evidence.transactionNetMinor)!==run.netMinor||
     evidence.totalDebitedMinor!==evidence.transactionNetMinor+evidence.processingFeeMinor)throw reject();
   const captures=await tx.paymentCaptureEvidence.findMany({where:{paymentAttemptId:attempt.id}});
   if(captures.length!==1||captures[0].provider!=='PAYSTACK'||captures[0].disposition!=='APPLIED'||captures[0].environment!=='test'||
     captures[0].paystackMerchantId!==run.merchantId||captures[0].reference!==run.reference||
     captures[0].providerTransactionId!==attempt.providerTransactionId||captures[0].currency!=='NGN'||captures[0].amountMinor!==BigInt(evidence.totalDebitedMinor))throw reject();
   data.orderId=order.id;data.grossMinor=BigInt(evidence.totalDebitedMinor);data.feeMinor=BigInt(evidence.processingFeeMinor);
 } else if(action==='ACCEPT'||action==='EXTENSION'){
   if(!run.orderId)throw reject();
   const order=await tx.customOrder.findUnique({where:{id:run.orderId},include:{brand:true}});
   if(!order||order.brand.ownerId!==run.sellerOwnerId||order.buyerId!==run.buyerId||order.lane!=='ACTIVE'||
     order.paymentStatus!=='PAID'||order.status!=='ACCEPTED'||!order.acceptedAt)throw reject();
   if(action==='ACCEPT'){if(resourceId!==order.id)throw reject();}
   else {
     const extension=await tx.customOrderExtensionRequest.findUnique({where:{id:resourceId}});
     if(!extension||extension.customOrderId!==order.id||extension.requestedByBrandId!==order.brandId||
       extension.targetType!==run.extensionTargetType||extension.requestedExtraDays!==run.extensionDays||extension.sequence!==1||
       extension.buyerResponseStatus!=='OPEN'||!extension.respondByAt||extension.respondByAt<=now||
       await tx.customOrderExtensionRequest.count({where:{customOrderId:order.id}})!==1)throw reject();
     data.extensionRequestId=extension.id;
   }
 } else if(action==='DISPUTE'||action==='CLAIM'){
   if(!run.orderId)throw reject();
   const dispute=await tx.customOrderDispute.findUnique({where:{id:resourceId},include:{customOrder:true}});
   if(!dispute||dispute.customOrderId!==run.orderId||dispute.openedById!==run.buyerId||
     dispute.customOrder.lane!=='ACTIVE'||dispute.customOrder.status!=='DISPUTED'||
     !['OPEN','ADMIN_REVIEW','BRAND_RESPONDED'].includes(dispute.status)||dispute.proposedResolution||dispute.resolution||dispute.handoverToAdminId)throw reject();
   if(action==='DISPUTE'){
     const extension=run.extensionRequestId ? await tx.customOrderExtensionRequest.findUnique({where:{id:run.extensionRequestId}}) : null;
     if(!extension||extension.customOrderId!==run.orderId||extension.buyerResponseStatus!=='REJECTED'||!extension.resolvedAt||dispute.reasonType!=='UNREASONABLE_DELAY'||dispute.customOrder.adminInterventionReason!=='EXTENSION_REJECTED')throw reject();
     if(dispute.claimedByAdminId||await tx.customOrderDispute.count({where:{customOrderId:run.orderId}})!==1)throw reject();
     data.disputeId=dispute.id;
   } else if(dispute.id!==run.disputeId||dispute.claimedByAdminId!==run.claimantId||!dispute.claimedAt)throw reject();
 } else if(action==='PERMIT'){
   const permit=await tx.paystackTestRefundPermit.findUnique({where:{id:resourceId}});
   if(!permit||permit.customOrderId!==run.orderId||permit.disputeId!==run.disputeId||permit.reference!==run.reference||
     permit.merchantId!==run.merchantId||permit.buyerId!==run.buyerId||permit.claimedAdminId!==run.claimantId||
     permit.approvedById!==run.approverId||permit.claimedAdminAuthVersion!==run.claimantAuthVersion||permit.approvedByAuthVersion!==run.approverAuthVersion||
     permit.netMinor!==run.netMinor||permit.grossMinor!==run.grossMinor||permit.feeMinor!==run.feeMinor||
     permit.revokedAt||permit.consumedAt||permit.expiresAt<=now)throw reject();
   data.permitId=permit.id;
 } else {
   if(!run.permitId||!run.disputeId)throw reject();
   const permit=await tx.paystackTestRefundPermit.findUnique({where:{id:run.permitId}});
   const dispute=await tx.customOrderDispute.findUnique({where:{id:run.disputeId}});
   const refund=await tx.customOrderQueueRefund.findUnique({where:{id:resourceId}});
   if(!permit||!dispute||!refund||permit.revokedAt||permit.consumedAt||permit.expiresAt<=now||
     dispute.status!=='RESOLVED'||dispute.resolution!=='CANCEL_AND_REFUND'||dispute.resolvedByAdminId!==run.claimantId||
     refund.customOrderId!==run.orderId||refund.paymentAttemptId!==permit.paymentAttemptId||refund.status!=='REQUESTED'||
     refund.attempts!==0||refund.providerRefundId||refund.currency!=='NGN'||toExactMinorUnits(refund.amount,'NGN')!==run.netMinor||
     await tx.customOrderQueueRefund.count({where:{paymentAttemptId:permit.paymentAttemptId}})!==1)throw reject();
   data.refundId=refund.id;
 }
 getLiveSecurityContext();
 const updated=await tx.isolatedCommercePilot.update({where:{id:pilotId},data});
 if(live.operation.privateCommerce===true&&isPrivateLocalEventKind(next))await stagePrivateLocalEvent(tx,updated,next,resourceId);
 return updated;
}
