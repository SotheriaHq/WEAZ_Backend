import { PRIVATE_ISOLATED_COMMERCE_ROUTE } from 'src/auth/access/private-isolated-commerce-context';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
import { Body, Controller, Get, Module, Param, ParseUUIDPipe, Post, Query, Req, UseGuards, UseInterceptors, ValidationPipe, ForbiddenException, SetMetadata } from '@nestjs/common';
import { Role, UserType } from '@prisma/client';
import { IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { AuthIntentGuard } from 'src/auth/guard/auth-intent.guard';
import { UserTypeGuard } from 'src/auth/guard/user-type.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { RequirePermissions } from 'src/admin/decorators/require-permissions.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { ADMIN_PERMISSIONS as P } from 'src/admin/constants/permissions';
import { AdaptiveAccessInterceptor } from 'src/auth/access/adaptive-access.interceptor';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { PrismaService } from 'src/prisma/prisma.service';
import { CustomOrdersService } from 'src/custom-orders/custom-orders.service';
import { CustomOrderDisputeService } from 'src/custom-orders/custom-order-dispute.service';
import { PaymentService } from 'src/payment/payment.service';
import { InitializeUnifiedCheckoutDto, VerifyPaymentDto } from 'src/payment/payment.types';
import { AcceptCustomOrderDto, CreateCustomOrderDto, CustomOrderPricePreviewDto, CreateCustomOrderExtensionRequestDto, RespondToCustomOrderExtensionDto } from 'src/custom-orders/dto/custom-orders.dto';
import { QueueTestRefundPermitPreviewDto, QueueTestRefundPermitIssueDto } from 'src/custom-orders/queue/custom-order-queue.dto';
import { issueIsolatedCheckoutApproval, lockIsolatedCommerceStage } from './isolated-commerce-stage-authority';
import { issueIsolatedTestRefundPermit, previewTestRefundPermit } from './sit-test-fee-refund-permit';

const dtoPipe=new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true});
type ActorRequest=Request&{user:{id:string}};
import { IndependentlyIssuedPilotScope } from './isolated-commerce-private-scope-contract';
export { IndependentlyIssuedPilotScope } from './isolated-commerce-private-scope-contract';
import { PrivateIsolatedCommerceBusinessModule } from './isolated-commerce-private-business.module';
import { PrivateIsolatedSecurityModule } from './isolated-commerce-private-security-routes';
class CheckoutApprovalDto {
  @IsString() @Matches(/^[a-f0-9]{64}$/) quoteDigest!:string;
  @IsString() @MaxLength(160) idempotencyKey!:string;
  @IsString() @Matches(/^[1-9][0-9]{0,14}$/) netMinor!:string;
  @IsString() @MaxLength(500) callbackUrl!:string;
}
class ExactResolutionDto {
  @IsUUID() permitId!:string;
}

export async function requireDedicatedRoute(scope:IndependentlyIssuedPilotScope,actorId:string,route:string) {
  const live=getLiveSecurityContext();
  if(process.env.ARU_ISOLATED_COMMERCE_RUNTIME!=='exact-commerce-api-v1'||process.env.APP_ENV!=='sit'||
    !live||live.transaction||live.operation.privateCommerce!==true||live.operation.actor.id!==actorId||live.operation.route!==route)
    throw new ForbiddenException('Dedicated authenticated scoped route required');
  const manifest=readPrivateApiScope();
  const providerStage=route==='/payment/initialize-unified'?'CHECKOUT_WRITE':route==='/payment/verify'?'CHECKOUT_READ':'CONTROL';
  if(manifest.providerStage!==providerStage)throw new ForbiddenException('Private provider stage mismatch');
  const id=await scope.requireCurrentPilot(actorId,route);
  if(id!==manifest.pilotId||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))throw new ForbiddenException('Independently issued pilot required');
  return id;
}

