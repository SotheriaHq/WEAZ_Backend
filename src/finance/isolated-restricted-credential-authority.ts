import { stagePrivateLocalEvent } from './isolated-commerce-local-outbox';
import { createHash } from 'node:crypto';
import type { Prisma, IsolatedCommercePilot } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { lockCurrentSecurityActor } from 'src/auth/access/security-actor';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { ADMIN_PERMISSIONS as P } from 'src/admin/constants/permissions';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { revalidatePrivateIssuerAdmission } from './isolated-commerce-private-scope';
import { assertIsolatedRefundPilot, type IsolatedRefundScope } from './isolated-refund-profile';
import { resolveIsolatedRestrictedTestKey, type RestrictedTestBinding, type ExactRestrictedPayment } from './isolated-restricted-test-paystack';
const deny=()=>new ForbiddenException('Private restricted TEST credential approval required');
type BoundStage=RestrictedTestBinding['stage'];
const scopes:Record<BoundStage,RestrictedTestBinding['scopes']>={CHECKOUT:['transactions:write'],CHECKOUT_VERIFY:['transactions:read'],REFUND_SUBMIT:['transactions:read','disputes_refunds:write'],REFUND_POLL:['transactions:read','disputes_refunds:write']};
const route='/admin/isolated-commerce/:id/provider-credential-approval';
export function restrictedCredentialScopeDigest(run:IsolatedCommercePilot,stage:BoundStage){
 const common=[run.id,run.environment,run.merchantId,run.buyerId,run.sellerOwnerId,run.approverId,run.claimantId,run.configurationId,
   run.configurationVersionId,run.netMinor?.toString(),run.expiresAt.toISOString()];
 const exact=stage==='CHECKOUT'?[run.quoteDigest,run.idempotencyKey,run.callbackUrl]:stage==='CHECKOUT_VERIFY'?[run.quoteDigest,run.reference,run.unifiedSessionId,run.callbackUrl]:
   [run.reference,run.orderId,run.refundId,run.permitId,run.grossMinor?.toString(),run.feeMinor?.toString()];
 if(!run.netMinor||exact.some(x=>typeof x!=='string'||!x))throw deny();
 return createHash('sha256').update('aru:restricted-credential-scope:v1:').update(JSON.stringify([stage,...common,...exact])).digest('hex');
}
const time=async(tx:Prisma.TransactionClient)=>(await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`)[0].now;
export async function approveRestrictedCredentialBinding(tx:Prisma.TransactionClient,manifest:ReturnType<typeof readPrivateApiScope>){
 const live=getLiveSecurityContext();
 if(manifest.providerStage!=='CONTROL'||!live||live.transaction!==tx||live.operation.privateCommerce!==true||live.operation.method!=='POST'||live.operation.route!==route||
   live.operation.path!=='/admin/isolated-commerce/'+manifest.pilotId+'/provider-credential-approval'||live.operation.actor.id!==manifest.approverId||
   live.operation.policy.scope!=='ADMIN'||live.operation.policy.sensitivity!=='CRITICAL_CHANGE'||!live.operation.requiredRoles?.includes('SuperAdmin')||
   !live.operation.requiredAdminPermissions.includes(P.DISPUTES_REFUND))throw deny();
 await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${manifest.pilotId}::uuid FOR UPDATE`;
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId}});
 const now=await time(tx);
 if(!run)throw deny();
 const current=await revalidatePrivateIssuerAdmission(tx,run,manifest,live.operation.actor.id);
 if(current.issuer.sessionId!==live.operation.actor.sid||live.operation.actor.authVersion!==run.approverAuthVersion)throw deny();
 const body=live.operation.body as Record<string,unknown>|null, stage=body?.stage as BoundStage;
 if(!body||Object.keys(body).length!==10||!Object.prototype.hasOwnProperty.call(scopes,stage)||
    body.approved!==true||body.pilotId!==run.id||body.merchantId!==run.merchantId||
    typeof body.integrationId!=='string'||!/^[1-9][0-9]{0,19}$/.test(body.integrationId)||
    typeof body.credentialSha256!=='string'||!/^[a-f0-9]{64}$/.test(body.credentialSha256)||
    typeof body.expiresAt!=='string'||typeof body.approvedUntil!=='string'||!Array.isArray(body.scopes)||
    body.scopes.length!==scopes[stage].length||!scopes[stage].every(s=>(body.scopes as unknown[]).includes(s))||
    body.scopeDigest!==restrictedCredentialScopeDigest(run,stage)||run.stage!==(stage==='CHECKOUT'?'QUOTED':stage==='CHECKOUT_VERIFY'?'INITIALIZED':'HANDOFF'))throw deny();
 const expiry=new Date(body.expiresAt),approvedUntil=new Date(body.approvedUntil);
 if(!Number.isFinite(expiry.getTime())||!Number.isFinite(approvedUntil.getTime())||expiry.toISOString()!==body.expiresAt||
   approvedUntil.toISOString()!==body.approvedUntil||approvedUntil<=now||approvedUntil>expiry||approvedUntil>run.expiresAt||
   expiry.getTime()-now.getTime()>7*86400000)throw deny();
 const [challengeId]=(live.operation.proof??'').split('.');
 if(!/^[0-9a-f-]{36}$/i.test(challengeId??''))throw deny();
 const challenge=await tx.securityStepUpChallenge.findFirst({where:{id:challengeId,userId:run.approverId,sessionId:current.issuer.sessionId,
  authVersion:run.approverAuthVersion,method:'POST',route,sensitivity:'CRITICAL_CHANGE',operationDigest:live.operation.operationDigest,
  usedAt:{not:null},verifiedAt:{not:null},usedByRequestId:live.operation.requestId},select:{usedAt:true,verifiedAt:true,expiresAt:true}});
 if(!challenge?.verifiedAt||!challenge.usedAt||challenge.expiresAt<=now||challenge.verifiedAt>now||challenge.usedAt>now||now.getTime()-challenge.verifiedAt.getTime()>=300000)throw deny();
 await tx.isolatedCommerceRestrictedCredential.create({data:{pilotId:run.id,stage,merchantId:run.merchantId,
   integrationId:body.integrationId,credentialSha256:body.credentialSha256,scopes:[...scopes[stage]],expiresAt:expiry,approvedUntil,
   approvedById:run.approverId,approvedByAuthVersion:run.approverAuthVersion,approvedSessionId:current.issuer.sessionId,proofChallengeId:challengeId,
   scopeDigest:restrictedCredentialScopeDigest(run,stage),createdAt:now}});
 return {pilotId:run.id,stage,approvedUntil};
}

