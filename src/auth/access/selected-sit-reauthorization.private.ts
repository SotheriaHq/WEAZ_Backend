import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { ConfigService } from '@nestjs/config';
import type { PasswordService } from 'src/auth/helper/password.service';
import { Secret, TOTP } from 'otpauth';
import { decryptFactor } from './security-factor-crypto';
import { lockSecurityAccount } from './lock-security-account';

const denied = (): never => { throw Error('Selected SIT reauthorization denied'); };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const enabled = () => process.env.APP_ENV==='sit' &&
  process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED==='true' &&
  process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED==='true' &&
  process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED==='true' &&
  process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED==='true' &&
  process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED==='true';
type Tx = Prisma.TransactionClient;
type Intent = Readonly<{ leaseId:string; bindingId:string; originalActivationId:string; expectedAuthVersion:number;
  expiresAt:string; actionExpiresAt:string; nonceDigest:string; ownerAuthorityDigest:string; deploymentActorDigest:string }>;
type Authority = Readonly<{ trustedDeploymentVerified:true; ownerAuthorizationVerified:true; ownerAuthorizedRequestDigest:string }>;
const exactDate = (value:string) => {
  const d=new Date(value); if (!Number.isFinite(d.getTime())||d.toISOString()!==value) return denied();return d;
};
export const selectedReauthorizationIntentDigest=(i:Intent)=>sha(JSON.stringify(['selected-sit-reauth-intent-v1',i.leaseId,i.bindingId,i.originalActivationId,i.expectedAuthVersion,i.expiresAt,i.actionExpiresAt,i.nonceDigest,i.ownerAuthorityDigest,i.deploymentActorDigest]));
async function dbNow(tx:Tx) {
  const [row]=await tx.$queryRaw<{now:Date}[]>`SELECT clock_timestamp() AS now`;
  if(!row||!(row.now instanceof Date)||!Number.isFinite(row.now.getTime()))return denied();return row.now;
}
// Lock the immutable selected identity with the same account lock used by existing
// normal session/security operations. Never create, promote or convert a User.
async function lockIdentity(tx:Tx,bindingId:string) {
  if(!enabled()||!uuid.test(bindingId))return denied();
  const before=await tx.selectedSitSuperAdminBinding.findUnique({where:{id:bindingId},select:{userId:true}});
  if(!before)return denied();await lockSecurityAccount(tx,before.userId);
  const binding=await tx.selectedSitSuperAdminBinding.findUnique({where:{id:bindingId},select:{
    id:true,userId:true,boundAt:true,expiresAt:true,activation:true,revocation:true,
    reservation:{select:{configuredCap:true,normalizedEmail:true,expiresAt:true}},
    user:{select:{id:true,email:true,status:true,role:true,isEmailVerified:true,mustResetPassword:true,passwordCredentialStatus:true,authVersion:true}},
  }});
  const now=await dbNow(tx);
  if(!binding||binding.userId!==before.userId||!binding.activation||binding.revocation||
      binding.expiresAt>now||binding.activation.activatedAt>now||binding.activation.activatedAt<binding.boundAt||binding.activation.activatedAt>=binding.expiresAt||
      binding.reservation.expiresAt.getTime()!==binding.expiresAt.getTime()||binding.reservation.configuredCap!==2||
      binding.user.role!=='SuperAdmin'||binding.user.status!=='ACTIVE'||!binding.user.isEmailVerified||
      binding.user.mustResetPassword||binding.user.passwordCredentialStatus!=='ENABLED'||
      binding.user.email!==binding.reservation.normalizedEmail)return denied();
  const factors=await tx.securityFactor.findMany({where:{userId:binding.userId,verifiedAt:{not:null},revokedAt:null},select:{id:true,kind:true,expiresAt:true},take:2});
  if(factors.length!==1||factors[0].id!==binding.activation.factorId||factors[0].kind!=='TOTP'||
    (factors[0].expiresAt&&factors[0].expiresAt<=now))return denied();
  if(await tx.user.count({where:{role:'SuperAdmin'}})>2)return denied();
  return {binding,now,factorId:factors[0].id};
}

