import { Body, Controller, ForbiddenException, Get, Module, Param, ParseUUIDPipe, Post, Req, SetMetadata, UseGuards, UseInterceptors, ValidationPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Role } from '@prisma/client';
import { IsArray, IsBoolean, IsIn, IsInt, IsISO8601, Matches, IsObject, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { JwtModule } from '@nestjs/jwt';
import { TokenService } from 'src/auth/helper/general.helper';
import { LoginLockoutService } from 'src/auth/helper/login-lockout.service';
import { PrivatePasswordVerifier } from 'src/auth/access/private-commerce-password-proof';
import { PrivateCommerceLoginService,PrivateCommerceLoginRoutes } from './isolated-commerce-private-login';
import { PrivateCommerceJwtStrategy } from './isolated-commerce-private-jwt.strategy';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { AuthIntentGuard } from 'src/auth/guard/auth-intent.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { RequirePermissions } from 'src/admin/decorators/require-permissions.decorator';
import { ADMIN_PERMISSIONS as P } from 'src/admin/constants/permissions';
import { AdaptiveAccessService } from 'src/auth/access/adaptive-access.service';
import { AdaptiveAccessInterceptor } from 'src/auth/access/adaptive-access.interceptor';
import { PRIVATE_ISOLATED_COMMERCE_ROUTE } from 'src/auth/access/private-isolated-commerce-context';
import { SessionRiskService } from 'src/auth/access/session-risk.service';
import { StrongAuthenticationService } from 'src/auth/access/strong-authentication.service';
import { PasswordService } from 'src/auth/helper/password.service';
import type { SecurityActor } from 'src/auth/access/security-actor';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { EmailService } from 'src/email/email.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { approveRestrictedCredentialBinding, restrictedCredentialScopeDigest } from './isolated-restricted-credential-authority';
import { revalidatePrivateIssuerAdmission } from './isolated-commerce-private-scope';
import { issuePrivateCommerceAdmission, PrivateIsolatedScopeModule } from './isolated-commerce-private-scope';

const strict=new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true});
const unavailable=()=>new ForbiddenException('Independent private operator session required');
type Request={user:SecurityActor};
class AdmissionDto {
 @IsBoolean() approved!:boolean;
 @IsUUID() pilotId!:string;
 @IsString() @MaxLength(80) merchantId!:string;
 @IsUUID() buyerId!:string;
 @IsInt() @Min(0) buyerAuthVersion!:number;
 @IsUUID() sellerOwnerId!:string;
 @IsInt() @Min(0) sellerOwnerAuthVersion!:number;
 @IsUUID() claimantId!:string;
 @IsInt() @Min(0) claimantAuthVersion!:number;
 @IsUUID() approverId!:string;
 @IsInt() @Min(0) approverAuthVersion!:number;
 @IsUUID() configurationId!:string;
 @IsUUID() configurationVersionId!:string;
 @IsString() @MaxLength(20) extensionTargetType!:string;
 @IsInt() @Min(1) @Max(3) extensionDays!:number;
 @IsString() @MaxLength(500) callbackUrl!:string;
 @IsISO8601({strict:true}) expiresAt!:string;
}
class RestrictedApprovalDto {
 @IsBoolean() approved!:boolean;
 @IsUUID() pilotId!:string;
 @IsIn(['CHECKOUT','CHECKOUT_VERIFY','REFUND_SUBMIT','REFUND_POLL']) stage!:'CHECKOUT'|'CHECKOUT_VERIFY'|'REFUND_SUBMIT'|'REFUND_POLL';
 @IsString() @MaxLength(80) merchantId!:string;
 @IsString() @Matches(/^[1-9][0-9]{0,19}$/) integrationId!:string;
 @IsString() @Matches(/^[a-f0-9]{64}$/) credentialSha256!:string;
 @IsArray() scopes!:string[];
 @IsString() @Matches(/^[a-f0-9]{64}$/) scopeDigest!:string;
 @IsISO8601({strict:true}) expiresAt!:string;
 @IsISO8601({strict:true}) approvedUntil!:string;
}
class VerifyDto {
 @IsOptional() @IsString() @Length(6,6) code?:string;
 @IsOptional() @IsString() @MaxLength(64) recoveryCode?:string;
 @IsOptional() @IsObject() passkey?:AuthenticationResponseJSON;
}
@Controller('admin/isolated-commerce')
@UseGuards(JwtAuthGuard,AuthIntentGuard,RolesGuard,AdminPermissionGuard)
@Roles(Role.SuperAdmin)
@SetMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,true)
@UseInterceptors(AdaptiveAccessInterceptor)
export class PrivateIsolatedIssuerRoutes {
 constructor(private readonly prisma:PrismaService){}
 @Post(':id/issuer-admission')
 @Throttle({default:{limit:3,ttl:60000}})
 @RequirePermissions(P.DISPUTES_REFUND)
 async admit(@Req() req:Request,@Param('id',ParseUUIDPipe) id:string,@Body(strict) body:AdmissionDto){
  const manifest=readPrivateApiScope();
  if(manifest.providerStage!=='CONTROL'||req.user.id!==manifest.approverId||id!==manifest.pilotId||body.pilotId!==id||body.approved!==true)throw unavailable();
  return withSecurityTransaction(this.prisma,tx=>issuePrivateCommerceAdmission(tx,manifest));
 }
 @Get(':id/provider-credential-approval')
 @RequirePermissions(P.DISPUTES_REFUND)
 async credentialScope(@Req() req:Request,@Param('id',ParseUUIDPipe) id:string){
   const manifest=readPrivateApiScope();
   if(manifest.providerStage!=='CONTROL'||req.user.id!==manifest.approverId||id!==manifest.pilotId)throw unavailable();
   return this.prisma.$transaction(async tx=>{
    const run=await tx.isolatedCommercePilot.findUnique({where:{id}});
    if(!run)throw unavailable();
    const current=await revalidatePrivateIssuerAdmission(tx,run,manifest,req.user.id);
    if(current.issuer.sessionId!==req.user.sid)throw unavailable();
    const stages=run.stage==='QUOTED'?['CHECKOUT'] as const:run.stage==='INITIALIZED'?['CHECKOUT_VERIFY'] as const:run.stage==='HANDOFF'?['REFUND_SUBMIT','REFUND_POLL'] as const:[];
    return {pilotId:id,merchantId:run.merchantId,reference:run.reference,netMinor:run.netMinor?.toString()??null,grossMinor:run.grossMinor?.toString()??null,
      expiresAt:run.expiresAt.toISOString(),stages:stages.map(stage=>({stage,scopeDigest:restrictedCredentialScopeDigest(run,stage)}))};
   });
 }
 @Post(':id/provider-credential-approval')
 @Throttle({default:{limit:3,ttl:60000}})
 @RequirePermissions(P.DISPUTES_REFUND)
 async bindCredential(@Req() req:Request,@Param('id',ParseUUIDPipe) id:string,@Body(strict) body:RestrictedApprovalDto){
   const manifest=readPrivateApiScope();
   if(manifest.providerStage!=='CONTROL'||req.user.id!==manifest.approverId||id!==manifest.pilotId||body.pilotId!==id||body.approved!==true)throw unavailable();
   return withSecurityTransaction(this.prisma,tx=>approveRestrictedCredentialBinding(tx,manifest));
 }
}

