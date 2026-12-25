import { assertRestrictedCheckoutWritePreflight } from './isolated-restricted-credential-authority';
import { paystackMerchant } from 'src/common/utils/paystack-secret';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { revalidatePrivateIssuerAdmission } from './isolated-commerce-private-scope';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { lockCurrentSecurityActor } from 'src/auth/access/security-actor';

const reject=()=>new ConflictException('ISOLATED_COMMERCE_STAGE_OR_APPROVAL_MISMATCH');
const utc=async(tx:Prisma.TransactionClient)=> (await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`)[0].now;

export async function lockIsolatedCommerceStage(tx:Prisma.TransactionClient,id:string,stage:string) {
  await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${id}::uuid FOR UPDATE`;
  const run=await tx.isolatedCommercePilot.findUnique({where:{id}});
  const now=await utc(tx);
  if(!run||run.environment!=='sit'||run.revokedAt||run.expiresAt<=now||run.stage!==stage) throw reject();
  const live=getLiveSecurityContext();
  if(live?.operation.privateCommerce===true)await revalidatePrivateIssuerAdmission(tx,run,readPrivateApiScope(),live.operation.actor.id);
  return {run,now};
}

export async function admitIsolatedCheckoutInitialization(tx:Prisma.TransactionClient, id:string, exact:{
  customSessionId:string; quoteDigest:string; idempotencyKey:string; netMinor:bigint; callbackUrl:string
}) {
  const live=getLiveSecurityContext();
  if(!live||live.transaction!==tx||live.operation.method!=='POST'||live.operation.route!=='/payment/initialize-unified')
    throw new ForbiddenException('Live isolated checkout transaction required');
  const {run,now}=await lockIsolatedCommerceStage(tx,id,'QUOTED');
  if(live.operation.privateCommerce===true)await assertRestrictedCheckoutWritePreflight(tx,run,readPrivateApiScope());
  if(process.env.PAYSTACK_DEPLOYMENT!=='sit'||(live.operation.privateCommerce===true?readPrivateApiScope().merchantId:paystackMerchant())!==run.merchantId)throw reject();
  const actor=live.operation.actor;
  const currentBuyer=await lockCurrentSecurityActor(tx,actor);
  if(currentBuyer.session.riskState!=='NORMAL')throw reject();
  if(actor.role!=='User'||actor.id!==run.buyerId||actor.authVersion!==run.buyerAuthVersion||
    !run.quoteExpiresAt||run.quoteExpiresAt<=now||run.customSessionId!==exact.customSessionId||run.quoteDigest!==exact.quoteDigest||
    run.idempotencyKey!==exact.idempotencyKey||run.netMinor!==exact.netMinor||run.callbackUrl!==exact.callbackUrl)throw reject();
  const approval=await tx.isolatedCommerceCheckoutApproval.findUnique({where:{pilotId:id}});
  if(!approval||approval.approverId!==run.approverId||approval.authVersion!==run.approverAuthVersion||
    approval.consumedAt||approval.expiresAt<=now||approval.quoteDigest!==run.quoteDigest||
    approval.idempotencyKey!==run.idempotencyKey||approval.netMinor!==run.netMinor||approval.callbackUrl!==run.callbackUrl)throw reject();
  const currentApprover=await lockCurrentSecurityActor(tx,{id:run.approverId,role:'SuperAdmin',authVersion:run.approverAuthVersion,sid:approval.sessionId});
  if(currentApprover.session.riskState!=='NORMAL')throw reject();
  await tx.$queryRaw`SELECT id FROM "CustomOrderCheckoutSession" WHERE id=${exact.customSessionId}::uuid FOR UPDATE`;
  const session=await tx.customOrderCheckoutSession.findUnique({where:{id:exact.customSessionId},include:{checkoutIntent:true}});
  if(!session||session.buyerId!==run.buyerId||session.checkoutIntentId!==run.intentId||session.checkoutIntent.buyerId!==run.buyerId||session.checkoutIntent.configurationId!==run.configurationId||session.checkoutIntent.configurationVersionId!==run.configurationVersionId||session.checkoutIntent.expiresAt<=now||session.customOrderId||session.lastAttemptId||session.attemptsCount!==0||session.status!=='SUBMITTED'||await tx.paymentAttempt.count({where:{buyerId:run.buyerId}}))throw reject();
  const changed=await tx.isolatedCommerceCheckoutApproval.updateMany({where:{pilotId:id,consumedAt:null,expiresAt:{gt:now}},data:{consumedAt:now,consumedRequestId:live.operation.requestId}});
  if(changed.count!==1)throw reject();
  return tx.isolatedCommercePilot.update({where:{id},data:{stage:'INITIALIZING',version:{increment:1}}});
}

export async function issueIsolatedCheckoutApproval(tx:Prisma.TransactionClient,id:string) {
  const live=getLiveSecurityContext();
  const route='/admin/isolated-commerce/:id/checkout-approval';
  if(!live||live.transaction!==tx||live.operation.method!=='POST'||live.operation.route!==route||
     live.operation.path!==('/admin/isolated-commerce/'+id+'/checkout-approval')||!live.operation.proof||
     live.operation.policy.sensitivity!=='CRITICAL_CHANGE'||live.operation.policy.scope!=='ADMIN')
    throw new ForbiddenException('Exact independently approved checkout action required');
  const {run,now}=await lockIsolatedCommerceStage(tx,id,'QUOTED');
  const actor=live.operation.actor;
  await lockCurrentSecurityActor(tx,actor);
  const body=live.operation.body as Record<string,unknown>|null;
  if(actor.role!=='SuperAdmin'||actor.id!==run.approverId||actor.authVersion!==run.approverAuthVersion||
     !run.netMinor||!run.quoteDigest||!run.idempotencyKey||!run.quoteExpiresAt||run.quoteExpiresAt<=now||!body||
     Object.keys(body).length!==4||body.quoteDigest!==run.quoteDigest||body.idempotencyKey!==run.idempotencyKey||
     body.netMinor!==run.netMinor.toString()||body.callbackUrl!==run.callbackUrl)throw reject();
  return tx.isolatedCommerceCheckoutApproval.create({data:{pilotId:id,approverId:actor.id,authVersion:actor.authVersion,sessionId:actor.sid,
    quoteDigest:run.quoteDigest,idempotencyKey:run.idempotencyKey,netMinor:run.netMinor,callbackUrl:run.callbackUrl,
    expiresAt:new Date(Math.min(run.expiresAt.getTime(),run.quoteExpiresAt.getTime(),now.getTime()+10*60_000))}});
}
