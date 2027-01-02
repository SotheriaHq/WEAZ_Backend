import { exactLateTestWindow, confirmExactLateTestWindow, lateTestWindowAudit } from './standard-delivery-late-test-window';
import { checkoutHoldDeadline } from './payment-hold-deadline';
import { lockPaymentAttempt } from './payment-attempt-query';
import { FxRateService } from './fx-rate.service';
import { PaymentOpsCronService } from './payment-ops.cron.service';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { PaymentService } from './payment.service';
import { PaymentController } from './payment.controller';
import { standardDeliveryPilotCapability, bindShopperPilot, boundPilotCaptureCandidate, boundShopperPilot, capturedPilotForQuote, issueStandardDeliveryPilot, previewStandardDeliveryPilot, readSellerPilot, readShopperPilot, readAcceptedPilotSellerTermsForPlacement, revokeStandardDeliveryPilot } from './standard-delivery-pilot';
import * as securityContext from 'src/auth/access/security-request-context';
import { requiresStrictStandardDeliveryPilotMfa } from 'src/auth/access/mfa-environment-policy';
import { classifyAdaptiveAction } from 'src/auth/access/adaptive-action-policy';
import { StoreService } from 'src/store/store.service';
import { cancellableUntil } from 'src/order/order-cancellation-window';
import { StandardOrderRefundsService } from 'src/finance/standard-order-refunds.service';
import { RefundProviderClient } from 'src/finance/refund-provider.client';
import { classifyPaystackTransaction } from './paystack-evidence';
import { LedgerService } from 'src/finance/ledger.service';
import { LateCaptureRecoveryService } from 'src/finance/late-capture-recovery.service';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import { SettlementSnapshotService } from 'src/finance/settlement-snapshot.service';
import { SettlementCalculatorService } from 'src/finance/settlement-calculator.service';
import { SettlementPolicyService } from 'src/finance/settlement-policy.service';
import { CommissionService } from 'src/finance/commission.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import { LegalService } from 'src/legal/legal.service';
import { acceptDurableStandardDeliveryQuote, saveStandardDeliveryQuote } from './standard-delivery-quote-ledger';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, provePaystackCustomerFee } from './paystack-customer-fee';

const { Client } = require('pg');
const integration = process.env.RUN_PAYMENT_REVIEW_SLA_PG_TESTS === '1' ? describe : describe.skip;