@Controller('custom-orders')
@UseGuards(JwtAuthGuard,AuthIntentGuard,new UserTypeGuard(UserType.REGULAR))
@SetMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,true)
@UseInterceptors(AdaptiveAccessInterceptor)
export class PrivateIsolatedBuyerRoutes {
  constructor(private readonly scope:IndependentlyIssuedPilotScope,private readonly orders:CustomOrdersService){}
  @Post('price-preview')
  async price(@Req() req:ActorRequest,@Body(dtoPipe) body:CustomOrderPricePreviewDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/custom-orders/price-preview');
    return this.orders.createPricePreview(req.user.id,body,id);
  }
  @Post()
  async bag(@Req() req:ActorRequest,@Body(dtoPipe) body:CreateCustomOrderDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/custom-orders');
    return this.orders.createOrder(req.user.id,body,id);
  }
  @Post(':id/extension-requests/:requestId/respond')
  async reject(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) orderId:string,@Param('requestId',ParseUUIDPipe) requestId:string,@Body(dtoPipe) body:RespondToCustomOrderExtensionDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/custom-orders/:id/extension-requests/:requestId/respond');
    return this.orders.respondToExtension(req.user.id,orderId,requestId,body,id);
  }
}
@Controller('payment')
@UseGuards(JwtAuthGuard,AuthIntentGuard,new UserTypeGuard(UserType.REGULAR))
@SetMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,true)
@UseInterceptors(AdaptiveAccessInterceptor)
export class PrivateIsolatedPaymentRoutes {
  constructor(private readonly scope:IndependentlyIssuedPilotScope,private readonly payment:PaymentService){}
  @Post('quote-isolated-unified')
  async quote(@Req() req:ActorRequest,@Body(dtoPipe) body:InitializeUnifiedCheckoutDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/payment/quote-isolated-unified');
    return this.payment.quoteIsolatedUnifiedCheckout(id,body,req.user.id);
  }
  @Post('initialize-unified')
  async init(@Req() req:ActorRequest,@Body(dtoPipe) body:InitializeUnifiedCheckoutDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/payment/initialize-unified');
    const key=req.headers['idempotency-key'];
    if(typeof key!=='string'||!key.trim()||key.trim()!==String(body.idempotencyKey??'').trim())throw new ForbiddenException('Exact checkout idempotency header required');
    return this.payment.initializeIsolatedUnifiedCheckout(id,body,req.user.id,null,{ipAddress:req.ip??req.socket?.remoteAddress??null,userAgent:String(req.headers['user-agent']??''),locale:String(req.headers['accept-language']??''),appVersion:String(req.headers['x-client-version']??req.headers['x-app-version']??'')});
  }
  @Post('verify')
  async verify(@Req() req:ActorRequest,@Body(dtoPipe) body:VerifyPaymentDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/payment/verify');
    return this.payment.verifyPayment(body,req.user.id,id);
  }
}
@Controller('brands/:brandId/custom-orders')
@UseGuards(JwtAuthGuard,AuthIntentGuard,new UserTypeGuard(UserType.BRAND))
@SetMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,true)
@UseInterceptors(AdaptiveAccessInterceptor)
export class PrivateIsolatedSellerRoutes {
  constructor(private readonly scope:IndependentlyIssuedPilotScope,private readonly orders:CustomOrdersService){}
  @Post(':id/accept')
  async accept(@Req() req:ActorRequest,@Param('brandId',ParseUUIDPipe) brandId:string,@Param('id',ParseUUIDPipe) orderId:string,@Body(dtoPipe) body:AcceptCustomOrderDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/brands/:brandId/custom-orders/:id/accept');
    return this.orders.acceptBrandOrder(req.user.id,brandId,orderId,body,id);
  }
  @Post(':id/extension-requests')
  async extension(@Req() req:ActorRequest,@Param('brandId',ParseUUIDPipe) brandId:string,@Param('id',ParseUUIDPipe) orderId:string,@Body(dtoPipe) body:CreateCustomOrderExtensionRequestDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/brands/:brandId/custom-orders/:id/extension-requests');
    return this.orders.createExtensionRequest(req.user.id,brandId,orderId,body,id);
  }
}
@Controller('admin')
@UseGuards(JwtAuthGuard,AuthIntentGuard,RolesGuard,AdminPermissionGuard)
@Roles(Role.Admin,Role.SuperAdmin)
@SetMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,true)
@UseInterceptors(AdaptiveAccessInterceptor)
export class PrivateIsolatedAdminRoutes {
  constructor(private readonly scope:IndependentlyIssuedPilotScope,private readonly prisma:PrismaService,private readonly disputes:CustomOrderDisputeService){}
  @Post('isolated-commerce/:id/checkout-approval')
  @Roles(Role.SuperAdmin)
  async approve(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) pilotId:string,@Body(dtoPipe) body:CheckoutApprovalDto){
    void body;const id=await requireDedicatedRoute(this.scope,req.user.id,'/admin/isolated-commerce/:id/checkout-approval');
    if(id!==pilotId)throw new ForbiddenException('Pilot mismatch');
    const approved=await withSecurityTransaction(this.prisma,tx=>issueIsolatedCheckoutApproval(tx,id));
    return {pilotId:approved.pilotId,expiresAt:approved.expiresAt,approved:true};
  }
  @Post('dispute-queue/:id/claim')
  @RequirePermissions(P.DISPUTES_CLAIM)
  async claim(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) disputeId:string){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/admin/dispute-queue/:id/claim');
    return this.disputes.claim(disputeId,req.user.id,id);
  }
  @Get('custom-order-queue/orders/:id/test-fee-refund-permit')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(P.DISPUTES_REFUND)
  async preview(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) orderId:string,@Query(dtoPipe) query:QueueTestRefundPermitPreviewDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/admin/custom-order-queue/orders/:id/test-fee-refund-permit');
    return this.prisma.$transaction(async tx=>{
      const {run}=await lockIsolatedCommerceStage(tx,id,'CLAIMED');
      if(run.orderId!==orderId||run.disputeId!==query.disputeId||run.reference!==query.reference||run.approverId!==req.user.id)throw new ForbiddenException('Permit scope mismatch');
      return previewTestRefundPermit(tx,orderId,query.disputeId,req.user.id,query.reference);
    });
  }
  @Post('custom-order-queue/orders/:id/test-fee-refund-permit')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(P.DISPUTES_REFUND)
  async issue(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) orderId:string,@Body(dtoPipe) body:QueueTestRefundPermitIssueDto){
    if(body.approved!==true)throw new ForbiddenException('Explicit owner approval required');
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/admin/custom-order-queue/orders/:id/test-fee-refund-permit');
    return issueIsolatedTestRefundPermit(this.prisma,id,orderId,req.user.id,body);
  }
  @Post('dispute-queue/:id/test-fee-refund-resolution')
  @RequirePermissions(P.DISPUTES_RESOLVE,P.DISPUTES_REFUND)
  async resolve(@Req() req:ActorRequest,@Param('id',ParseUUIDPipe) disputeId:string,@Body(dtoPipe) body:ExactResolutionDto){
    const id=await requireDedicatedRoute(this.scope,req.user.id,'/admin/dispute-queue/:id/test-fee-refund-resolution');
    return this.disputes.resolveExactTestRefund(disputeId,req.user.id,body.permitId,id);
  }
}

@Module({imports:[PrivateIsolatedSecurityModule,PrivateIsolatedCommerceBusinessModule],controllers:[PrivateIsolatedBuyerRoutes,PrivateIsolatedPaymentRoutes,PrivateIsolatedSellerRoutes,PrivateIsolatedAdminRoutes]})
export class PrivateIsolatedCommerceRoutesModule {}