export async function readRestrictedRefundAuthority(tx:Prisma.TransactionClient,scope:IsolatedRefundScope,operationCheck?:'post'|'poll'){
 await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${scope.pilotId}::uuid FOR UPDATE`;
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:scope.pilotId}});
 const now=await time(tx);
 assertIsolatedRefundPilot(scope,run,now);
 if(!run||!run.reference)throw deny();
 const current=await revalidatePrivateIssuerAdmission(tx,run,{pilotId:scope.pilotId,buyerId:scope.buyerId,merchantId:scope.merchantId,approverId:run.approverId},run.claimantId,'worker');
 const stage=scope.stage==='SUBMIT'?'REFUND_SUBMIT':'REFUND_POLL';
 const stored=await tx.isolatedCommerceRestrictedCredential.findUnique({where:{pilotId_stage:{pilotId:run.id,stage}}});
 if(!stored||stored.merchantId!==run.merchantId||stored.scopeDigest!==restrictedCredentialScopeDigest(run,stage)||stored.approvedById!==run.approverId||
    stored.approvedByAuthVersion!==run.approverAuthVersion||stored.approvedSessionId!==current.issuer.sessionId||stored.approvedUntil>run.expiresAt)throw deny();
 const binding:RestrictedTestBinding=Object.freeze({stage,merchantId:stored.merchantId,integrationId:stored.integrationId,
   credentialSha256:stored.credentialSha256,expiresAt:stored.expiresAt,approvedUntil:stored.approvedUntil,
   scopes:stored.scopes as unknown as RestrictedTestBinding['scopes']});
 const attempt=await tx.paymentAttempt.findUnique({where:{reference:run.reference}});
 if(!attempt||attempt.provider!=='PAYSTACK'||attempt.providerMode!=='test'||attempt.paystackEnvironment!=='test'||
   attempt.paystackMerchantId!==scope.merchantId||attempt.buyerId!==scope.buyerId||!attempt.providerTransactionId||!run.netMinor||!run.grossMinor)throw deny();
 if(operationCheck){
   const permit=await tx.paystackTestRefundPermit.findUnique({where:{id:scope.permitId}});
   const refund=await tx.customOrderQueueRefund.findUnique({where:{id:scope.refundId}});
   if(!permit||!permit.consumedAt||permit.revokedAt||permit.consumedRefundId!==scope.refundId||permit.paymentAttemptId!==attempt.id||
      !refund||refund.paymentAttemptId!==attempt.id||refund.customOrderId!==scope.orderId||refund.attempts!==1)throw deny();
   if(operationCheck==='poll'){
     if(scope.stage!=='POLL'||refund.status!=='PROCESSING'||!scope.providerRefundId||refund.providerRefundId!==scope.providerRefundId)throw deny();
   }else{
     if(scope.stage!=='SUBMIT'||permit.expiresAt<=now||refund.status!=='SUBMITTING'||refund.providerRefundId||!refund.leaseToken||permit.consumedLeaseToken!==refund.leaseToken)throw deny();
     const events=await tx.paymentEvent.findMany({where:{paymentAttemptId:attempt.id,type:'SIT_EXACT_TEST_REFUND_POST_AUTHORIZED',
       providerEventKey:'sit-exact-refund-permit:'+scope.permitId+':post'},take:2});
     const event=events[0],body=event?.payload as Record<string,unknown>|null;
     if(events.length!==1||event.source!=='custom-order-queue-refund-worker'||!body||body.permitId!==scope.permitId||
        body.refundId!==scope.refundId||body.reference!==scope.reference||body.netMinor!==scope.netMinor.toString())throw deny();
   }
 }
 const expected:ExactRestrictedPayment=Object.freeze({merchantId:scope.merchantId,integrationId:binding.integrationId,reference:scope.reference,
   transactionId:attempt.providerTransactionId,netMinor:scope.netMinor,grossMinor:scope.grossMinor,refundReference:'aru-'+scope.refundId});
 resolveIsolatedRestrictedTestKey(binding,now);
 return {binding,expected};
}


export async function assertRestrictedCheckoutWritePreflight(tx:Prisma.TransactionClient,run:IsolatedCommercePilot,manifest:ReturnType<typeof readPrivateApiScope>){
 const live=getLiveSecurityContext();
 if(!live||live.operation.privateCommerce!==true||live.operation.route!=='/payment/initialize-unified'||
   live.operation.actor.id!==manifest.buyerId||manifest.providerStage!=='CHECKOUT_WRITE'||run.stage!=='QUOTED')throw deny();
 const now=await time(tx);
 const authority=await revalidatePrivateIssuerAdmission(tx,run,manifest,live.operation.actor.id);
 const stored=await tx.isolatedCommerceRestrictedCredential.findUnique({where:{pilotId_stage:{pilotId:run.id,stage:'CHECKOUT'}}});
 if(!stored||stored.merchantId!==run.merchantId||stored.scopeDigest!==restrictedCredentialScopeDigest(run,'CHECKOUT')||stored.approvedById!==run.approverId||
   stored.approvedByAuthVersion!==run.approverAuthVersion||stored.approvedSessionId!==authority.issuer.sessionId||stored.approvedUntil>run.expiresAt)throw deny();
 const binding:RestrictedTestBinding={stage:'CHECKOUT',merchantId:stored.merchantId,integrationId:stored.integrationId,credentialSha256:stored.credentialSha256,
   expiresAt:stored.expiresAt,approvedUntil:stored.approvedUntil,scopes:stored.scopes as unknown as RestrictedTestBinding['scopes']};
 resolveIsolatedRestrictedTestKey(binding,now);
}
export type ExactRestrictedCheckout=Readonly<{merchantId:string;integrationId:string;reference:string;netMinor:bigint;callbackUrl:string;email:string}>;
export async function readRestrictedCheckoutAuthority(tx:Prisma.TransactionClient,manifest:ReturnType<typeof readPrivateApiScope>,reference:string,operation:'initialize'|'verify',requested:{buyerId:string;currency:string;netMinor:bigint;email?:string;callbackUrl?:string}){
 const live=getLiveSecurityContext(),stage=operation==='initialize'?'CHECKOUT':'CHECKOUT_VERIFY';
 const route=operation==='initialize'?'/payment/initialize-unified':'/payment/verify';
 if(!live||live.transaction||live.operation.privateCommerce!==true||live.operation.actor.id!==manifest.buyerId||
   live.operation.actor.role!=='User'||live.operation.route!==route||live.operation.method!=='POST'||
   manifest.providerStage!==(operation==='initialize'?'CHECKOUT_WRITE':'CHECKOUT_READ'))throw deny();
 await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${manifest.pilotId}::uuid FOR UPDATE`;
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId}});
 const now=await time(tx);
 if(!run||run.stage!=='INITIALIZED'||run.reference!==reference||!run.netMinor||!run.unifiedSessionId||!run.intentId)throw deny();
 const independent=await revalidatePrivateIssuerAdmission(tx,run,manifest,live.operation.actor.id);
 const buyer=await lockCurrentSecurityActor(tx,live.operation.actor);
 if(buyer.user.authVersion!==run.buyerAuthVersion||buyer.session.parentSessionId||buyer.session.riskState!=='NORMAL')throw deny();
 const currentBuyer=await tx.user.findUnique({where:{id:buyer.user.id},select:{email:true,isEmailVerified:true,type:true}});
 if(!currentBuyer?.isEmailVerified||currentBuyer.type!=='REGULAR')throw deny();
 const stored=await tx.isolatedCommerceRestrictedCredential.findUnique({where:{pilotId_stage:{pilotId:run.id,stage}}});
 if(!stored||stored.merchantId!==run.merchantId||stored.scopeDigest!==restrictedCredentialScopeDigest(run,stage)||stored.approvedById!==run.approverId||
   stored.approvedByAuthVersion!==run.approverAuthVersion||stored.approvedSessionId!==independent.issuer.sessionId||stored.approvedUntil>run.expiresAt)throw deny();
 const binding:RestrictedTestBinding=Object.freeze({stage,merchantId:stored.merchantId,integrationId:stored.integrationId,credentialSha256:stored.credentialSha256,
   expiresAt:stored.expiresAt,approvedUntil:stored.approvedUntil,scopes:stored.scopes as unknown as RestrictedTestBinding['scopes']});
 const attempt=await tx.paymentAttempt.findUnique({where:{reference}});
 if(!attempt||attempt.provider!=='PAYSTACK'||attempt.providerMode!=='test'||attempt.paystackEnvironment!=='test'||attempt.paystackMerchantId!==run.merchantId||
   attempt.buyerId!==run.buyerId||attempt.checkoutSessionId!==run.unifiedSessionId||attempt.checkoutIntentId!==run.intentId||
   attempt.currency!=='NGN'||toExactMinorUnits(attempt.amount,'NGN')!==run.netMinor||attempt.callbackUrl!==run.callbackUrl||
   (operation==='initialize'?attempt.status!=='PROCESSING':!['PROCESSING','REQUIRES_ACTION','PENDING'].includes(attempt.status)))throw deny();
 const expected:ExactRestrictedCheckout=Object.freeze({merchantId:run.merchantId,integrationId:binding.integrationId,reference,
   netMinor:run.netMinor,callbackUrl:run.callbackUrl,email:currentBuyer.email});
 if(requested.buyerId!==run.buyerId||requested.currency!=='NGN'||requested.netMinor!==expected.netMinor||
   (operation==='initialize'&&(requested.email!==expected.email||requested.callbackUrl!==expected.callbackUrl)))throw deny();
 resolveIsolatedRestrictedTestKey(binding,now);
 if(operation==='verify'){
   const dispatched=await tx.paymentEvent.findFirst({where:{paymentAttemptId:attempt.id,type:'ISOLATED_RESTRICTED_CHECKOUT_DISPATCH_AUTHORIZED',providerEventKey:'isolated-restricted-checkout-init:'+run.id}});
   if(!dispatched)throw deny();
   const data=dispatched.payload as Record<string,unknown>|null;
   if(!data||data.pilotId!==run.id||data.reference!==reference||data.netMinor!==run.netMinor.toString()||data.merchantId!==run.merchantId)throw deny();
 }
 if(operation==='initialize'){
   if(attempt.providerAccessCode||attempt.providerTransactionId)throw deny();
   const event=await tx.paymentEvent.createMany({data:[{paymentAttemptId:attempt.id,type:'ISOLATED_RESTRICTED_CHECKOUT_DISPATCH_AUTHORIZED',source:'private-restricted-checkout',
     providerEventKey:'isolated-restricted-checkout-init:'+run.id,processedAt:now,
     payload:{pilotId:run.id,reference,netMinor:run.netMinor.toString(),merchantId:run.merchantId}}],skipDuplicates:true});
   if(event.count!==1)throw deny();
   await stagePrivateLocalEvent(tx,run,'PAYMENT_RESERVED',reference);
 }
 return {binding,expected};
}
