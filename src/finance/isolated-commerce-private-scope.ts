import { verifyPrivateSessionBinding } from 'src/auth/access/private-commerce-session-authority';
import { ForbiddenException, Injectable, Module } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { AdminAuditAction, type Prisma, type IsolatedCommercePilot } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ADMIN_PERMISSIONS as P } from 'src/admin/constants/permissions';
import { lockCurrentSecurityActor } from 'src/auth/access/security-actor';
import { lockSecurityAccount } from 'src/auth/access/lock-security-account';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { IndependentlyIssuedPilotScope } from './isolated-commerce-private-scope-contract';

type Manifest = ReturnType<typeof readPrivateApiScope>;
type AuthorityScope = Pick<Manifest,'pilotId'|'buyerId'|'merchantId'|'approverId'>;
const reject=()=>new ForbiddenException('Independent private commerce admission required');
const issueRoute='/admin/isolated-commerce/:id/issuer-admission';
const stageScope: Record<string,{role:'buyer'|'sellerOwner'|'claimant'|'approver';stage:string;method:'GET'|'POST'}>={
 '/custom-orders/price-preview':{role:'buyer',stage:'EMPTY',method:'POST'},
 '/custom-orders':{role:'buyer',stage:'PREVIEWED',method:'POST'},
 '/payment/quote-isolated-unified':{role:'buyer',stage:'BAGGED',method:'POST'},
 '/payment/initialize-unified':{role:'buyer',stage:'QUOTED',method:'POST'},
 '/payment/verify':{role:'buyer',stage:'INITIALIZED',method:'POST'},
 '/brands/:brandId/custom-orders/:id/accept':{role:'sellerOwner',stage:'CAPTURED',method:'POST'},
 '/brands/:brandId/custom-orders/:id/extension-requests':{role:'sellerOwner',stage:'BRAND_ACCEPTED',method:'POST'},
 '/custom-orders/:id/extension-requests/:requestId/respond':{role:'buyer',stage:'EXTENSION_REQUESTED',method:'POST'},
 '/admin/dispute-queue/:id/claim':{role:'claimant',stage:'DISPUTE_OPEN',method:'POST'},
 '/admin/isolated-commerce/:id/checkout-approval':{role:'approver',stage:'QUOTED',method:'POST'},
 '/admin/custom-order-queue/orders/:id/test-fee-refund-permit':{role:'approver',stage:'CLAIMED',method:'POST'},
 '/admin/dispute-queue/:id/test-fee-refund-resolution':{role:'claimant',stage:'PERMIT_ISSUED',method:'POST'},
};
const isPrivate=()=>process.env.APP_ENV==='sit'&&process.env.ARU_ISOLATED_COMMERCE_RUNTIME==='exact-commerce-api-v1';
const dbNow=async(tx:Prisma.TransactionClient)=>(await tx.$queryRaw<Array<{now:Date}>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`)[0].now;
async function factorDigest(tx:Prisma.TransactionClient,userId:string,now:Date){
 const factors=await tx.securityFactor.findMany({where:{userId,verifiedAt:{not:null},revokedAt:null,OR:[{expiresAt:null},{expiresAt:{gt:now}}]},
  take:11,select:{id:true,kind:true,verifiedAt:true},orderBy:{id:'asc'}});
 if(!factors.length||factors.length>10||factors.some(f=>!f.verifiedAt))throw reject();
 return createHash('sha256').update('aru:isolated-commerce-actor-factor-v1:').update(JSON.stringify(factors.map(f=>[f.id,f.kind,f.verifiedAt!.toISOString()]))).digest('hex');
}
async function readAdmin(tx:Prisma.TransactionClient,id:string,version:number,role:'claimant'|'approver',now:Date,expiresAt:Date,sessionId?:string){
 const actor=await tx.user.findUnique({where:{id},select:{role:true,status:true,authVersion:true,mustResetPassword:true,isEmailVerified:true,passwordCredentialStatus:true,
  adminPermissionGrants:{select:{permissionCode:true}}}});
 if(!actor||actor.status!=='ACTIVE'||actor.authVersion!==version||actor.mustResetPassword||!actor.isEmailVerified||actor.passwordCredentialStatus!=='ENABLED'||
  (role==='approver'?actor.role!=='SuperAdmin':!['Admin','SuperAdmin'].includes(actor.role)))throw reject();
 if(role==='claimant'&&actor.role!=='SuperAdmin'&&![P.DISPUTES_CLAIM,P.DISPUTES_RESOLVE,P.DISPUTES_REFUND].every(code=>actor.adminPermissionGrants.some(g=>g.permissionCode===code)))throw reject();
 const sessions=await tx.refreshToken.findMany({where:{userId:id,issuedAuthVersion:version,sessionVersion:1,parentSessionId:null,riskState:'NORMAL',expiresAt:{gte:expiresAt},
  ...(sessionId?{id:sessionId}:{})},select:{id:true,expiresAt:true},take:2});
 if(sessions.length!==1||sessions[0].expiresAt<=now)throw reject();
 return {sessionId:sessions[0].id,factorDigest:await factorDigest(tx,id,now),role:actor.role};
}
function assertManifest(run:IsolatedCommercePilot,manifest:AuthorityScope,now:Date,runtime:'api'|'worker'='api'){
 const correctRuntime=runtime==='api'?isPrivate():process.env.APP_ENV==='sit'&&process.env.ARU_ISOLATED_REFUND_RUNTIME==='exact-refund-worker-v1'&&
   !process.env.ARU_ISOLATED_COMMERCE_RUNTIME&&run.stage==='HANDOFF';
 if(!correctRuntime||run.id!==manifest.pilotId||run.environment!=='sit'||run.merchantId!==manifest.merchantId||
  run.buyerId!==manifest.buyerId||run.approverId!==manifest.approverId||run.revokedAt||run.expiresAt<=now||
  new Set([run.buyerId,run.sellerOwnerId,run.claimantId,run.approverId]).size!==4)throw reject();
}
function exactApprovalBody(run:IsolatedCommercePilot,body:unknown){
 const record=body as Record<string,unknown>|null;
 const exact={approved:true,pilotId:run.id,merchantId:run.merchantId,buyerId:run.buyerId,buyerAuthVersion:run.buyerAuthVersion,
  sellerOwnerId:run.sellerOwnerId,sellerOwnerAuthVersion:run.sellerOwnerAuthVersion,claimantId:run.claimantId,claimantAuthVersion:run.claimantAuthVersion,
  approverId:run.approverId,approverAuthVersion:run.approverAuthVersion,configurationId:run.configurationId,configurationVersionId:run.configurationVersionId,
  extensionTargetType:run.extensionTargetType,extensionDays:run.extensionDays,callbackUrl:run.callbackUrl,expiresAt:run.expiresAt.toISOString()};
 return Boolean(record&&typeof record==='object'&&Object.keys(record).length===Object.keys(exact).length&&Object.entries(exact).every(([key,value])=>record[key]===value));
}
export async function issuePrivateCommerceAdmission(tx:Prisma.TransactionClient,manifest:Manifest){
 const live=getLiveSecurityContext();
 if(!isPrivate()||!live||live.transaction!==tx||live.operation.privateCommerce!==true||live.operation.route!==issueRoute||live.operation.method!=='POST'||
   live.operation.path!=='/admin/isolated-commerce/'+manifest.pilotId+'/issuer-admission'||
   live.operation.policy.scope!=='ADMIN'||live.operation.policy.sensitivity!=='CRITICAL_CHANGE'||
   !live.operation.requiredRoles?.includes('SuperAdmin')||!live.operation.requiredAdminPermissions.includes(P.DISPUTES_REFUND)||
   live.operation.actor.id!==manifest.approverId)throw reject();
 await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${manifest.pilotId}::uuid FOR UPDATE`;
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId}});
 const now=await dbNow(tx);
 if(!run||run.stage!=='EMPTY'||!exactApprovalBody(run,live.operation.body))throw reject();
 assertManifest(run,manifest,now);
 for(const id of [run.approverId,run.claimantId].sort())await lockSecurityAccount(tx,id);
 const {user,session}=await lockCurrentSecurityActor(tx,live.operation.actor);
 if(user.id!==run.approverId||user.authVersion!==run.approverAuthVersion||session.parentSessionId||session.riskState!=='NORMAL')throw reject();
 const issuer=await readAdmin(tx,run.approverId,run.approverAuthVersion,'approver',now,run.expiresAt,session.id);
 const claimant=await readAdmin(tx,run.claimantId,run.claimantAuthVersion,'claimant',now,run.expiresAt);
 await verifyPrivateSessionBinding(tx,manifest,run.approverId,issuer.sessionId,run.approverAuthVersion);
 await verifyPrivateSessionBinding(tx,manifest,run.claimantId,claimant.sessionId,run.claimantAuthVersion);
 for(const [actorId,version] of [[run.buyerId,run.buyerAuthVersion],[run.sellerOwnerId,run.sellerOwnerAuthVersion]] as const){
   const bound=await tx.isolatedCommerceSessionBinding.findUnique({where:{pilotId_actorId:{pilotId:run.id,actorId}}});
   if(!bound)throw reject();
   await verifyPrivateSessionBinding(tx,manifest,actorId,bound.sessionId,version);
 }
 const [id]=(live.operation.proof??'').split('.');
 if(!/^[0-9a-f-]{36}$/i.test(id??''))throw reject();
 const proof=await tx.securityStepUpChallenge.findFirst({where:{id,userId:user.id,sessionId:issuer.sessionId,authVersion:user.authVersion,
   route:issueRoute,method:'POST',sensitivity:'CRITICAL_CHANGE',operationDigest:live.operation.operationDigest,
   usedByRequestId:live.operation.requestId,verifiedAt:{not:null},usedAt:{not:null}},
   select:{verifiedAt:true,usedAt:true,expiresAt:true}});
 if(!proof?.verifiedAt||!proof.usedAt||proof.verifiedAt>now||proof.usedAt>now||proof.expiresAt<=now||
   now.getTime()-proof.verifiedAt.getTime()>=300000)throw reject();
 const users=await tx.user.findMany({where:{id:{in:[run.buyerId,run.sellerOwnerId]}},select:{id:true,role:true,type:true,status:true,authVersion:true,isEmailVerified:true,mustResetPassword:true}});
 if(!users.some(a=>a.id===run.buyerId&&a.type==='REGULAR'&&a.role==='User'&&a.status==='ACTIVE'&&a.authVersion===run.buyerAuthVersion&&a.isEmailVerified&&!a.mustResetPassword)||
    !users.some(a=>a.id===run.sellerOwnerId&&a.type==='BRAND'&&a.role==='User'&&a.status==='ACTIVE'&&a.authVersion===run.sellerOwnerAuthVersion&&a.isEmailVerified&&!a.mustResetPassword))throw reject();
 const config=await tx.customOrderConfiguration.findUnique({where:{id:run.configurationId},include:{brand:{select:{ownerId:true}}}});
 const version=await tx.customOrderConfigurationVersion.findUnique({where:{id:run.configurationVersionId},select:{configurationId:true}});
 if(config?.brand.ownerId!==run.sellerOwnerId||version?.configurationId!==run.configurationId)throw reject();
 const admission=await tx.isolatedCommerceIssuerAdmission.create({data:{pilotId:run.id,
   issuerId:run.approverId,issuerAuthVersion:run.approverAuthVersion,issuerSessionId:issuer.sessionId,issuerFactorDigest:issuer.factorDigest,
   claimantId:run.claimantId,claimantAuthVersion:run.claimantAuthVersion,claimantSessionId:claimant.sessionId,claimantFactorDigest:claimant.factorDigest,
   challengeId:id,createdAt:now,expiresAt:run.expiresAt}});
 await tx.adminAuditLog.create({data:{id:randomUUID(),actorUserId:run.approverId,action:AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
   targetType:'IsolatedCommerceIssuerAdmission',targetId:run.id,newState:{pilotId:run.id,claimantId:run.claimantId,
     buyerId:run.buyerId,sellerOwnerId:run.sellerOwnerId,merchantId:run.merchantId,expiresAt:run.expiresAt.toISOString()}}});
 return {pilotId:admission.pilotId,expiresAt:admission.expiresAt};
}
export async function revalidatePrivateIssuerAdmission(tx:Prisma.TransactionClient,run:IsolatedCommercePilot,manifest:AuthorityScope,actorId:string,runtime:'api'|'worker'='api'){
 const now=await dbNow(tx);
 assertManifest(run,manifest,now,runtime);
 const admission=await tx.isolatedCommerceIssuerAdmission.findUnique({where:{pilotId:run.id}});
 if(!admission)throw reject();
 const a=admission;
 if(a.expiresAt.getTime()!==run.expiresAt.getTime()||a.createdAt>now||a.issuerId!==run.approverId||a.claimantId!==run.claimantId||
   a.issuerAuthVersion!==run.approverAuthVersion||a.claimantAuthVersion!==run.claimantAuthVersion)throw reject();
 for(const id of [run.approverId,run.claimantId,actorId].filter((id,i,ids)=>ids.indexOf(id)===i).sort())await lockSecurityAccount(tx,id);
 const issuer=await readAdmin(tx,a.issuerId,a.issuerAuthVersion,'approver',now,run.expiresAt,a.issuerSessionId);
 const claimant=await readAdmin(tx,a.claimantId,a.claimantAuthVersion,'claimant',now,run.expiresAt,a.claimantSessionId);
 if(issuer.factorDigest!==a.issuerFactorDigest||claimant.factorDigest!==a.claimantFactorDigest)throw reject();
 await verifyPrivateSessionBinding(tx,manifest,a.issuerId,a.issuerSessionId,a.issuerAuthVersion,runtime==='worker');
 await verifyPrivateSessionBinding(tx,manifest,a.claimantId,a.claimantSessionId,a.claimantAuthVersion,runtime==='worker');
 return {issuer,claimant};
}
export async function requireCurrentIssuedPilot(tx:Prisma.TransactionClient,manifest:Manifest,actorId:string,route:string){
 const live=getLiveSecurityContext();
 let expected=stageScope[route];
 if(route==='/admin/custom-order-queue/orders/:id/test-fee-refund-permit'&&live?.operation.method==='GET')expected={role:'approver',stage:'CLAIMED',method:'GET'};
 if(!isPrivate()||!live||live.transaction||live.operation.privateCommerce!==true||!expected||live.operation.actor.id!==actorId||live.operation.route!==route||live.operation.method!==expected.method)throw reject();
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId},include:{issuerAdmission:true}});
 const now=await dbNow(tx);
 if(!run||run.stage!==expected.stage||!run.issuerAdmission)throw reject();
 assertManifest(run,manifest,now);
 let exactPath=route.replace(':requestId',run.extensionRequestId??'unavailable');
 if(route.startsWith('/brands/')) {
  const order=run.orderId?await tx.customOrder.findUnique({where:{id:run.orderId},select:{brandId:true}}):null;
  if(!order)throw reject();
  exactPath=exactPath.replace(':brandId',order.brandId).replace(':id',run.orderId!);
 } else if(route.startsWith('/admin/dispute-queue/')) exactPath=exactPath.replace(':id',run.disputeId??'unavailable');
 else if(route.startsWith('/admin/isolated-commerce/')) exactPath=exactPath.replace(':id',run.id);
 else if(route.includes(':id')) exactPath=exactPath.replace(':id',run.orderId??'unavailable');
 const path=live.operation.method==='GET'?live.operation.path.split('?')[0]:live.operation.path;
 if(path!==exactPath)throw reject();
 const {issuer,claimant}=await revalidatePrivateIssuerAdmission(tx,run,manifest,actorId);
 const current=await lockCurrentSecurityActor(tx,live.operation.actor);
 await verifyPrivateSessionBinding(tx,manifest,actorId,live.operation.actor.sid,live.operation.actor.authVersion);
 if(current.session.parentSessionId||current.session.riskState!=='NORMAL'||current.user.authVersion!==run[`${expected.role}AuthVersion` as const]||
   actorId!==run[`${expected.role}Id` as const])throw reject();
 if(expected.role==='approver'&&(current.user.role!==issuer.role||current.session.id!==issuer.sessionId))throw reject();
 if(expected.role==='claimant'&&(current.user.role!==claimant.role||current.session.id!==claimant.sessionId))throw reject();
 if((expected.role==='buyer'||expected.role==='sellerOwner')&&current.user.role!=='User')throw reject();
 return run.id;
}
@Injectable()
export class ExistingIndependentPrivatePilotScope extends IndependentlyIssuedPilotScope {
 constructor(private readonly prisma:PrismaService){super();}
 requireCurrentPilot(actorId:string,route:string){
  const manifest=readPrivateApiScope();
  return this.prisma.$transaction(tx=>requireCurrentIssuedPilot(tx,manifest,actorId,route));
 }
}
@Module({providers:[{provide:PrismaService,useFactory:()=>{readPrivateApiScope();return new PrismaService();}},{provide:IndependentlyIssuedPilotScope,useClass:ExistingIndependentPrivatePilotScope}],exports:[PrismaService,IndependentlyIssuedPilotScope]})
export class PrivateIsolatedScopeModule {}
