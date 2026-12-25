import { Test, TestingModule } from '@nestjs/testing';
import { Socket, Server } from 'node:net';
import { PrivateIsolatedCommerceRoutesModule } from './isolated-commerce-api-routes';
import { PrivateCommerceLoginService } from './isolated-commerce-private-login';
import { PrivateCommerceJwtStrategy } from './isolated-commerce-private-jwt.strategy';
import { PrivateCheckoutLease } from './private-checkout-lease';
import { PaymentService } from 'src/payment/payment.service';
import { CustomOrdersService } from 'src/custom-orders/custom-orders.service';
import { CustomOrderDisputeService } from 'src/custom-orders/custom-order-dispute.service';
import { AdaptiveAccessService } from 'src/auth/access/adaptive-access.service';
import { SessionRiskService } from 'src/auth/access/session-risk.service';
import { StrongAuthenticationService } from 'src/auth/access/strong-authentication.service';
import { TokenService } from 'src/auth/helper/general.helper';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { WebhookEventsQueueService } from 'src/queue/webhook-events.queue.service';
import { readPrivateApiScope } from './isolated-commerce-api-readiness';
const id='11111111-1111-4111-8111-111111111111', buyer='22222222-2222-4222-8222-222222222222', approver='33333333-3333-4333-8333-333333333333',run='a'.repeat(24),merchant='fixture-private-api';
const env=():NodeJS.ProcessEnv=>({
 ARU_ISOLATED_COMMERCE_RUNTIME:'exact-commerce-api-v1',ARU_ISOLATED_COMMERCE_PILOT_ID:id,ARU_ISOLATED_COMMERCE_RUN_ID:run,
 ARU_ISOLATED_COMMERCE_DB_PORT:'35432',ARU_ISOLATED_COMMERCE_REDIS_PORT:'36379',ARU_ISOLATED_COMMERCE_BUYER_ID:buyer,ARU_ISOLATED_COMMERCE_MERCHANT_ID:merchant,ARU_ISOLATED_COMMERCE_APPROVER_ID:approver,ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CONTROL',
 APP_ENV:'sit',PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_EXECUTION_SUSPENDED:'false',PAYSTACK_INITIALIZE_ENABLED:'true',PAYSTACK_REFUND_ENABLED:'true',
 PAYSTACK_SAVED_CHARGE_ENABLED:'false',PAYSTACK_RENEWAL_ENABLED:'false',PAYSTACK_DESTINATION_ENABLED:'false',PAYSTACK_PAYOUT_TRANSFERS_ENABLED:'false',PAYSTACK_PAYOUT_FINALIZE_ENABLED:'false',
 PAYSTACK_SANDBOX_ACTOR_IDS:buyer,PAYSTACK_CUSTOMER_FEE_POLICY:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1',PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:merchant,CUSTOM_ORDER_QUEUE_REFUND_SIMULATION_ENABLED:'false',
 PAYSTACK_MERCHANT_ID:merchant,
 DATABASE_URL:'postgresql://fixture:fixture-only@127.0.0.1:35432/aru_isolated_refund_'+run,REDIS_URL:'redis://:fixture-only@127.0.0.1:36379/0'
});
describe('private API environment fence (not identity or isolation proof)',()=>{
 it('returns only nonsecret immutable identifiers',()=>{const result=readPrivateApiScope(env(),false);expect(result).toEqual({pilotId:id,buyerId:buyer,merchantId:merchant,approverId:approver,run,providerStage:'CONTROL'});expect(Object.isFrozen(result)).toBe(true);});
 it.each([{ARU_ISOLATED_COMMERCE_APPROVER_ID:buyer},{ARU_ISOLATED_COMMERCE_APPROVER_ID:undefined},{APP_ENV:'production'},{DATABASE_URL:'postgresql://fixture:fixture-only@shared:35432/postgres'},{PAYSTACK_SANDBOX_ACTOR_IDS:buyer+','+id},{PAYSTACK_SAVED_CHARGE_ENABLED:'true'},{PAYSTACK_PAYOUT_TRANSFERS_ENABLED:'true'},{PAYSTACK_TEST_SECRET_API:'unexpected'},{PAYSTACK_SECRET_KEY:'unexpected'},{ARU_RESTRICTED_TEST_REFUND_KEY:'unexpected'},{ARU_ISOLATED_REFUND_RUNTIME:'exact-refund-worker-v1'},{ARU_ISOLATED_COMMERCE_BYPASS:'1'},{RESEND_API_KEY:'unexpected'},{PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:'wrong'}])('rejects mismatched environment',patch=>expect(()=>readPrivateApiScope({...env(),...patch},false)).toThrow('ISOLATED_COMMERCE_API_RUNTIME_DENIED'));
 it('strictly separates control, checkout write and checkout read credentials',()=>{
  const key=['rk','test','x'.repeat(40)].join('_');
  expect(()=>readPrivateApiScope({...env(),ARU_RESTRICTED_TEST_CHECKOUT_KEY:key},false)).toThrow();
  expect(readPrivateApiScope({...env(),ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_WRITE',ARU_RESTRICTED_TEST_CHECKOUT_KEY:key},false).providerStage).toBe('CHECKOUT_WRITE');
  expect(readPrivateApiScope({...env(),ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_READ',ARU_RESTRICTED_TEST_VERIFY_KEY:key},false).providerStage).toBe('CHECKOUT_READ');
  expect(()=>readPrivateApiScope({...env(),ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_READ',ARU_RESTRICTED_TEST_CHECKOUT_KEY:key},false)).toThrow();
  expect(()=>readPrivateApiScope({...env(),ARU_ISOLATED_COMMERCE_PROVIDER_STAGE:'CHECKOUT_WRITE',ARU_RESTRICTED_TEST_CHECKOUT_KEY:key,ARU_RESTRICTED_TEST_VERIFY_KEY:key},false)).toThrow();
 });
 it('rejects dotenv and absence of marker',()=>{expect(()=>readPrivateApiScope(env(),true)).toThrow();expect(()=>readPrivateApiScope({},false)).toThrow();});
});

describe('non-listening private CONTROL bootstrap dry run',()=>{
 it('compiles the complete real private route and security graph without database, Redis, provider or listener connections',async()=>{
  const previous=process.env;
  let module:TestingModule|undefined;
  const connect=jest.spyOn(Socket.prototype,'connect').mockImplementation(()=>{throw new Error('Dry run network connection forbidden');});
  const listen=jest.spyOn(Server.prototype,'listen').mockImplementation(()=>{throw new Error('Dry run listening forbidden');});
  const outbound=jest.spyOn(globalThis,'fetch').mockImplementation(async()=>{throw new Error('Dry run external transport forbidden');});
  try {
   process.env={...env(),NODE_ENV:'test',EMAIL_MODE:'log_only',SECURITY_RISK_MODE:'enforce',LOGIN_LOCKOUT_ENABLED:'true',
    JWT_ACCESS_SECRET:'fixture-only-non-credential-signing-placeholder'};
   expect(readPrivateApiScope().providerStage).toBe('CONTROL');
   module=await Test.createTestingModule({imports:[PrivateIsolatedCommerceRoutesModule]}).compile();
   for(const provider of [PrivateCommerceLoginService,PrivateCommerceJwtStrategy,PrivateCheckoutLease,PaymentService,CustomOrdersService,
     CustomOrderDisputeService,AdaptiveAccessService,SessionRiskService,StrongAuthenticationService,TokenService]){
     expect(module.get(provider)).toBeInstanceOf(provider);
   }
   const prisma=module.get(PrismaService);
   expect(prisma.constructor.name).toBe(PrismaService.name);
   expect(typeof prisma.$transaction).toBe('function');
   expect(typeof prisma.onModuleInit).toBe('function');
   expect(typeof prisma.user.findUnique).toBe('function');
   expect(()=>module!.get(NotificationsService)).toThrow();
   expect(()=>module!.get(WebhookEventsQueueService)).toThrow();
   expect(connect).not.toHaveBeenCalled();
   expect(listen).not.toHaveBeenCalled();
   expect(outbound).not.toHaveBeenCalled();
  }finally{
   try{if(module)await module.close();}
   finally{
    process.env=previous;
    connect.mockRestore();listen.mockRestore();outbound.mockRestore();
   }
  }
 },20000);
});