@Controller('auth/security/mfa')
@UseGuards(JwtAuthGuard,AuthIntentGuard,RolesGuard)
@Roles(Role.Admin,Role.SuperAdmin)
export class PrivateIsolatedStepUpRoutes {
 constructor(private readonly prisma:PrismaService,private readonly strong:StrongAuthenticationService){}
 private async assertChallenge(actor:SecurityActor,id:string){
  const manifest=readPrivateApiScope();
  if(manifest.providerStage!=='CONTROL')throw unavailable();
  const run=await this.prisma.isolatedCommercePilot.findUnique({where:{id:manifest.pilotId},include:{issuerAdmission:true}});
  const now=new Date();
  if(!run||run.environment!=='sit'||run.merchantId!==manifest.merchantId||run.buyerId!==manifest.buyerId||
    run.approverId!==manifest.approverId||run.revokedAt||run.expiresAt<=now||run.approverId===run.claimantId)throw unavailable();
  const isOwner=actor.id===run.approverId, isClaimant=actor.id===run.claimantId;
  if(!isOwner&&!isClaimant)throw unavailable();
  const challenge=await this.prisma.securityStepUpChallenge.findFirst({where:{id,userId:actor.id,sessionId:actor.sid,authVersion:actor.authVersion,
    expiresAt:{gt:now},method:'POST',sensitivity:'CRITICAL_CHANGE',usedAt:null},select:{route:true}});
  if(!challenge)throw unavailable();
  const ownerStages:Record<string,string>={'/admin/isolated-commerce/:id/issuer-admission':'EMPTY',
   '/admin/isolated-commerce/:id/checkout-approval':'QUOTED','/admin/custom-order-queue/orders/:id/test-fee-refund-permit':'CLAIMED'};
  const claimantStages:Record<string,string>={'/admin/dispute-queue/:id/claim':'DISPUTE_OPEN',
   '/admin/dispute-queue/:id/test-fee-refund-resolution':'PERMIT_ISSUED'};
  if(isOwner){
   if(actor.role!=='SuperAdmin'||actor.authVersion!==run.approverAuthVersion||(challenge.route==='/admin/isolated-commerce/:id/provider-credential-approval'? !['QUOTED','INITIALIZED','HANDOFF'].includes(run.stage): ownerStages[challenge.route]!==run.stage)||
      (challenge.route==='/admin/isolated-commerce/:id/issuer-admission'?Boolean(run.issuerAdmission):run.issuerAdmission?.issuerSessionId!==actor.sid))throw unavailable();
  }else if(actor.authVersion!==run.claimantAuthVersion||claimantStages[challenge.route]!==run.stage||
    run.issuerAdmission?.claimantSessionId!==actor.sid)throw unavailable();
 }
 @Get('challenges/:id/passkey-options')
 @Throttle({default:{limit:30,ttl:60000}})
 async passkeyOptions(@Req() req:Request,@Param('id',ParseUUIDPipe) id:string){
  await this.assertChallenge(req.user,id);
  return this.strong.preparePasskey(req.user,id);
 }
 @Post('challenges/:id/verify')
 @Throttle({default:{limit:10,ttl:300000}})
 async verify(@Req() req:Request,@Param('id',ParseUUIDPipe) id:string,@Body(strict) body:VerifyDto){
  await this.assertChallenge(req.user,id);
  return this.strong.verify(req.user,id,body);
 }
}