integration('owned payment verification entry point on disposable migrated DB', () => {
  jest.setTimeout(240000);
  let database = '';
  let admin: any;
  let prisma: PrismaClient;
  let created = false;
  const env = process.env;
  beforeAll(async () => {
    const source = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost','127.0.0.1','[::1]'].includes(source.hostname)) throw Error('Fixture requires local disposable DB');
    database = 'wiez_terminal_capture_' + randomUUID().replaceAll('-', '');
    source.pathname = '/postgres';
    admin = new Client({ connectionString: source.toString() });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    source.pathname = '/' + database;
    execFileSync('npx',['prisma','migrate','deploy'],{
      cwd:process.cwd(),env:{...process.env,DATABASE_URL:source.toString()},stdio:'pipe',timeout:180000,
    });
    prisma = new PrismaClient({adapter:new PrismaPg({connectionString:source.toString()}),
      transactionOptions:{maxWait:30000,timeout:30000}} as any);
  });
  afterAll(async () => {
    process.env=env;
    await prisma?.$disconnect();
    if(created)await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin?.end();
    jest.restoreAllMocks();
  });

  it.each([
    {pilotMode:true, scenario:'restore',pilot24h:true},
    {pilotMode:false, scenario:'restore'}, {pilotMode:true, scenario:'restore'},
    {pilotMode:false, scenario:'accept'}, {pilotMode:false, scenario:'refund'}, {pilotMode:false, scenario:'race'},
    {pilotMode:true, scenario:'accept'}, {pilotMode:true, scenario:'refund'},
    {pilotMode:true, scenario:'accept',pilot24h:true}, {pilotMode:true, scenario:'refund',pilot24h:true},
  ])('owns one terminal capture with explicit recovery outcome %j', async({pilotMode,scenario,pilot24h=false})=>{
    const buyerId=randomUUID(),ownerId=randomUUID(),sellerId=randomUUID(),itemId=randomUUID(),variantId=randomUUID(),cartId=randomUUID();
    const sessionId=randomUUID(),quoteId=randomUUID(),lineId=randomUUID(),attemptId=randomUUID(),providerId=randomUUID();
    const reference='TH-UC-'+Date.now()+'-'+randomUUID().slice(0,8), addressId='owned-fixture';
    const address={id:addressId,street:'Fixture Street',apartment:'',city:'Ikeja',state:'Lagos',country:'Nigeria',postalCode:'',phone:'+2348030000000'};
    const rule={countryCode:'NG',subdivisionCode:'LA',methodId:'standard',currency:'NGN',calendar:'CALENDAR_DAYS',
      timeZone:'Africa/Lagos',dispatchMinDays:1,dispatchMaxDays:2,transitMinDays:3,transitMaxDays:4,rateMinor:250000};
    process.env={...env,APP_ENV:'sit',STANDARD_DELIVERY_SETTINGS_ENABLED:'false',STANDARD_DELIVERY_CHECKOUT_ENABLED:pilotMode?'false':'true',STANDARD_DELIVERY_RECOVERY_ENABLED:pilotMode?'false':'true',
      STANDARD_DELIVERY_DESTINATION_CATALOG:JSON.stringify([{id:'ng-la',countryCode:'NG',subdivisionCode:'LA',
        countryLabels:['Nigeria'],subdivisionLabels:['Lagos'],timeZones:['Africa/Lagos']}]),
      PAYSTACK_DEPLOYMENT:'sit',PAYSTACK_SANDBOX_ACTOR_IDS:buyerId,PAYSTACK_MERCHANT_ID:'fixture-merchant',
      PAYSTACK_SECRET_KEY:'sk_test_'+'a'.repeat(40),
      PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:'fixture-merchant',PAYSTACK_CUSTOMER_FEE_POLICY:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,
      PAYMENTS_MODE:'live',STANDARD_DELIVERY_PILOT_24H_ENABLED:pilot24h?'true':'false',
      STANDARD_DELIVERY_PILOT_24H_SCOPE:pilot24h?sellerId+':'+variantId:''};
    const blockedNetwork=jest.spyOn(globalThis,'fetch').mockRejectedValue(new Error('Network intentionally prohibited in fixture'));
    await prisma.user.createMany({data:[{id:buyerId,email:buyerId+'@example.test',username:'buyer-'+buyerId,status:'ACTIVE',isEmailVerified:true},
      {id:ownerId,email:ownerId+'@example.test',username:'brand-'+ownerId,status:'ACTIVE',type:'BRAND',isEmailVerified:true}]});
    await prisma.userProfile.create({data:{userId:buyerId,firstName:'Fixture',lastName:'Buyer',deliveryAddresses:[address]}});
    await prisma.brand.create({data:{id:sellerId,ownerId,name:'Fixture Atelier',isStoreOpen:true,verificationStatus:'APPROVED'}});
    await prisma.storePolicy.create({data:{id:randomUUID(),brandId:sellerId,shippingMethods:['standard'],shippingRegions:['Nigeria'],
      returnsAccepted:false,shippingRules:{orderSettings:{orderCancellationWindow:'none'}},standardDeliveryRules:[rule]}});
    const now=new Date();
    await prisma.product.create({data:{id:itemId,brandId:sellerId,name:'Fixture Outfit',price:95000,sizes:['M'],colors:['Indigo'],
      publicationStatus:'PUBLISHED',isActive:true,totalStock:5,trackInventory:true,allowBackorders:false,firstPublishedAt:now}});
    await prisma.productVariant.create({data:{id:variantId,productId:itemId,size:'M',color:'Indigo',stock:5,price:95000}});
    await prisma.cartItem.create({data:{id:cartId,userId:buyerId,productId:itemId,quantity:1,selectedSize:'M',selectedColor:'Indigo'}});
    let pilotId: string | null = null;
    let pilotIssuerId: string | null = null;
    if (pilotMode) {
      const adminId=randomUUID();
      pilotIssuerId=adminId;
      await prisma.user.create({data:{id:adminId,email:adminId+'@example.test',username:'admin-'+adminId,role:'SuperAdmin'}});
      const scope={shopperId:buyerId,sellerId,variantId,destinationId:'ng-la' as const};
      const request={...scope,approved:true as const,reason:'Synthetic explicit pilot'};
      expect(requiresStrictStandardDeliveryPilotMfa('POST','admin/finance/standard-delivery-pilot')).toBe(true);
      expect(classifyAdaptiveAction('POST','admin/finance/standard-delivery-pilot').sensitivity).toBe('CRITICAL_CHANGE');
      await expect(prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request))).rejects.toThrow('unavailable');
      const context=jest.spyOn(securityContext,'getLiveSecurityContext').mockReturnValue({
        operation:{actor:{id:adminId,role:'SuperAdmin',authVersion:0},policy:{sensitivity:'CRITICAL_CHANGE'},proof:'synthetic-proof',
          method:'POST',route:'admin/finance/standard-delivery-pilot'},
      } as never);
      for (const cancellation of [...(pilot24h?[]:['24h']),'6h','1h','invalid',null,undefined]) {
        await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:cancellation===undefined?{}:{orderCancellationWindow:cancellation}}}});
        await expect(prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).rejects.toThrow('policy is unsupported');
        await expect(prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request))).rejects.toThrow('policy is unsupported');
        expect(await prisma.standardDeliveryPilotPermit.count({where:{shopperId:buyerId}})).toBe(0);
      }
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'none'}},returnsAccepted:true,returnWindow:null,refundMethod:null}});
      await expect(prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).rejects.toThrow('policy is unsupported');
      await expect(prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request))).rejects.toThrow('policy is unsupported');
      expect(await prisma.standardDeliveryPilotPermit.count({where:{shopperId:buyerId}})).toBe(0);
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{returnsAccepted:false,shippingRules:{orderSettings:{orderCancellationWindow:'24h'}}}});
      if(pilot24h) {
        expect((await prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).variantId).toBe(variantId);
        for(const wrongScope of [randomUUID()+':'+variantId,sellerId+':'+randomUUID(),sellerId+':*','']) {
          process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=wrongScope;
          await expect(prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).rejects.toThrow('policy is unsupported');
          await expect(prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request))).rejects.toThrow('policy is unsupported');
        }
        process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=sellerId+':'+variantId;
      } else await expect(prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).rejects.toThrow('policy is unsupported');
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:pilot24h?'24h':'none'}}}});
      expect((await prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).variantId).toBe(variantId);
      const permit=await prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request));
      pilotId=permit.id;
      await expect(prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,adminId,request))).rejects.toThrow('scope changed');
      context.mockRestore();
      expect((await readShopperPilot(prisma,buyerId))?.id).toBe(pilotId);
      expect((await prisma.$transaction(tx=>previewStandardDeliveryPilot(tx,adminId,scope))).activePermit?.id).toBe(pilotId);
      expect((await standardDeliveryPilotCapability(prisma)).activePermit?.id).toBe(pilotId);
      await prisma.user.update({where:{id:adminId},data:{authVersion:1}});
      expect(await readShopperPilot(prisma,buyerId)).toBeNull();
      expect(await readSellerPilot(prisma,sellerId,ownerId)).toBeNull();
      await prisma.user.update({where:{id:adminId},data:{authVersion:0}});
      expect(await readShopperPilot(prisma,ownerId)).toBeNull();
      expect((await readSellerPilot(prisma,sellerId,ownerId))?.id).toBe(pilotId);
      expect(await readSellerPilot(prisma,sellerId,buyerId)).toBeNull();
    }
    const ledger=new LedgerService(prisma as never), system=new SystemConfigService(prisma as never);
    const calc=new SettlementCalculatorService(new SettlementPolicyService(prisma as never,system),new CommissionService(prisma as never,system));
    const escrow=new StandardOrderEscrowService(prisma as never,system,ledger,calc,
      new SettlementSnapshotService(prisma as never),new BrandBalanceService(prisma as never));
    const finance=new StandardOrderFinanceSyncService(prisma as never,escrow,new FinancialDocumentsService(prisma as never));
    const service=Object.create(PaymentService.prototype) as any;
    Object.assign(service,{prisma,ledgerService:ledger,lateCaptureRecovery:new LateCaptureRecoveryService(prisma as never,ledger),
      standardOrderFinanceSyncService:finance,legalService:new LegalService(prisma as never),
      logger:{warn:jest.fn(),error:jest.fn(),log:jest.fn()},stageBuyerPaymentStatusNotice:jest.fn().mockResolvedValue(undefined),
      emitReliabilityAlert:jest.fn(),postUnifiedCheckoutFinalizationSideEffects:jest.fn().mockResolvedValue(undefined)});
    const lines=await service.loadUnifiedStandardLineDrafts(buyerId);
    expect(lines).toHaveLength(1);
    const selection={addressId,destinationId:'ng-la',sellers:[{sellerId,methodId:'standard'}]};
    if (pilotMode) {
      for (const cancellation of [...(pilot24h?[]:['24h']),'6h','1h','invalid',null,undefined]) {
        await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:cancellation===undefined?{}:{orderCancellationWindow:cancellation}}}});
        expect(await service.standardDeliveryOptions(buyerId,selection)).toEqual({status:'UNAVAILABLE',reason:'UNSUPPORTED_SELLER_TERMS'});
        expect(await service.buildSellerDeliveryOffer(prisma,buyerId,selection,lines,quoteId,now)).toBeNull();
        expect(await prisma.standardDeliveryCheckoutQuote.count({where:{buyerId}})).toBe(0);
      }
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:pilot24h?'24h':'none'}}}});
      expect((await service.standardDeliveryOptions(buyerId,selection)).status).toBe('AVAILABLE');
      if(pilot24h) {
        process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=sellerId+':'+randomUUID();
        expect((await service.standardDeliveryOptions(buyerId,selection)).status).toBe('UNAVAILABLE');
        expect(await service.buildSellerDeliveryOffer(prisma,buyerId,selection,lines,quoteId,now)).toBeNull();
        process.env.STANDARD_DELIVERY_PILOT_24H_SCOPE=sellerId+':'+variantId;
      }
    }
    if (!pilotMode && scenario==='restore') {
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'24h'}}}});
      expect((await service.standardDeliveryOptions(buyerId,selection)).status).toBe('AVAILABLE');
      expect(await service.buildSellerDeliveryOffer(prisma,buyerId,selection,lines,quoteId,now)).toBeNull();
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'none'}}}});
    }
    const rated=await service.buildSellerDeliveryOffer(prisma,buyerId,selection,lines,quoteId,now);
    expect(rated).not.toBeNull();
    if (pilot24h) {
      expect(rated.pilotPolicy).toEqual({scope:'SIT_EXACT_STANDARD_DELIVERY_PILOT_V1',sellerId,cancellation:'24h',
        cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'});
      expect(rated.sellerTerms[0].cancellation).toBe('24h');
    } else expect(rated.pilotPolicy).toBeUndefined();
    await saveStandardDeliveryQuote(prisma,addressId,rated);
    await prisma.checkoutSession.create({data:{id:sessionId,buyerId,idempotencyKey:randomUUID(),status:'PAYMENT_PROCESSING',
      shippingAddressJson:address,customerName:'Fixture Buyer',subtotal:95000,shippingCost:2500,grandTotal:97500,
      summaryJson:{standardDeliveryQuoteId:quoteId},expiresAt:new Date(now.getTime()+60000)}});
    if (pilot24h) {
      await expect(prisma.$transaction(tx=>acceptDurableStandardDeliveryQuote(tx,{buyerId,addressId,sessionId,quoteId,
        now:new Date(rated.offer.expiresAt)},rated))).rejects.toThrow();
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'none'}}}});
      const edited=await service.buildSellerDeliveryOffer(prisma,buyerId,selection,lines,quoteId,new Date());
      expect(edited).not.toBeNull();
      await expect(prisma.$transaction(tx=>acceptDurableStandardDeliveryQuote(tx,{buyerId,addressId,sessionId,quoteId,
        now:new Date()},edited))).rejects.toThrow();
      expect((await prisma.standardDeliveryCheckoutQuote.findUniqueOrThrow({where:{id:quoteId}})).acceptedAt).toBeNull();
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'24h'}}}});
    }
    const shortFixture = pilotMode && pilot24h && scenario==='restore' ? {
      permitId:pilotId!,shopperId:buyerId,sellerId,variantId,quoteId,merchant:'fixture-merchant',
      checkoutSessionId:sessionId,reference,destinationId:'ng-la',provider:'PAYSTACK',providerMode:'live',
      currency:'NGN',channel:'CARD',hostedCardOnly:true,reservedSingleStandardLine:true,admittedAt:new Date(),
    } : null;
    const shortEnv=shortFixture?{...process.env,STANDARD_DELIVERY_LATE_CAPTURE_TEST_ENABLED:'true',
      STANDARD_DELIVERY_LATE_CAPTURE_TEST_SCOPE:JSON.stringify({permitId:pilotId,shopperId:buyerId,sellerId,variantId,quoteId,merchant:'fixture-merchant'})}:null;
    if(shortFixture && shortEnv) await expect(exactLateTestWindow(prisma,shortFixture,shortEnv)).rejects.toThrow('no longer eligible');
    const shortWindow = await prisma.$transaction(async tx=>{
      await acceptDurableStandardDeliveryQuote(tx,{buyerId,addressId,sessionId,quoteId,now:new Date()},rated);
      if (pilotMode) {
        await bindShopperPilot(tx,{shopperId:buyerId,sellerId,variantId,quoteId,checkoutSessionId:sessionId,reference,destinationId:'ng-la'});
      }
      return shortFixture && shortEnv ? exactLateTestWindow(tx,shortFixture,shortEnv) : null;
    });
    if(shortFixture && shortEnv) {
      expect(shortWindow!.deadline.getTime()-shortFixture.admittedAt.getTime()).toBe(5*60000);
      await expect(exactLateTestWindow(prisma,{...shortFixture,reference:'TH-UC-1234567890-ab012345'},shortEnv)).rejects.toThrow('no longer eligible');
    }
    if(pilotMode) await expect(prisma.$transaction(tx=>bindShopperPilot(tx,{shopperId:buyerId,sellerId,variantId,
      quoteId:randomUUID(),checkoutSessionId:randomUUID(),reference:'TH-UC-duplicate',destinationId:'ng-la'}))).rejects.toThrow('scope changed');
    const ordinaryExpiry=shortFixture?new Date(shortFixture.admittedAt.getTime()+30*60000):null;
    const ordinaryHold=shortFixture?checkoutHoldDeadline(shortFixture.admittedAt,ordinaryExpiry):null;
    await prisma.checkoutSessionLine.create({data:{id:lineId,checkoutSessionId:sessionId,lineType:'STANDARD_ITEM',
      status:shortWindow?'RESERVED':'CANCELLED',brandId:sellerId,productId:itemId,cartItemId:cartId,
      unitPrice:95000,lineTotal:95000,quantity:1,selectedSize:'M',selectedColor:'Indigo',
      itemSnapshotJson:{name:'Fixture Outfit',sizingMode:'NONE'}}});
    if(shortWindow) {
      await prisma.checkoutSession.update({where:{id:sessionId},data:{expiresAt:ordinaryExpiry!}});
      await prisma.$transaction(tx=>service.reserveUnifiedStandardLineInventory(tx,sessionId,lineId,lines[0],ordinaryExpiry!));
    } else {
      await prisma.checkoutSession.update({where:{id:sessionId},data:{status:'EXPIRED',failureReason:'ATTEMPT_EXPIRED',expiresAt:new Date(now.getTime()-1000)}});
      await prisma.inventoryReservation.create({data:{checkoutSessionId:sessionId,checkoutSessionLineId:lineId,productId:itemId,
        productVariantId:variantId,quantity:1,reservedSize:'M',reservedColor:'Indigo',status:'RELEASED',expiresAt:now,
        releasedAt:now,releaseReason:'ATTEMPT_EXPIRED'}});
    }
    let attempt=await prisma.paymentAttempt.create({data:{id:attemptId,buyerId,checkoutSessionId:sessionId,
      subjectType:'UNIFIED_CHECKOUT',status:shortWindow?'PROCESSING':'EXPIRED',provider:'PAYSTACK',providerMode:'test',paystackEnvironment:'test',
      paystackMerchantId:'fixture-merchant',paymentMethod:'PAYSTACK',reference,amount:97500,currency:'NGN',
      settlementAmount:97500,settlementCurrency:'NGN',holdReleasedAt:shortWindow?null:now,orderIds:[],
      ...(shortWindow?{expiresAt:ordinaryExpiry,holdDeadlineAt:ordinaryHold,responseSnapshot:{gatewayInitializationStatus:'PENDING'}}:{}),
      requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:new Date().toISOString()}}});
    // The existing recovery fixtures below retain their original direct historical setup.
    // This additional first case exercises the actual reserved-stock path and scheduled
    // reconciler, while all provider reads remain synthetic and all networking denied.
    let shortBindEventId:string|null=null;
    if(shortWindow && shortFixture && shortEnv && ordinaryExpiry && ordinaryHold) {
      const originalBind=await prisma.paymentEvent.create({data:{paymentAttemptId:attemptId,type:'STANDARD_DELIVERY_PILOT_BOUND',
        source:'standard-delivery-pilot',processedAt:new Date(),payload:{pilotPermitId:pilotId,reference,quoteId}}});
      shortBindEventId=originalBind.id;
      const inventory=async()=>({
        product:(await prisma.product.findUniqueOrThrow({where:{id:itemId}})).totalStock,
        variant:(await prisma.productVariant.findUniqueOrThrow({where:{id:variantId}})).stock,
        reservation:await prisma.inventoryReservation.findFirstOrThrow({where:{checkoutSessionId:sessionId}}),
        session:await prisma.checkoutSession.findUniqueOrThrow({where:{id:sessionId}}),
        attempt:await prisma.paymentAttempt.findUniqueOrThrow({where:{id:attemptId}}),
      });
      const original=await inventory();
      expect(original.product).toBe(4);expect(original.variant).toBe(4);
      expect(original.reservation.status).toBe('RESERVED');
      expect(original.reservation.expiresAt).toEqual(ordinaryExpiry);
      expect(original.session.expiresAt).toEqual(ordinaryExpiry);
      expect(original.attempt.holdDeadlineAt).toEqual(ordinaryHold);
      // Foreign binding must not modify ordinary reservation even after gateway result.
      await expect(prisma.$transaction(async tx=>confirmExactLateTestWindow(tx,{...shortFixture,quoteId:randomUUID()},
        (await lockPaymentAttempt(tx,reference))!,ordinaryExpiry,ordinaryHold,shortEnv))).resolves.toBeNull();
      expect((await inventory()).reservation.expiresAt).toEqual(ordinaryExpiry);
      await expect(prisma.$transaction(async tx=>{
        await tx.inventoryReservation.update({where:{id:original.reservation.id},data:{status:'RELEASED',releasedAt:new Date()}});
        expect(await confirmExactLateTestWindow(tx,shortFixture,(await lockPaymentAttempt(tx,reference))!,
          ordinaryExpiry,ordinaryHold,shortEnv)).toBeNull();
        throw Error('rollback synthetic invalid reservation');
      })).rejects.toThrow('rollback synthetic invalid reservation');
      expect((await inventory()).reservation.status).toBe('RESERVED');
      expect((await inventory()).reservation.expiresAt).toEqual(ordinaryExpiry);
      // The real production post-hosted confirmation helper, with the original
      // attempt lock and same transaction for all three stored deadlines.
      await prisma.$transaction(async tx=>{
        const locked=(await lockPaymentAttempt(tx,reference))!;
        const window=await confirmExactLateTestWindow(tx,shortFixture,locked,ordinaryExpiry,ordinaryHold,shortEnv);
        expect(window?.deadline).toEqual(shortWindow.deadline);
        await tx.checkoutSession.update({where:{id:sessionId},data:{expiresAt:window!.deadline}});
        await tx.paymentAttempt.update({where:{id:attemptId},data:{status:'REQUIRES_ACTION',expiresAt:window!.deadline,
          holdDeadlineAt:window!.deadline,providerReference:reference,responseSnapshot:{providerStatus:'INITIALIZED'}}});
        await tx.paymentEvent.create({data:{paymentAttemptId:attemptId,type:'STANDARD_DELIVERY_LATE_TEST_WINDOW_BOUND',
          source:'standard-delivery-pilot',processedAt:new Date(),payload:lateTestWindowAudit(window!,ordinaryHold)}});
      });
      const shortened=await inventory();
      expect(shortened.product).toBe(4);expect(shortened.variant).toBe(4);
      expect(shortened.reservation.expiresAt).toEqual(shortWindow.deadline);
      expect(shortened.session.expiresAt).toEqual(shortWindow.deadline);
      expect(shortened.attempt.expiresAt).toEqual(shortWindow.deadline);
      expect(shortened.attempt.holdDeadlineAt).toEqual(shortWindow.deadline);
      expect(shortened.attempt.holdReleasedAt).toBeNull();
      service.fxRateService=new FxRateService(prisma as never);
      service.verifyPaystackAttempt=jest.fn().mockResolvedValue({status:'PROCESSING',rawStatus:'ongoing',
        reference,currency:'NGN',amount:97500,channel:'CARD'});
      const heartbeat={recordCronHeartbeat:jest.fn().mockResolvedValue(undefined)};
      const cron=new PaymentOpsCronService(service,heartbeat as never);
      await cron.reconcileStalePaymentAttempts();
      expect(service.verifyPaystackAttempt).not.toHaveBeenCalled();
      expect((await inventory()).reservation.status).toBe('RESERVED');
      // Elapsed-window fixture only: put the disposable rows' deadlines in the past.
      // Do not alter a clock, status, release marker, stock or provider event.
      const due=new Date(Date.now()-1000);
      await prisma.$transaction(async tx=>{
        await tx.paymentAttempt.update({where:{id:attemptId},data:{expiresAt:due,holdDeadlineAt:due}});
        await tx.checkoutSession.update({where:{id:sessionId},data:{expiresAt:due}});
        await tx.inventoryReservation.update({where:{id:shortened.reservation.id},data:{expiresAt:due}});
      });
      await cron.reconcileStalePaymentAttempts();
      expect(service.verifyPaystackAttempt).toHaveBeenCalledTimes(1);
      expect(heartbeat.recordCronHeartbeat).toHaveBeenLastCalledWith('stale-payment-reconcile','ok',
        expect.objectContaining({failed:0,updated:1}));
      const released=await inventory();
      expect(released.attempt.status).toBe('EXPIRED');expect(released.attempt.holdReleasedAt).not.toBeNull();
      expect(released.attempt.holdReleasedAt!.getTime()).toBeGreaterThanOrEqual(due.getTime());
      expect(released.session.status).toBe('EXPIRED');expect(released.session.failureReason).toBe('ATTEMPT_EXPIRED');
      expect(released.reservation.status).toBe('RELEASED');expect(released.reservation.releasedAt).not.toBeNull();
      expect(released.reservation.releaseReason).toBe('ATTEMPT_EXPIRED');
      expect(released.product).toBe(5);expect(released.variant).toBe(5);
      expect(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:attemptId}})).toBe(0);
      expect(await prisma.paymentEvent.count({where:{paymentAttemptId:attemptId,type:'STATUS_EXPIRED'}})).toBe(1);
      await cron.reconcileStalePaymentAttempts();
      expect(service.verifyPaystackAttempt).toHaveBeenCalledTimes(1);
      const repeated=await inventory();
      expect(repeated.reservation.releasedAt).toEqual(released.reservation.releasedAt);
      expect(repeated.attempt.holdReleasedAt).toEqual(released.attempt.holdReleasedAt);
      expect(repeated.product).toBe(5);expect(repeated.variant).toBe(5);
      expect(await prisma.paymentEvent.count({where:{paymentAttemptId:attemptId,type:'STATUS_EXPIRED'}})).toBe(1);
      attempt=repeated.attempt;
    }
    if (pilotMode) {
      // Exact production bind event; the fixture shortens the grant to a historical expiry
      // after the event, and models an issuer auth epoch change before the capture arrives.
      if(!shortBindEventId) expect(await boundPilotCaptureCandidate(prisma,attempt)).toBeNull();
      const event=shortBindEventId ? await prisma.paymentEvent.findUniqueOrThrow({where:{id:shortBindEventId}}) :
        await prisma.paymentEvent.create({data:{paymentAttemptId:attemptId,type:'STANDARD_DELIVERY_PILOT_BOUND',
          source:'standard-delivery-pilot',processedAt:new Date(),payload:{pilotPermitId:pilotId,reference,quoteId}}});
      // Even a missing, empty or foreign summary marker cannot reclassify a
      // bound historic pilot as ordinary placement; both evidence rows persist.
      for (const badQuoteId of [null,'','malformed',randomUUID()]) {
        expect(await prisma.$transaction(tx=>readAcceptedPilotSellerTermsForPlacement(tx,{
          attempt:{...attempt,status:'PAID'},quoteId:badQuoteId,buyerId,checkoutSessionId:sessionId,
          lines:[{id:lineId,brandId:sellerId,productId:itemId,quantity:1}],customLineCount:0,
        }))).toBeNull();
      }
      await prisma.standardDeliveryPilotPermit.update({where:{id:pilotId!},data:{expiresAt:new Date(event.processedAt!.getTime()+1)}});
      await prisma.user.update({where:{id:pilotIssuerId!},data:{authVersion:1}});
      await new Promise(resolve=>setTimeout(resolve,10));
      expect(await readShopperPilot(prisma,buyerId)).toBeNull();
      expect(await readSellerPilot(prisma,sellerId,ownerId)).toBeNull();
      if(pilot24h) {
        const nextBuyer=randomUUID();
        await prisma.user.create({data:{id:nextBuyer,email:nextBuyer+'@example.test',username:'buyer-'+nextBuyer,status:'ACTIVE',isEmailVerified:true}});
        process.env.PAYSTACK_SANDBOX_ACTOR_IDS=buyerId+','+nextBuyer;
        const context=jest.spyOn(securityContext,'getLiveSecurityContext').mockReturnValue({
          operation:{actor:{id:pilotIssuerId!,role:'SuperAdmin',authVersion:1},policy:{sensitivity:'CRITICAL_CHANGE'},proof:'synthetic-proof',
            method:'POST',route:'admin/finance/standard-delivery-pilot'},
        } as never);
        try {
          const next=await prisma.$transaction(tx=>issueStandardDeliveryPilot(tx,pilotIssuerId!,{
            shopperId:nextBuyer,sellerId,variantId,destinationId:'ng-la',approved:true,reason:'isolated reissue fixture'}));
          expect(next.id).not.toBe(pilotId); expect((await readShopperPilot(prisma,nextBuyer))?.id).toBe(next.id);
          expect(await readShopperPilot(prisma,buyerId)).toBeNull();
          const historic=await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:pilotId!}});
          expect(historic.revokedAt!.getTime()).toBeGreaterThan(event.processedAt!.getTime());
          expect((await boundPilotCaptureCandidate(prisma,attempt))?.permit.id).toBe(pilotId);
          context.mockReturnValue({operation:{actor:{id:pilotIssuerId!,role:'SuperAdmin',authVersion:1},
            policy:{sensitivity:'CRITICAL_CHANGE'},proof:'synthetic-proof',method:'POST',route:'admin/finance/standard-delivery-pilot/:id/revoke'}} as never);
          await prisma.$transaction(tx=>revokeStandardDeliveryPilot(tx,pilotIssuerId!,next.id));
          expect(await readShopperPilot(prisma,nextBuyer)).toBeNull();
        } finally {context.mockRestore();process.env.PAYSTACK_SANDBOX_ACTOR_IDS=buyerId;}
      }
      expect(await boundShopperPilot(prisma,attempt)).toBeNull(); // No capture/liability yet.
      const bound=await boundPilotCaptureCandidate(prisma,attempt);
      expect(bound?.permit.id).toBe(pilotId);
      expect(await boundPilotCaptureCandidate(prisma,{...attempt,buyerId:ownerId})).toBeNull();
      expect(await boundPilotCaptureCandidate(prisma,{...attempt,reference:'TH-UC-foreign'})).toBeNull();
      expect(await boundPilotCaptureCandidate(prisma,{...attempt,checkoutSessionId:randomUUID()})).toBeNull();
      expect(await boundPilotCaptureCandidate(prisma,{...attempt,paystackMerchantId:'foreign'})).toBeNull();
      // Duplicate/conflicting bind evidence must not admit any recovery.
      const duplicate=await prisma.paymentEvent.create({data:{paymentAttemptId:attemptId,type:'STANDARD_DELIVERY_PILOT_BOUND',
        source:'standard-delivery-pilot',processedAt:event.processedAt,payload:{pilotPermitId:pilotId,reference,quoteId}}});
      expect(await boundPilotCaptureCandidate(prisma,attempt)).toBeNull();
      await prisma.paymentEvent.delete({where:{id:duplicate.id}});
      await prisma.paymentEvent.update({where:{id:event.id},data:{payload:{pilotPermitId:pilotId,reference:'wrong',quoteId}}});
      expect(await boundPilotCaptureCandidate(prisma,attempt)).toBeNull();
      await prisma.paymentEvent.update({where:{id:event.id},data:{payload:{pilotPermitId:pilotId,reference,quoteId}}});
      expect(await boundShopperPilot(prisma,attempt)).toBeNull();
    }
    const terms=rated.offer.terms;
    const providerEvidence={id:providerId,reference,domain:'test',status:'success',currency:'NGN',channel:'card',authorization:{country_code:'NG'},
      amount:terms.grossMinor,requested_amount:terms.netMinor,fees:terms.feeMinor};
    const proof=provePaystackCustomerFee({policy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,currency:'NGN',expectedNetMinor:terms.netMinor,
      evidence:providerEvidence});
    expect(proof.outcome).toBe('PROVEN');
    const evidence=classifyPaystackTransaction(providerEvidence,{reference,currency:'NGN',amount:97500,environment:'test',customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY});
    expect(evidence.outcome).toBe('CONFIRMED');
    const verification={status:'PAID',rawStatus:'success',reference,transactionId:providerId,
      currency:'NGN',amount:providerEvidence.amount/100,channel:'CARD',feesMinor:providerEvidence.fees,evidence};
    service.verifyPaystackAttempt=jest.fn().mockResolvedValue(verification);
    const controller=new PaymentController(service,{} as never,{} as never);
    const verify=(actor=buyerId)=>controller.verify({reference,gateway:'PAYSTACK'},{user:{id:actor}} as never);
    await expect(verify(ownerId)).rejects.toThrow('No payment attempt found');
    expect(service.verifyPaystackAttempt).not.toHaveBeenCalled();
    await prisma.storePolicy.update({where:{brandId:sellerId},data:{standardDeliveryRules:[{...rule,transitMaxDays:6}]}});
    const first=await verify();
    expect(first.success).toBe(false);
    expect(first.orderIds).toEqual([]);
    const held=await prisma.lateCaptureRecovery.findUnique({where:{paymentAttemptId:attemptId}});
    expect(held?.status).toBe('DETECTED');
    expect(held?.unappliedLedgerTxId).toBeTruthy();
    expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).not.toBeNull();
    const changed=await verify();
    expect(changed.success).toBe(false);
    expect(await prisma.lateCaptureRecovery.count({where:{paymentAttemptId:attemptId}})).toBe(1);
    expect(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:attemptId,disposition:'LATE_LIABILITY'}})).toBe(1);
    if (pilotMode) {
      const captured=await boundShopperPilot(prisma,attempt);
      expect(captured?.permit.id).toBe(pilotId);
      expect(capturedPilotForQuote(captured!,buyerId,quoteId)?.id).toBe(pilotId);
      expect(capturedPilotForQuote({...captured!},buyerId,quoteId)).toBeNull();
      expect(capturedPilotForQuote(captured!,ownerId,quoteId)).toBeNull();
      expect(capturedPilotForQuote(captured!,buyerId,randomUUID())).toBeNull();
      expect(await readShopperPilot(prisma,buyerId)).toBeNull();
    }

    if (pilot24h) {
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'none'}}}});
      const drift=await controller.getStandardDeliveryRecoveryProposal(reference,{user:{id:buyerId}} as never);
      expect(drift).toMatchObject({status:'DECISION_REQUIRED',canAcceptUpdatedTerms:false});
      expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'24h'}}}});
    }
    if (scenario !== 'restore') {
      if (scenario === 'refund') await prisma.productVariant.update({where:{id:variantId},data:{price:96000}});
      const req={user:{id:buyerId}} as never;
      await expect(controller.getStandardDeliveryRecoveryProposal(reference,{user:{id:ownerId}} as never)).rejects.toThrow('unavailable');
      const proposal:any=await controller.getStandardDeliveryRecoveryProposal(reference,req);
      expect(proposal.status).toBe('DECISION_REQUIRED');
      expect(await controller.getBuyerPaymentStatus(reference,req)).toMatchObject({
        standardDeliveryRecoveryCanonical:true, standardDeliveryRecoveryDecisionAvailable:true,
      });
      expect(proposal.canAcceptUpdatedTerms).toBe(scenario !== 'refund');
      expect(await prisma.standardDeliveryRecoveryDecision.count({where:{paymentAttemptId:attemptId}})).toBe(0);
      expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).not.toBeNull();
      const choose=(choice:string, id=proposal.proposalId)=>controller.decideStandardDeliveryRecovery(reference,req,{choice,proposalId:id});
      await expect(choose('ACCEPT_UPDATED_TERMS','a'.repeat(64))).rejects.toThrow();
      if (scenario === 'refund') {
        await expect(choose('ACCEPT_UPDATED_TERMS')).rejects.toThrow();
        expect((await choose('REFUND_REVIEW')).status).toBe('REFUND_REVIEW_REQUESTED');
        const providerReadsAfterDecision=service.verifyPaystackAttempt.mock.calls.length;
        expect((await choose('REFUND_REVIEW')).status).toBe('REFUND_REVIEW_REQUESTED');
        expect(await controller.getStandardDeliveryRecoveryProposal(reference,req)).toMatchObject({status:'REFUND_REVIEW_REQUESTED',reference,orderIds:[]});
        await expect(choose('REFUND_REVIEW','b'.repeat(64))).rejects.toThrow();
        await expect(choose('ACCEPT_UPDATED_TERMS')).rejects.toThrow();
        await expect(controller.getStandardDeliveryRecoveryProposal(reference,{user:{id:ownerId}} as never)).rejects.toThrow('unavailable');
        await expect(controller.decideStandardDeliveryRecovery(reference,{user:{id:ownerId}} as never,{choice:'REFUND_REVIEW',proposalId:proposal.proposalId})).rejects.toThrow('unavailable');
        expect(service.verifyPaystackAttempt.mock.calls.length).toBe(providerReadsAfterDecision);
        expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
        expect((await prisma.lateCaptureRecovery.findUniqueOrThrow({where:{paymentAttemptId:attemptId}})).status).toBe('DETECTED');
        expect((await prisma.standardDeliveryRecoveryDecision.findUniqueOrThrow({where:{paymentAttemptId:attemptId}})).choice).toBe('REFUND_REVIEW');
        expect(await prisma.standardOrderRefund.count({where:{paymentAttemptId:attemptId}})).toBe(0);
        expect(await prisma.operationalAlert.count({where:{dedupeKey:`buyer-released-capture-refund-review:${attemptId}`}})).toBe(1);
        expect(await controller.getBuyerPaymentStatus(reference,req)).toMatchObject({
          standardDeliveryRecoveryCanonical:true,standardDeliveryRecoveryDecisionAvailable:false,
          standardDeliveryRecoveryDecisionState:'REFUND_REVIEW_REQUESTED',
        });
        expect(blockedNetwork).not.toHaveBeenCalled();
        return;
      }
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{standardDeliveryRules:[{...rule,transitMaxDays:7}]}});
      await expect(choose('ACCEPT_UPDATED_TERMS')).rejects.toThrow();
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{standardDeliveryRules:[{...rule,transitMaxDays:6}]}});
      const refreshed:any=await controller.getStandardDeliveryRecoveryProposal(reference,req);
      const accept=()=>choose('ACCEPT_UPDATED_TERMS',refreshed.proposalId);
      const refund=()=>choose('REFUND_REVIEW',refreshed.proposalId);
      const outcomes=await Promise.allSettled(scenario==='race'?[accept(),refund()]:[accept(),accept()]);
      expect(outcomes.some(result=>result.status==='fulfilled')).toBe(true);
      const decision=await prisma.standardDeliveryRecoveryDecision.findUniqueOrThrow({where:{paymentAttemptId:attemptId}});
      expect(await prisma.standardDeliveryRecoveryDecision.count({where:{paymentAttemptId:attemptId}})).toBe(1);
      if (decision.choice === 'REFUND_REVIEW') {
        expect(scenario).toBe('race');
        expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
        await expect(accept()).rejects.toThrow();
        expect(blockedNetwork).not.toHaveBeenCalled();
        return;
      }
      expect(decision.choice).toBe('ACCEPT_UPDATED_TERMS');
      const providerReadsAfterPlacement=service.verifyPaystackAttempt.mock.calls.length;
      expect((await accept()).status).toBe('PAID');
      expect(await controller.getStandardDeliveryRecoveryProposal(reference,req)).toMatchObject({status:'UPDATED_TERMS_ACCEPTED',reference});
      await expect(choose('ACCEPT_UPDATED_TERMS','b'.repeat(64))).rejects.toThrow();
      await expect(controller.getStandardDeliveryRecoveryProposal(reference,{user:{id:ownerId}} as never)).rejects.toThrow('unavailable');
      await expect(controller.decideStandardDeliveryRecovery(reference,{user:{id:ownerId}} as never,{choice:'ACCEPT_UPDATED_TERMS',proposalId:refreshed.proposalId})).rejects.toThrow('unavailable');
      expect(service.verifyPaystackAttempt.mock.calls.length).toBe(providerReadsAfterPlacement);
      expect(await controller.getBuyerPaymentStatus(reference,req)).toMatchObject({standardDeliveryRecoveryDecisionState:'UPDATED_TERMS_ACCEPTED'});
      await expect(refund()).rejects.toThrow();
      const placed=await prisma.order.findMany({where:{paymentReference:reference}});
      expect(placed).toHaveLength(1);
      if (pilot24h) {
        expect(placed[0].cancellationWindow).toBe('24h');
        expect(placed[0].acceptedStandardSellerTerms).toMatchObject({version:1,pilotPermitId:pilotId,
          quoteId,checkoutSessionId:sessionId,paymentAttemptId:attemptId,sellerId,cancellationWindow:'24h',
          cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'});
      } else expect(placed[0].acceptedStandardSellerTerms).toBeNull();
      expect(placed[0].deliveryPromise).toMatchObject({deliveryLatestDate:refreshed.current.delivery[0].latestDate});
      expect((decision.originalOffer as any).acceptedAt).toBeTruthy();
      expect((decision.originalOffer as any).terms.delivery[0].latestDate).not.toBe(refreshed.current.delivery[0].latestDate);
      expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).toBeNull();
      expect(await prisma.escrowHold.count({where:{orderId:placed[0].id}})).toBe(1);
      expect(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:attemptId,disposition:'APPLIED'}})).toBe(1);
      expect(await prisma.ledgerTransaction.count({where:{idempotencyKey:`ledger:late-capture:${attemptId}:reconcile_reversal`}})).toBe(1);
      expect((await prisma.productVariant.findUniqueOrThrow({where:{id:variantId}})).stock).toBe(4);
      expect(blockedNetwork).not.toHaveBeenCalled();
      return;
    }
    await prisma.storePolicy.update({where:{brandId:sellerId},data:{standardDeliveryRules:[rule]}});
    if (!pilotMode) {
      process.env.STANDARD_DELIVERY_RECOVERY_ENABLED='false';
      const denied=await verify();
      expect(denied.success).toBe(false);
      process.env.STANDARD_DELIVERY_RECOVERY_ENABLED='true';
    } else {
      expect(process.env.STANDARD_DELIVERY_RECOVERY_ENABLED).toBe('false');
      const permit=await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:pilotId!}});
      expect(permit.reference).toBe(reference);
      expect(permit.quoteId).toBe(quoteId);
    }
    if (pilot24h) {
      service.verifyPaystackAttempt.mockResolvedValueOnce({...verification,feesMinor:null});
      expect((await verify()).success).toBe(false);
      expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
      service.verifyPaystackAttempt.mockResolvedValueOnce({...verification,evidence:{...evidence,providerFeeMinor:terms.feeMinor+1}});
      expect((await verify()).success).toBe(false);
      expect(await prisma.order.count({where:{paymentReference:reference}})).toBe(0);
    }
    service.verifyPaystackAttempt.mockResolvedValueOnce({...verification,transactionId:randomUUID()});
    const mismatched=await verify();
    expect(mismatched.success).toBe(false);
    const concurrent=await Promise.all([verify(),verify(),verify()]);
    expect(concurrent.some(result=>result.success)).toBe(true);
    const replay=await verify();
    expect(replay.success).toBe(true);
    const orders=await prisma.order.findMany({where:{paymentReference:reference}});
    expect(replay.orderIds).toEqual(orders.map(order=>order.id));
    expect(orders).toHaveLength(1);
    expect(orders[0].paymentStatus).toBe('PAID');
    if (pilot24h) {
      const expected={version:1,pilotPermitId:pilotId,quoteId,checkoutSessionId:sessionId,paymentAttemptId:attemptId,
        sellerId,cancellationWindow:'24h',cancellationPolicyVersion:'{"cancellation":"24h"}',returnsPolicyVersion:'{"accepted":false,"conditions":[],"method":null,"window":null}'};
      expect(orders[0].cancellationWindow).toBe('24h');
      expect(orders[0].acceptedStandardSellerTerms).toEqual(expected);
      await expect(prisma.$executeRaw`UPDATE "Order" SET "acceptedStandardSellerTerms"=NULL WHERE "_id"=${orders[0].id}::uuid`).rejects.toThrow();
      await expect(prisma.$executeRaw`UPDATE "Order" SET "cancellationWindow"='none' WHERE "_id"=${orders[0].id}::uuid`).rejects.toThrow();
      await expect(prisma.$executeRaw`UPDATE "Order" SET "acceptedStandardSellerTerms"=${JSON.stringify({...expected,sellerId:ownerId})}::jsonb WHERE "_id"=${orders[0].id}::uuid`).rejects.toThrow();
      for(const bad of [{...expected,sellerId:ownerId},{...expected,cancellationPolicyVersion:'{"cancellation":"none"}'},
        {...expected,returnsPolicyVersion:'{}'},{...expected,foreignField:'unexpected'}]) {
        await expect(prisma.order.create({data:{id:randomUUID(),brandId:sellerId,buyerId,
          customerName:'fixture',items:[],totalAmount:97500,currency:'NGN',status:'PENDING',paymentStatus:'PAID',
          cancellationWindow:'24h',acceptedStandardSellerTerms:bad}})).rejects.toThrow();
      }
      const end=new Date(orders[0].createdAt.getTime()+24*60*60_000);
      expect(cancellableUntil(orders[0],new Date(end.getTime()-1))).toEqual(end);
      expect(cancellableUntil(orders[0],end)).toBeNull();
      const paid=await prisma.paymentAttempt.findUniqueOrThrow({where:{id:attemptId}});
      expect(paid.responseSnapshot).toMatchObject({providerVerificationAmount:providerEvidence.amount/100,
        providerVerificationFeesMinor:providerEvidence.fees,providerVerificationRequestedMinor:providerEvidence.requested_amount,
        providerVerificationCurrency:'NGN',providerVerificationTransactionId:providerId});
      const provider=new RefundProviderClient({PAYSTACK:'https://paystack.test'});
      const saved=process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
      try {
        delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
        expect(provider.chargedAmount(paid).amount.toNumber()).toBe(97500);
        process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES='TH-UC-other';
        expect(provider.chargedAmount(paid).amount.toNumber()).toBe(97500);
        process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES=reference;
        expect(provider.chargedAmount(paid).amount.toNumber()).toBe(providerEvidence.amount/100);
      } finally {if(saved===undefined)delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;else process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES=saved;}
    } else {
      expect(orders[0].acceptedStandardSellerTerms).toBeNull();
      await expect(prisma.$executeRaw`UPDATE "Order" SET "acceptedStandardSellerTerms"='{}'::jsonb WHERE "_id"=${orders[0].id}::uuid`).rejects.toThrow();
    }
    expect(Number(orders[0].totalAmount)).toBe(97500);
    expect(orders[0].deliveryPromise).toMatchObject({sellerId,methodId:'standard',rateMinor:250000});
    expect(await prisma.inventoryReservation.count({where:{checkoutSessionLineId:lineId,status:'COMMITTED'}})).toBe(1);
    expect((await prisma.productVariant.findUnique({where:{id:variantId}}))?.stock).toBe(4);
    expect(await prisma.escrowHold.count({where:{orderId:orders[0].id}})).toBe(1);
    expect(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:attemptId,disposition:'APPLIED'}})).toBe(1);
    expect(await prisma.paymentEvent.count({where:{paymentAttemptId:attemptId,type:'STANDARD_CAPTURE_EXPLICIT_RECOVERY_APPLIED'}})).toBe(1);
    expect(await prisma.ledgerTransaction.count({where:{idempotencyKey:`ledger:late-capture:${attemptId}:reconcile_reversal`}})).toBe(1);
    expect((await prisma.lateCaptureRecovery.findUnique({where:{paymentAttemptId:attemptId}}))?.status).toBe('RECONCILED_PAID');
    expect(await prisma.standardDeliveryCheckoutQuote.findUnique({where:{id:quoteId}})).toBeNull();
    expect(blockedNetwork).not.toHaveBeenCalled();
    if (pilotMode) {
      const permit=await prisma.standardDeliveryPilotPermit.findUniqueOrThrow({where:{id:pilotId!}});
      expect(permit.reference).toBe(reference);
      expect(await prisma.standardDeliveryPilotPermit.count({where:{shopperId:buyerId}})).toBe(1);
      expect(await prisma.adminAuditLog.count({where:{targetType:'StandardDeliveryPilotPermit',targetId:pilotId!}})).toBe(1);
    }
    if(pilot24h) {
      // Simulate later seller policy edit only inside the disposable fixture. Existing
      // shopper rights and immutable accepted evidence must not move.
      await prisma.storePolicy.update({where:{brandId:sellerId},data:{shippingRules:{orderSettings:{orderCancellationWindow:'none'}}}});
      const forbidden={verifyCapture:jest.fn(()=>{throw Error('provider verification forbidden');}),submit:jest.fn(()=>{throw Error('provider refund forbidden');})};
      const refunds=new StandardOrderRefundsService(prisma as never,escrow,finance,forbidden as never);
      const store=Object.assign(Object.create(StoreService.prototype),{prisma,standardOrderRefunds:refunds,
        getMyOrder:(actor:string,id:string)=>prisma.order.findFirst({where:{id,buyerId:actor}})}) as StoreService;
      await expect(store.cancelMyOrder(ownerId,orders[0].id)).rejects.toThrow('Order not found');
      await store.cancelMyOrder(buyerId,orders[0].id);
      await store.cancelMyOrder(buyerId,orders[0].id);
      const cancelled=await prisma.order.findUniqueOrThrow({where:{id:orders[0].id}});
      expect(cancelled.status).toBe('CANCELLED');expect(cancelled.cancellationWindow).toBe('24h');
      expect(cancelled.acceptedStandardSellerTerms).toEqual(orders[0].acceptedStandardSellerTerms);
      const refund=await prisma.standardOrderRefund.findUniqueOrThrow({where:{orderId:orders[0].id}});
      expect(Number(refund.amount)).toBe(97500);expect(refund.trigger).toBe('SHOPPER_CANCEL');
      expect(refund.status).toBe('REQUESTED');expect(refund.providerRefundId).toBeNull();
      expect(await prisma.standardOrderRefund.count({where:{orderId:orders[0].id}})).toBe(1);
      expect((await prisma.escrowHold.findUniqueOrThrow({where:{orderId:orders[0].id}})).status).toBe('REFUND_PENDING');
      expect(forbidden.verifyCapture).not.toHaveBeenCalled();expect(forbidden.submit).not.toHaveBeenCalled();
      expect(blockedNetwork).not.toHaveBeenCalled();
    }
  });
});
