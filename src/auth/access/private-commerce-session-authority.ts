import { UnauthorizedException } from '@nestjs/common';
import type { Prisma, IsolatedCommercePilot } from '@prisma/client';
import type { readPrivateApiScope } from '../../finance/isolated-commerce-api-readiness';
import { ADMIN_PERMISSIONS as P } from 'src/admin/constants/permissions';
type Manifest=ReturnType<typeof readPrivateApiScope>;
export type PrivateSessionScope=Pick<Manifest,'pilotId'|'buyerId'|'merchantId'|'approverId'>;
type DB=Pick<Prisma.TransactionClient,'isolatedCommercePilot'|'isolatedCommerceSessionBinding'|'isolatedCommerceIssuerAdmission'|'user'|'refreshToken'|'securityFactor'>;
const deny=()=>new UnauthorizedException('Private pilot actor session unavailable');
const privateRuntime=()=>process.env.APP_ENV==='sit'&&process.env.ARU_ISOLATED_COMMERCE_RUNTIME==='exact-commerce-api-v1'&&!process.env.ARU_ISOLATED_REFUND_RUNTIME;
const workerRuntime=()=>process.env.APP_ENV==='sit'&&process.env.ARU_ISOLATED_REFUND_RUNTIME==='exact-refund-worker-v1'&&!process.env.ARU_ISOLATED_COMMERCE_RUNTIME;
function actorKind(run:IsolatedCommercePilot,id:string){
 if(id===run.buyerId)return 'buyer';
 if(id===run.sellerOwnerId)return 'sellerOwner';
 if(id===run.approverId)return 'approver';
 if(id===run.claimantId)return 'claimant';
 throw deny();
}
function exactScope(run:IsolatedCommercePilot,scope:PrivateSessionScope,now:Date,worker=false){
 if(!(worker?workerRuntime():privateRuntime())||run.id!==scope.pilotId||run.environment!=='sit'||run.merchantId!==scope.merchantId||
   run.buyerId!==scope.buyerId||run.approverId!==scope.approverId||run.revokedAt||run.expiresAt<=now||
   new Set([run.buyerId,run.sellerOwnerId,run.approverId,run.claimantId]).size!==4)throw deny();
}
async function currentActor(db:DB,run:IsolatedCommercePilot,id:string,version:number,now:Date){
 const kind=actorKind(run,id);
 const actor=await db.user.findUnique({where:{id},select:{id:true,status:true,type:true,role:true,authVersion:true,isEmailVerified:true,mustResetPassword:true,
   passwordCredentialStatus:true,adminPermissionGrants:{select:{permissionCode:true}}}});
 if(!actor||actor.authVersion!==version||version!==run[`${kind}AuthVersion` as const]||actor.status!=='ACTIVE'||!actor.isEmailVerified||
   actor.mustResetPassword||actor.passwordCredentialStatus!=='ENABLED')throw deny();
 if(kind==='buyer'&&(actor.role!=='User'||actor.type!=='REGULAR'))throw deny();
 if(kind==='sellerOwner'&&(actor.role!=='User'||actor.type!=='BRAND'))throw deny();
 if(kind==='approver'&&actor.role!=='SuperAdmin')throw deny();
 if(kind==='claimant'&&(!['Admin','SuperAdmin'].includes(actor.role)||
   (actor.role!=='SuperAdmin'&&![P.DISPUTES_CLAIM,P.DISPUTES_REFUND,P.DISPUTES_RESOLVE].every(p=>actor.adminPermissionGrants.some(g=>g.permissionCode===p)))))throw deny();
 if(kind==='approver'||kind==='claimant'){
   const factor=await db.securityFactor.findFirst({where:{userId:id,verifiedAt:{not:null},revokedAt:null,OR:[{expiresAt:null},{expiresAt:{gt:now}}]},select:{id:true}});
   if(!factor)throw deny();
 }
 return actor;
}
export async function readPrivateLoginActorIds(db:DB,scope:Manifest){
 const run=await db.isolatedCommercePilot.findUnique({where:{id:scope.pilotId}});
 if(!run||scope.providerStage!=='CONTROL'||run.stage!=='EMPTY')throw deny();
 exactScope(run,scope,new Date());
 if(await db.isolatedCommerceIssuerAdmission.findUnique({where:{pilotId:run.id}}))throw deny();
 return [run.buyerId,run.sellerOwnerId,run.approverId,run.claimantId];
}
export async function authorizePrivateSessionMint(tx:Prisma.TransactionClient,scope:Manifest,id:string,version:number){
 await tx.$queryRaw`SELECT id FROM "IsolatedCommercePilot" WHERE id=${scope.pilotId}::uuid FOR UPDATE`;
 const run=await tx.isolatedCommercePilot.findUnique({where:{id:scope.pilotId}});
 const now=new Date();
 if(!run||scope.providerStage!=='CONTROL'||run.stage!=='EMPTY')throw deny();
 exactScope(run,scope,now);
 if(await tx.isolatedCommerceIssuerAdmission.findUnique({where:{pilotId:run.id}})||
    await tx.isolatedCommerceSessionBinding.findUnique({where:{pilotId_actorId:{pilotId:run.id,actorId:id}}}))throw deny();
 await currentActor(tx,run,id,version,now);
 if(await tx.refreshToken.count({where:{userId:id,sessionVersion:1,riskState:{not:'REVOKED'},expiresAt:{gt:now}}}))throw deny();
 return {pilotId:run.id,actorId:id,actorAuthVersion:version,issuedAt:now,expiresAt:run.expiresAt};
}
export async function verifyPrivateSessionBinding(db:DB,scope:PrivateSessionScope,id:string,sid:string,version:number,worker=false){
 const now=new Date();
 const run=await db.isolatedCommercePilot.findUnique({where:{id:scope.pilotId}});
 if(!run)throw deny();
 exactScope(run,scope,now,worker);
 await currentActor(db,run,id,version,now);
 const binding=await db.isolatedCommerceSessionBinding.findUnique({where:{pilotId_actorId:{pilotId:run.id,actorId:id}}});
 if(!binding||binding.sessionId!==sid||binding.actorAuthVersion!==version||
    binding.expiresAt.getTime()!==run.expiresAt.getTime()||binding.issuedAt>now)throw deny();
 const refresh=await db.refreshToken.findFirst({where:{id:sid,userId:id,issuedAuthVersion:version,sessionVersion:1,parentSessionId:null,
    riskState:{not:'REVOKED'},expiresAt:{gt:now}}});
 if(!refresh||refresh.expiresAt<binding.expiresAt)throw deny();
 return binding;
}
