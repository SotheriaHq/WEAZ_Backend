const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {Test}=require('@nestjs/testing');
const Redis=require('ioredis').default??require('ioredis');
const {buildRedisConnection}=require('../src/queue/queue.config');
const {PrismaService}=require('../src/prisma/prisma.service');
const {PrivateIsolatedCommerceBusinessModule}=require('../src/finance/isolated-commerce-private-business.module');
const {PrivateCheckoutLease,withDedicatedCheckoutRedisLease}=require('../src/finance/private-checkout-lease');
const {PrivateRestrictedCheckoutTransport}=require('../src/finance/isolated-restricted-checkout-transport');
const {PaymentService}=require('../src/payment/payment.service');
const {CustomOrdersService}=require('../src/custom-orders/custom-orders.service');
const {CustomOrderDisputeService}=require('../src/custom-orders/custom-order-dispute.service');
const {CustomOrderQueueService}=require('../src/custom-orders/queue/custom-order-queue.service');
const {CustomOrderSideEffectsService}=require('../src/custom-orders/custom-order-side-effects.service');
const {CustomOrderPricingService}=require('../src/custom-order-pricing/custom-order-pricing.service');
const {CustomOrderAccessService}=require('../src/custom-orders/custom-order-access.service');
const {BagValidationService}=require('../src/bagging/bag-validation.service');
const {LegalService}=require('../src/legal/legal.service');
const {FxRateService}=require('../src/payment/fx-rate.service');
const {LedgerService}=require('../src/finance/ledger.service');
const {NotificationsService}=require('../src/notifications/notifications.service');
const {WebhookEventsQueueService}=require('../src/queue/webhook-events.queue.service');
module.exports=async({prisma,config,makeUser,record})=>{
 const prev=process.env.ARU_ISOLATED_COMMERCE_RUNTIME;
 let module,connection,createdTier=false;
 const ownedPrisma=new PrismaService();
 try{
  process.env.ARU_ISOLATED_COMMERCE_RUNTIME='exact-commerce-api-v1';
  const transport=new PrivateRestrictedCheckoutTransport(async()=>{throw Error('Provider transport must never run in this fixture');});
  module=await Test.createTestingModule({imports:[PrivateIsolatedCommerceBusinessModule]})
    .overrideProvider(PrismaService).useValue(ownedPrisma)
    .overrideProvider(PrivateCheckoutLease).useValue({withLease:async()=>{throw Error('Separate actual Redis fixture only');}})
    .overrideProvider(PrivateRestrictedCheckoutTransport).useValue(transport).compile();
  assert(module.get(PaymentService) instanceof PaymentService);
  assert(module.get(CustomOrdersService) instanceof CustomOrdersService);
  assert(module.get(CustomOrderDisputeService) instanceof CustomOrderDisputeService);
  assert.throws(()=>module.get(NotificationsService));
  assert.throws(()=>module.get(WebhookEventsQueueService));
  await assert.rejects(()=>module.get(CustomOrderSideEffectsService).dispatchPendingNotifications(),/dispatch unavailable/);
  const buyer=await makeUser(),seller=await makeUser();
  await prisma.user.update({where:{id:buyer.actor.id},data:{type:'REGULAR'}});
  const tier=await prisma.subscriptionTier.findUnique({where:{key:'THREAD'}});
  if(!tier){await prisma.subscriptionTier.create({data:{key:'THREAD',name:'Synthetic disposable tier',monthlyPriceNgn:0,maxActive:1,maxInDelivery:1}});createdTier=true;}
  await prisma.brand.update({where:{id:seller.brandId},data:{verificationStatus:'APPROVED',customOrderIntakeBlockedAt:null}});
  const queue=module.get(CustomOrderQueueService);
  assert.equal((await queue.assertIntake(buyer.actor.id,seller.brandId)).intakeAllowed,true);
  await assert.rejects(()=>queue.assertIntake(seller.actor.id,seller.brandId));
  await prisma.brand.update({where:{id:seller.brandId},data:{customOrderIntakeBlockedAt:new Date()}});
  await assert.rejects(()=>queue.assertIntake(buyer.actor.id,seller.brandId));
  const access=module.get(CustomOrderAccessService);
  await access.assertBrandOrdersUpdate(seller.actor.id,seller.brandId);
  await assert.rejects(()=>access.assertBrandOrdersUpdate(buyer.actor.id,seller.brandId));
  const legal=module.get(LegalService);
  assert.throws(()=>legal.assertRequiredCurrentAcceptances([],['PAYMENT_POLICY']));
  const policy=legal.getDocument('PAYMENT_POLICY');
  await legal.recordAcceptedDocuments({userId:buyer.actor.id,acceptances:[{documentKey:'PAYMENT_POLICY',version:policy.version}],requiredKeys:['PAYMENT_POLICY'],source:'CHECKOUT',surface:'private-disposable-fixture'});
  const fx=module.get(FxRateService),quoted=await fx.quoteAndPersist({from:'NGN',to:'NGN',amount:100});
  assert.equal(quoted.snapshot.source,'PARITY');assert.equal(quoted.convertedAmount.toString(),'100');
  await assert.rejects(()=>fx.quoteAndPersist({from:'NGN',to:'USD',amount:100}),/NGN parity/);
  const pricing=module.get(CustomOrderPricingService);
  assert.equal(pricing.validateConfigurationRules([{priority:1,outputYards:2,isFallback:true,conditionsJson:{}}])[0].outputYards,2);
  assert.throws(()=>pricing.validateConfigurationRules([{priority:1,outputYards:0,isFallback:true,conditionsJson:{}}]));
  const bag=module.get(BagValidationService);
  assert.equal(bag.classifyDuplicateState({customOrders:[{paymentStatus:'PAID',status:'ACCEPTED'}]}).paidActive,true);
  const ledger=module.get(LedgerService);
  await assert.rejects(()=>prisma.$transaction(tx=>ledger.postTransaction(tx,{idempotencyKey:randomUUID(),type:'CUSTOM_ORDER_PAYMENT_RECEIVED',
    description:'Synthetic imbalance only',totalAmount:1,currency:'NGN',lines:[{direction:'DEBIT',amount:1}]})),/LEDGER_UNBALANCED/);
  const options=buildRedisConnection(config);
  assert(['localhost','127.0.0.1','::1'].includes(options.host??'127.0.0.1'),'Fixture Redis must be loopback');
  connection=new Redis({...options,lazyConnect:true,enableOfflineQueue:false,maxRetriesPerRequest:1});
  await connection.connect();
  const scope={pilotId:randomUUID(),buyerId:buyer.actor.id,providerStage:'CHECKOUT_WRITE'};
  const key='aru:isolated:checkout:'+scope.pilotId+':'+scope.buyerId;
  let release,ready;const started=new Promise(resolve=>ready=resolve),pending=new Promise(resolve=>release=resolve);
  const first=withDedicatedCheckoutRedisLease(connection,scope,buyer.actor.id,5000,async()=>{ready();await pending;return 'first';});
  await started;
  try{
    await assert.rejects(()=>withDedicatedCheckoutRedisLease(connection,scope,buyer.actor.id,5000,async()=>{throw Error('Duplicate work started');}));
    await assert.rejects(()=>withDedicatedCheckoutRedisLease(connection,scope,seller.actor.id,5000,async()=>{throw Error('Wrong scope started');}));
    await connection.set(key,'other-disposable-owner','PX',5000);
  }finally{release();}
  assert.equal(await first,'first');assert.equal(await connection.get(key),'other-disposable-owner');
  await connection.del(key);
  assert.equal(await withDedicatedCheckoutRedisLease(connection,scope,buyer.actor.id,5000,async()=> 'after-release'),'after-release');
  assert.equal(await connection.get(key),null);
  record('Private DI canonical business service compile, no external notification/webhook graph; actual disposable capacity/intake, legal, NGN FX, pricing, bag duplicate, access, ledger denial and real Redis single-owner lease');
 }finally{
  if(connection)connection.disconnect();
  if(module)await module.close();else await ownedPrisma.$disconnect();
  if(createdTier)await prisma.subscriptionTier.delete({where:{key:'THREAD'}}).catch(()=>undefined);
  if(prev===undefined)delete process.env.ARU_ISOLATED_COMMERCE_RUNTIME;else process.env.ARU_ISOLATED_COMMERCE_RUNTIME=prev;
 }
};
