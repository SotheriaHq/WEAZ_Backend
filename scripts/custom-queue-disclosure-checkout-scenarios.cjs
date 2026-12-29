const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { CustomOrderQueueService } = require('../src/custom-orders/queue/custom-order-queue.service');
const { PaymentService } = require('../src/payment/payment.service');
const { PaymentController } = require('../src/payment/payment.controller');
const { buildQueueDisclosureOffer, issueQueueDisclosure, assertQueueDisclosure, consumeQueueDisclosure } = require('../src/payment/custom-queue-disclosure');

module.exports = async ({ prisma, makeUser, record }) => {
  const [database] = await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_adaptive_test_[a-f0-9]{32}$/.test(database.name));
  const owner = await makeUser();
  const buyerId = randomUUID(), unrelated = randomUUID();
  for (const id of [buyerId, unrelated]) await prisma.user.create({data:{id,username:`queue-buyer-${id}`,
    email:`${id}@example.invalid`,type:'REGULAR',status:'ACTIVE',isEmailVerified:true}});
  await prisma.subscriptionTier.upsert({where:{key:'THREAD'},update:{},create:{
    key:'THREAD', name:'Thread', monthlyPriceNgn:10000,maxActive:2,maxInDelivery:2,queueJumpAllowed:false}});
  await prisma.brand.update({where:{id:owner.brandId},data:{verificationStatus:'APPROVED',activeOrderCapOverride:1}});
  const basis=await prisma.customFabricRuleBasis.create({data:{label:'Synthetic queue terms',brandId:owner.brandId}});
  const config=await prisma.customOrderConfiguration.create({data:{brandId:owner.brandId,sourceType:'DESIGN',
    sourceId:randomUUID(),title:'Synthetic queue terms',fabricRuleBasisId:basis.id,baseProductionCharge:1000,
    fabricCostPerYard:0,productionLeadDays:5,deliveryMinDays:1,deliveryMaxDays:2,deliveryScope:'NG',
    revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED'}});
  const version=await prisma.customOrderConfigurationVersion.create({data:{configurationId:config.id,version:1,
    snapshotJson:{},createdById:owner.actor.id}});
  const intent=await prisma.customOrderCheckoutIntent.create({data:{buyerId,configurationId:config.id,
    configurationVersionId:version.id,previewHash:randomUUID(),currency:'NGN',
    requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},
    buyerPriceSummaryJson:{grandTotal:1000,queueJumpFee:0,subtotal:1000,shippingFee:0,vatAmount:0},
    expiresAt:new Date(Date.now()+15*60*1000)}});
  const session=await prisma.customOrderCheckoutSession.create({data:{buyerId,checkoutIntentId:intent.id,resumeToken:randomUUID()}});
  const queue=new CustomOrderQueueService(prisma,{},{},{});
  const fx={getBaseCurrency:()=> 'NGN',quoteAndPersist:async ({amount})=>({convertedAmount:amount,
    snapshot:await prisma.exchangeRateSnapshot.create({data:{provider:'fixture',source:'PARITY',rate:1,
      baseCurrency:'NGN',quoteCurrency:'NGN',capturedAt:new Date(),createdById:buyerId}})})};
  const redis={set:async()=> 'OK',eval:async()=>1};
  const legal={getDocument:()=>({version:'fixture-payment-policy-v1'}),recordAcceptedDocuments:async()=>{}};
  const target=new PaymentService(prisma,fx,{},{},{},{getRedisClient:async()=>redis},undefined,legal,queue);
  const controller=new PaymentController(target,fx,{});
  const env={
    CUSTOM_QUEUE_DISCLOSURE_REQUIRED:'false',PAYMENTS_MODE:'mock',ALLOW_PAYMENT_SIMULATION:'true',
    PAYSTACK_DEPLOYMENT:'test',PAYSTACK_MERCHANT_ID:'fixture-queue-disclosure',
    PAYSTACK_SECRET_KEY:'sk_test_'+randomBytes(24).toString('hex'),PAYSTACK_EXECUTION_SUSPENDED:'false',
    PAYSTACK_INITIALIZE_ENABLED:'true',FRONTEND_PUBLIC_CHECKOUT_CALLBACK_URL:'https://example.invalid/bag/payment-return',
    STANDARD_DELIVERY_CHECKOUT_ENABLED:'false',
  };
  const cleared=['PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_SECRET_KEY',
    'PAYSTACK_HISTORICAL_MERCHANT_ID','PAYSTACK_CUSTOMER_FEE_POLICY'];
  const prior=Object.fromEntries([...Object.keys(env),...cleared].map(key=>[key,process.env[key]]));
  const originalFetch=global.fetch;
  global.fetch=async()=>{throw new Error('External transport forbidden in disposable queue disclosure fixture');};
  for(const key of cleared) delete process.env[key];
  Object.assign(process.env,env);
  let providerCalls=0;
  target.initializeGateway=async (_method,reference)=>{
    providerCalls++;
    return {gateway:'PAYSTACK',providerReference:reference,channel:'BANK_TRANSFER',status:'PENDING',
      authorizationUrl:'https://example.invalid/mock-checkout',nextAction:{type:'REDIRECT',url:'https://example.invalid/mock-checkout'},
      expiresAt:new Date(Date.now()+10*60*1000)};
  };
  const request=(key)=>({user:{id:buyerId},headers:{'idempotency-key':key},ip:'127.0.0.1'});
  const dto=(key,acceptance)=>({customerName:'Synthetic Buyer',email:`${buyerId}@example.invalid`,
    shippingAddress:{firstName:'Synthetic',lastName:'Buyer',street:'Fixture road',city:'Lagos',state:'Lagos',country:'Nigeria',phone:'08030000000'},
    contactInfo:{phone:'08030000000'},paymentMethod:'PAYSTACK',idempotencyKey:key,
    paymentData:{channel:'BANK_TRANSFER',consentAccepted:true,billingSameAsShipping:true,phone:'08030000000'},
    expectedTotalMinor:100000,expectedCurrency:'NGN',...(acceptance?{customQueueDisclosureAcceptance:acceptance}:{})});
  const quote=()=>controller.quoteUnified({shippingState:'Lagos'},request('quote'));
  const acceptance=(offer)=>({quoteId:offer.quoteId,version:offer.version,digest:offer.digest,accepted:true});
  const assertRequote=async(p)=>assert.rejects(p,e=>e.getResponse?.()?.code==='CUSTOM_QUEUE_DISCLOSURE_REQUOTE_REQUIRED');
  const assertCanonicalQuote=(result, expectedLines)=>{
    assert.equal(result.customQueueDisclosure.status,'AVAILABLE');
    assert.equal(result.customQueueDisclosure.terms.paidJumpOptional,true);
    assert.equal(result.customQueueDisclosure.terms.shopperCancellationProcessingFeeRefunded,false);
    assert.equal(result.customQueueDisclosure.terms.companyCausedPaymentRecoverySeparatePolicy,true);
    const items=result.items.filter(item=>item.lineType==='CUSTOM_ORDER');
    const facts=result.customQueueDisclosure.lines;
    assert.equal(items.length,expectedLines.length);
    assert.equal(facts.length,expectedLines.length);
    const factByLine=new Map(facts.map(fact=>[fact.lineId,fact]));
    for(const expected of expectedLines){
      const item=items.find(item=>item.lineId===expected.lineId), fact=factByLine.get(expected.lineId);
      assert(item && fact, 'Actual custom quote and disclosure must share one exact line ID');
      assert.equal(item.brandId,expected.brandId); assert.equal(fact.brandId,expected.brandId);
      assert.equal(item.brandName,fact.brandName);
      assert.equal(item.lineTotalMinor,expected.totalMinor); assert.equal(fact.lineTotalMinor,expected.totalMinor);
      assert.equal(Math.round(item.lineTotal*100),expected.totalMinor);
      assert.equal(item.queueJumpFeeMinor,0); assert.equal(fact.jumpFeeMinor,0);
      assert.equal(item.prioritySelected,false); assert.equal(fact.prioritySelected,false);
      assert.equal(fact.currency,result.currency);
      assert.equal(fact.advisory,expected.advisory);
      assert(!('intentDigest' in fact));
    }
  };
  try {
    const first=await quote();
    assert.equal(first.customQueueDisclosure.status,'AVAILABLE');
    assert.equal(first.customQueueDisclosure.required,false);
    assert.equal(first.payable,true);
    assert.equal(first.customQueueDisclosure.lines[0].advisory,'CAPACITY_AVAILABLE_NOW');
    assert.equal(first.customQueueDisclosure.lines[0].lineId,session.id);
    assertCanonicalQuote(first,[{lineId:session.id,brandId:owner.brandId,totalMinor:100000,advisory:'CAPACITY_AVAILABLE_NOW'}]);
    // Exercise the actual PaymentController/Service quote on two sellers and a
    // separately owned plus a mismatched session. All writes are disposable PG.
    const secondOwner=await makeUser();
    await prisma.brand.update({where:{id:secondOwner.brandId},data:{verificationStatus:'APPROVED',activeOrderCapOverride:0}});
    const secondBasis=await prisma.customFabricRuleBasis.create({data:{label:'Second synthetic queue',brandId:secondOwner.brandId}});
    const secondConfig=await prisma.customOrderConfiguration.create({data:{brandId:secondOwner.brandId,sourceType:'DESIGN',
      sourceId:randomUUID(),title:'Second synthetic queue',fabricRuleBasisId:secondBasis.id,baseProductionCharge:1500,
      fabricCostPerYard:0,productionLeadDays:5,deliveryMinDays:1,deliveryMaxDays:2,deliveryScope:'NG',
      revisionPolicy:'Fixture',returnPolicy:'Fixture',defectPolicy:'Fixture',fabricSourcingMode:'BRAND_SOURCED'}});
    const secondVersion=await prisma.customOrderConfigurationVersion.create({data:{configurationId:secondConfig.id,version:1,
      snapshotJson:{},createdById:secondOwner.actor.id}});
    const createTestSession=async(intentBuyer,sessionBuyer,amount)=>{
      const extraIntent=await prisma.customOrderCheckoutIntent.create({data:{buyerId:intentBuyer,configurationId:secondConfig.id,
        configurationVersionId:secondVersion.id,previewHash:randomUUID(),currency:'NGN',
        requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},
        buyerPriceSummaryJson:{grandTotal:amount,queueJumpFee:0,subtotal:amount,shippingFee:0,vatAmount:0},
        expiresAt:new Date(Date.now()+15*60*1000)}});
      const extraSession=await prisma.customOrderCheckoutSession.create({data:{buyerId:sessionBuyer,checkoutIntentId:extraIntent.id,resumeToken:randomUUID()}});
      return {intent:extraIntent,session:extraSession};
    };
    const second=await createTestSession(buyerId,buyerId,1500);
    const foreign=await createTestSession(unrelated,unrelated,2300);
    const mismatched=await createTestSession(unrelated,buyerId,3100);
    const twoSellers=await quote();
    assertCanonicalQuote(twoSellers,[
      {lineId:session.id,brandId:owner.brandId,totalMinor:100000,advisory:'CAPACITY_AVAILABLE_NOW'},
      {lineId:second.session.id,brandId:secondOwner.brandId,totalMinor:150000,advisory:'WAIT_EXPECTED'},
    ]);
    assert.equal(twoSellers.customSubtotal,2500);
    let sessionReads=0,configurationReads=0;
    const counted={
      customOrderCheckoutSession:{findMany:(args)=>{sessionReads++;return prisma.customOrderCheckoutSession.findMany(args);}},
      customOrderConfiguration:{findMany:(args)=>{configurationReads++;return prisma.customOrderConfiguration.findMany(args);}},
    };
    const scoped=await target.loadUnifiedCustomLineDrafts(buyerId,counted);
    assert.equal(scoped.lines.length,2);
    assert.equal(sessionReads,1); assert.equal(configurationReads,1);
    const foreignQuote=await controller.quoteUnified({shippingState:'Lagos'},{...request('foreign-quote'),user:{id:unrelated}});
    assertCanonicalQuote(foreignQuote,[{lineId:foreign.session.id,brandId:secondOwner.brandId,totalMinor:230000,advisory:'WAIT_EXPECTED'}]);
    assert.equal(providerCalls,0);
    await prisma.customOrderCheckoutSession.deleteMany({where:{id:{in:[second.session.id,foreign.session.id,mismatched.session.id]}}});
    await prisma.customOrderCheckoutIntent.deleteMany({where:{id:{in:[second.intent.id,foreign.intent.id,mismatched.intent.id]}}});
    record('actual quote preserves exact canonical per-seller brand/amount/priority and capacity, fences mismatched and foreign intents, and loads sessions/configurations in two batched reads');
    assert.equal(await target.preflightCustomQueueDisclosure(dto('old-client-compat'),buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000),null);
    const initialOffer = await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000,new Date(),new Date(Date.now()+60000));
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:2}});
    const sameClass = await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000,new Date(),new Date(Date.now()+60000));
    assert.equal(initialOffer.digest,sameClass.digest);
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:1}});
    const actualLine=(await target.loadUnifiedCustomLineDrafts(buyerId)).lines[0].disclosure;
    const multi=await buildQueueDisclosureOffer(prisma,queue,{
      buyerId,lines:[actualLine,{...actualLine,lineId:randomUUID(),intentId:randomUUID()}],
      currency:'NGN',totalMinor:200000,paymentPolicyVersion:'fixture-payment-policy-v1',
      now:new Date(),expiresAt:new Date(Date.now()+60000)});
    assert(multi.facts.every(fact=>fact.advisory==='WAIT_EXPECTED'));
    record('multiple custom lines never each claim the same last slot; harmless capacity movement preserves exact material digest');
    record('custom checkout advisory is available to new clients but existing clients remain compatible while enforcement is off');
    process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED='true';
    await assertRequote(controller.initializeUnified(dto('missing-ack'),request('missing-ack')));
    await assertRequote(controller.initializeUnified(dto('bad-digest',{...acceptance(first.customQueueDisclosure),digest:'f'.repeat(64)}),request('bad-digest')));
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:0}});
    await assertRequote(controller.initializeUnified(dto('changed-capacity',acceptance(first.customQueueDisclosure)),request('changed-capacity')));
    assert.equal(providerCalls,0);
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),0);
    const fresh=await quote();
    assert.equal(fresh.customQueueDisclosure.required,true);
    assert.equal(fresh.customQueueDisclosure.lines[0].advisory,'WAIT_EXPECTED');
    const accepted=acceptance(fresh.customQueueDisclosure);
    const offer=await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,(await target.loadUnifiedCustomLineDrafts(buyerId)).lines,
      'NGN',1000,new Date(),new Date(Date.now()+60000));
    await assertRequote(assertQueueDisclosure(prisma,{...offer,buyerId:unrelated},accepted,new Date()));
    record('actual unified initialization rejects missing, tampered, foreign and changed material queue disclosure before any provider attempt');
    const key='queue-accepted-'+randomUUID();
    const result=await controller.initializeUnified(dto(key,accepted),request(key));
    assert(result.checkoutSessionId);
    assert.equal(providerCalls,1);
    const createdAttempt=await prisma.paymentAttempt.findFirstOrThrow({where:{buyerId,checkoutSessionId:result.checkoutSessionId}});
    const audit=await prisma.paymentEvent.findMany({where:{type:'CUSTOM_QUEUE_DISCLOSURE_ACCEPTED',
      paymentAttemptId:createdAttempt.id}});
    assert.equal(audit.length,1);
    assert.equal(audit[0].payload.quoteId,accepted.quoteId);
    assert.equal(audit[0].payload.lines[0].advisory,'WAIT_EXPECTED');
    const nonce=await prisma.customQueueDisclosureQuote.findUniqueOrThrow({where:{id:accepted.quoteId}});
    assert.equal(nonce.checkoutSessionId,result.checkoutSessionId);
    const saved=await prisma.checkoutSession.findUniqueOrThrow({where:{id:result.checkoutSessionId}});
    assert.equal(saved.summaryJson.customQueueDisclosureVersion,accepted.version);
    assert.equal(saved.summaryJson.customQueueDisclosurePaymentPolicyVersion,'fixture-payment-policy-v1');
    assert.equal(saved.summaryJson.customQueueDisclosureDigest,accepted.digest);
    assert.equal(saved.summaryJson.customQueueDisclosureAcceptedAt,nonce.acceptedAt.toISOString());
    const replay=await controller.initializeUnified(dto(key,accepted),request(key));
    assert.equal(replay.checkoutSessionId,result.checkoutSessionId);
    assert.equal(providerCalls,1);
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),1);
    await assertRequote(assertQueueDisclosure(prisma,offer,accepted,new Date()));
    record('real disposable unified checkout records exactly one accepted quote and provider-mock attempt; exact idempotent replay creates no second charge');
  } finally {
    global.fetch=originalFetch;
    for(const [key,value] of Object.entries(prior)) { if(value===undefined) delete process.env[key]; else process.env[key]=value; }
  }
};