// Only the separately verified fixed broker can call this private stage.
// A pending record and bounded challenge do NOT confer normal session authority.
export async function prepareSelectedSitReauthorization(prisma:PrismaService, i:Intent, a:Authority) {
  if(!enabled()||a.trustedDeploymentVerified!==true||a.ownerAuthorizationVerified!==true||
      a.ownerAuthorizedRequestDigest!==selectedReauthorizationIntentDigest(i)||!uuid.test(i.leaseId)||!uuid.test(i.bindingId)||!uuid.test(i.originalActivationId)||
      !Number.isSafeInteger(i.expectedAuthVersion)||i.expectedAuthVersion<0||
      ![i.nonceDigest,i.ownerAuthorityDigest,i.deploymentActorDigest].every(x=>digest.test(x)))return denied();
  const end=exactDate(i.expiresAt),actionEnd=exactDate(i.actionExpiresAt);
  return prisma.$transaction(async tx=>{
    const {binding,now}=await lockIdentity(tx,i.bindingId);
    if(binding.activation!.id!==i.originalActivationId||binding.user.authVersion!==i.expectedAuthVersion||
       actionEnd<=now||actionEnd.getTime()-now.getTime()>900000||end<=now||end.getTime()-now.getTime()>7200000)return denied();
    // Reject any overlapping pending/activated unrevoked lease, including failed
    // or abandoned pending attempts until their immutable lease expiry.
    if(await tx.selectedSitSuperAdminReauthorizationLease.findFirst({where:{bindingId:binding.id,expiresAt:{gt:now},revocation:{is:null}},select:{id:true}}))return denied();
    if(await tx.selectedSitSuperAdminReauthorizationLease.findFirst({where:{OR:[{id:i.leaseId},{nonceDigest:i.nonceDigest},{ownerAuthorityDigest:i.ownerAuthorityDigest},{requestDigest:a.ownerAuthorizedRequestDigest}]},select:{id:true}}))return denied();
    if(await tx.selectedSitSuperAdminReauthorizationRevocation.findFirst({where:{OR:[{nonceDigest:i.nonceDigest},{ownerAuthorityDigest:i.ownerAuthorityDigest}]},select:{leaseId:true}}))return denied();
    const fresh=await dbNow(tx);if(fresh>=actionEnd||fresh>=end)return denied();
    const lease=await tx.selectedSitSuperAdminReauthorizationLease.create({data:{
      id:i.leaseId,bindingId:binding.id,originalActivationId:i.originalActivationId,baseAuthVersion:i.expectedAuthVersion,
      requestDigest:a.ownerAuthorizedRequestDigest,nonceDigest:i.nonceDigest,ownerAuthorityDigest:i.ownerAuthorityDigest,
      deploymentActorDigest:i.deploymentActorDigest,issuedAt:fresh,expiresAt:end,actionExpiresAt:actionEnd,
      activationDeadline:new Date(Math.min(fresh.getTime()+900000,end.getTime(),actionEnd.getTime())),
      challenge:{create:{}},
    },select:{id:true,expiresAt:true,activationDeadline:true}});
    if(await dbNow(tx)>=actionEnd)return denied();
    return {leaseId:lease.id,bindingId:binding.id,state:'PENDING_REAUTHORIZATION' as const,expiresAt:lease.expiresAt.toISOString()};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}

async function retireSelectedEpoch(tx:Tx,userId:string,now:Date) {
  await tx.refreshToken.deleteMany({where:{userId}});
  await tx.securitySessionHistory.updateMany({where:{userId,endedAt:null},data:{endedAt:now,endedReason:'SELECTED_SIT_REAUTHORIZATION'}});
  await tx.standardDeliveryPilotPermit.updateMany({where:{issuedById:userId,revokedAt:null,quoteId:null,checkoutSessionId:null,reference:null},data:{revokedAt:now}});
  await tx.paystackTestRefundPermit.updateMany({where:{OR:[{claimedAdminId:userId},{approvedById:userId}],revokedAt:null,consumedAt:null,consumedRefundId:null,consumedLeaseToken:null},data:{revokedAt:now}});
}

type PasswordPort=Pick<PasswordService,'verifyPassword'>;
export class SelectedSitReauthorizationActivationService {
  constructor(private readonly prisma:PrismaService,private readonly config:ConfigService,private readonly passwords:PasswordPort) {}
  async confirm(email:string,password:string,code:string) {
    if(!enabled()||typeof email!=='string'||email!==email.trim().toLowerCase()||email.length>254||
      typeof password!=='string'||password.length<12||password.length>128||!/^\d{6}$/.test(code))return denied();
    const result=await this.prisma.$transaction(async tx=>{
      const before=await tx.user.findUnique({where:{email},select:{selectedSitSuperAdminBinding:{select:{id:true}}}});
      if(!before?.selectedSitSuperAdminBinding)return denied();
      const {binding,now,factorId}=await lockIdentity(tx,before.selectedSitSuperAdminBinding.id);
      const candidates=await tx.selectedSitSuperAdminReauthorizationLease.findMany({where:{
        bindingId:binding.id,originalActivationId:binding.activation!.id,baseAuthVersion:binding.user.authVersion,
        expiresAt:{gt:now},activationDeadline:{gt:now},activation:{is:null},revocation:{is:null},
      },include:{challenge:true},take:2});
      if(candidates.length!==1||!candidates[0].challenge||candidates[0].challenge.attempts>=5)return denied();
      const lease=candidates[0];
      const attempt=await tx.selectedSitSuperAdminReauthorizationChallenge.updateMany({where:{leaseId:lease.id,attempts:lease.challenge!.attempts},data:{attempts:{increment:1}}});
      if(attempt.count!==1)return denied();
      const user=await tx.user.findUnique({where:{id:binding.userId},select:{password:true,authVersion:true}});
      const factor=await tx.securityFactor.findFirst({where:{id:factorId,userId:binding.userId,kind:'TOTP',verifiedAt:{not:null},revokedAt:null}});
      if(!user?.password||user.authVersion!==lease.baseAuthVersion||!factor?.secretCiphertext)return denied();
      // Failed personal password/TOTP attempts retain their counter increment,
      // but confer no authority; the actual secret never reaches a log/result.
      if(!await this.passwords.verifyPassword(user.password,password))return null;
      const checked=await dbNow(tx);
      if(checked>=lease.expiresAt||checked>=lease.activationDeadline||(factor.expiresAt&&factor.expiresAt<=checked))return null;
      const verifier=new TOTP({issuer:'ARU',label:'ARU',algorithm:'SHA1',digits:6,period:30,
        secret:Secret.fromBase32(decryptFactor(this.config,binding.userId,factor.id,factor.secretCiphertext))});
      const delta=verifier.validate({token:code,timestamp:checked.getTime(),window:1});
      const step=delta===null?null:BigInt(verifier.counter({timestamp:checked.getTime()})+delta);
      if(step===null||step<=factor.lastUsedStep)return null;
      const verified=await tx.securityFactor.updateMany({where:{id:factor.id,userId:binding.userId,verifiedAt:{not:null},revokedAt:null,lastUsedStep:factor.lastUsedStep},data:{lastUsedStep:step}});
      if(verified.count!==1)return denied();
      const nextVersion=lease.baseAuthVersion+1;
      const changed=await tx.user.updateMany({where:{id:binding.userId,authVersion:lease.baseAuthVersion,role:'SuperAdmin',status:'ACTIVE',isEmailVerified:true,mustResetPassword:false,passwordCredentialStatus:'ENABLED'},data:{authVersion:nextVersion}});
      if(changed.count!==1)return denied();
      // Old epochs cannot acquire new authorization. Do not touch existing
      // captured/consumed provider liabilities or incumbent accounts.
      await retireSelectedEpoch(tx,binding.userId,checked);
      const fresh=await dbNow(tx);if(fresh>=lease.expiresAt||fresh>=lease.activationDeadline)return denied();
      await tx.selectedSitSuperAdminReauthorizationActivation.create({data:{leaseId:lease.id,authVersion:nextVersion,activatedAt:fresh}});
      return {next:'SIGN_IN_AGAIN' as const,expiresAt:lease.expiresAt.toISOString()};
    },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
    if(!result)return denied();return result;
  }
}

// A separately owner-authorized lease revocation never removes identity, original
// audit rows, or captured liabilities. No automatic extension and no new lease.
type RevokeIntent=Readonly<{bindingId:string;leaseId:string;nonceDigest:string;ownerAuthorityDigest:string;actionExpiresAt:string}>;
export const selectedReauthorizationRevokeDigest=(i:RevokeIntent)=>sha(JSON.stringify(['selected-sit-reauth-revoke-v1',i.bindingId,i.leaseId,i.nonceDigest,i.ownerAuthorityDigest,i.actionExpiresAt]));
export async function revokeSelectedSitReauthorization(prisma:PrismaService,i:RevokeIntent,a:Authority) {
  if(!enabled()||a.trustedDeploymentVerified!==true||a.ownerAuthorizationVerified!==true||
     a.ownerAuthorizedRequestDigest!==selectedReauthorizationRevokeDigest(i)||!uuid.test(i.bindingId)||!uuid.test(i.leaseId)||!digest.test(i.ownerAuthorityDigest)||!digest.test(i.nonceDigest))return denied();
  const end=exactDate(i.actionExpiresAt);
  return prisma.$transaction(async tx=>{
    const target=await tx.selectedSitSuperAdminBinding.findUnique({where:{id:i.bindingId},select:{userId:true}});
    if(!target)return denied();await lockSecurityAccount(tx,target.userId);
    const binding=await tx.selectedSitSuperAdminBinding.findUnique({where:{id:i.bindingId},select:{id:true,userId:true,user:{select:{authVersion:true,role:true}}}});
    const now=await dbNow(tx);
    if(!binding||binding.userId!==target.userId||binding.user.role!=='SuperAdmin'||end<=now||end.getTime()-now.getTime()>900000)return denied();
    const lease=await tx.selectedSitSuperAdminReauthorizationLease.findUnique({where:{id:i.leaseId},include:{activation:true,revocation:true}});
    if(!lease||lease.bindingId!==binding.id||lease.revocation)return denied();
    if(await tx.selectedSitSuperAdminReauthorizationLease.findFirst({where:{OR:[{nonceDigest:i.nonceDigest},{ownerAuthorityDigest:i.ownerAuthorityDigest}]},select:{id:true}})||await tx.selectedSitSuperAdminReauthorizationRevocation.findFirst({where:{OR:[{nonceDigest:i.nonceDigest},{ownerAuthorityDigest:i.ownerAuthorityDigest}]},select:{leaseId:true}}))return denied();
    const fresh=await dbNow(tx);if(fresh>=end)return denied();
    await tx.selectedSitSuperAdminReauthorizationRevocation.create({data:{leaseId:lease.id,revokedAt:fresh,ownerAuthorityDigest:i.ownerAuthorityDigest,nonceDigest:i.nonceDigest}});
    if(lease.activation?.authVersion===binding.user.authVersion){
      const changed=await tx.user.updateMany({where:{id:binding.userId,authVersion:binding.user.authVersion},data:{authVersion:{increment:1}}});
      if(changed.count!==1)return denied();await retireSelectedEpoch(tx,binding.userId,fresh);
    }
    // No revocation of other selected leases or existing unmarked accounts.
    if(await dbNow(tx)>=end)return denied();
    return {leaseId:lease.id,revokedAt:fresh.toISOString()};
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable});
}