@Module({
 imports:[PrivateIsolatedScopeModule,PassportModule.register({defaultStrategy:'jwt'}),JwtModule.register({})],
 controllers:[PrivateIsolatedIssuerRoutes,PrivateIsolatedStepUpRoutes,PrivateCommerceLoginRoutes],
 providers:[ConfigService,PrivateCommerceJwtStrategy,TokenService,LoginLockoutService,PrivatePasswordVerifier,PrivateCommerceLoginService,JwtAuthGuard,AuthIntentGuard,RolesGuard,AdminPermissionGuard,
  PasswordService,AdaptiveAccessService,AdaptiveAccessInterceptor,SessionRiskService,
  {provide:EmailService,inject:[ConfigService,PrismaService],useFactory:(config:ConfigService,prisma:PrismaService)=>{
    readPrivateApiScope();
    if(config.get<string>('EMAIL_MODE')!=='log_only'||config.get<string>('EMAIL_FORCE_LIVE')==='true')throw unavailable();
    return new EmailService(config,prisma);
  }},
  StrongAuthenticationService],
 exports:[PrivateIsolatedScopeModule,PassportModule,JwtAuthGuard,AuthIntentGuard,RolesGuard,AdminPermissionGuard,AdaptiveAccessInterceptor,SessionRiskService,AdaptiveAccessService],
})
export class PrivateIsolatedSecurityModule {}
