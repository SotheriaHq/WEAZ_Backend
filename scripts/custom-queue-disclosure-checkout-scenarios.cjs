const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const Redis = require('ioredis');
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
  const fx={getBaseCurrency:()=> 'NGN',quoteAndPersist:async ({amount,actorId})=>({convertedAmount:amount,
    snapshot:await prisma.exchangeRateSnapshot.create({data:{provider:'fixture',source:'PARITY',rate:1,
      baseCurrency:'NGN',quoteCurrency:'NGN',capturedAt:new Date(),createdById:actorId}})})};
  const redisUrl=new URL(process.env.REDIS_URL || '');
  assert.equal(redisUrl.protocol,'redis:');
  assert(['localhost','127.0.0.1','[::1]'].includes(redisUrl.hostname));
  assert.equal(redisUrl.pathname,'/15');
  const redis=new Redis(redisUrl.toString(),{lazyConnect:true,maxRetriesPerRequest:1});
  await redis.connect();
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
  const dto=(key,acceptance,actor=buyerId)=>({customerName:'Synthetic Buyer',email:`${actor}@example.invalid`,
    shippingAddress:{firstName:'Synthetic',lastName:'Buyer',street:'Fixture road',city:'Lagos',state:'Lagos',country:'Nigeria',phone:'08030000000'},
    contactInfo:{phone:'08030000000'},paymentMethod:'PAYSTACK',idempotencyKey:key,
    paymentData:{channel:'BANK_TRANSFER',consentAccepted:true,billingSameAsShipping:true,phone:'08030000000'},
    expectedTotalMinor:100000,expectedCurrency:'NGN',...(acceptance?{customQueueDisclosureAcceptance:acceptance}:{})});
  const versionKey='CUSTOM_QUEUE_WAIT_V1';
  const destination={street:'Fixture road',city:'Lagos',state:'Lagos',country:'Nigeria'};
  const contextDigest=target.customQueueContextDigest([],destination,'Lagos','NGN',0,0,1000,null);
  assert.match(contextDigest,/^[a-f0-9]{64}$/);
  const quote=(modern=true,actor=buyerId,dest=modern?destination:undefined)=>controller.quoteUnified({shippingState:'Lagos',...(modern?{customQueueDisclosureVersion:versionKey}:{}),...(dest?{customQueueDisclosureDestination:dest}:{})},{...request('quote'),user:{id:actor}});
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
    const legacyAbsent=await quote(false);
    assert(!Object.hasOwn(legacyAbsent,'customQueueDisclosure'));
    assert.equal(legacyAbsent.payable,true);
    assert.equal(await target.preflightCustomQueueDisclosure(dto('old-client-compat'),buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000,contextDigest),null);
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:intent.id}})).queueDisclosureVersion,null);
    const beforeModernLines=(await target.loadUnifiedCustomLineDrafts(buyerId)).lines;
    const first=await quote();
    assert.equal(first.customQueueDisclosure.status,'AVAILABLE');
    assert.equal(first.customQueueDisclosure.required,false);
    assert.equal(first.payable,true);
    assert.equal(first.customQueueDisclosure.lines[0].advisory,'CAPACITY_AVAILABLE_NOW');
    assert.equal(first.customQueueDisclosure.lines[0].lineId,session.id);
    assertCanonicalQuote(first,[{lineId:session.id,brandId:owner.brandId,totalMinor:100000,advisory:'CAPACITY_AVAILABLE_NOW'}]);
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:intent.id}})).queueDisclosureVersion,versionKey);
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:session.id}})).queueDisclosureVersion,versionKey);
    assert.equal((await quote(false,buyerId,destination)).customQueueDisclosure.status,'AVAILABLE');
    const missingDestination=await quote(true,buyerId,null);
    assert.equal(missingDestination.customQueueDisclosure.status,'UNAVAILABLE');
    assert.equal(missingDestination.payable,false);
    const changedAddressDto=dto('changed-address',acceptance(first.customQueueDisclosure));
    changedAddressDto.shippingAddress={...changedAddressDto.shippingAddress,street:'Different road, same state'};
    await assertRequote(controller.initializeUnified(changedAddressDto,request('changed-address')));
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),0);assert.equal(providerCalls,0);
    await assertRequote(prisma.$transaction(tx=>target.lockAndValidateCustomQueueDisclosure(tx,dto('stale-legacy-read'),buyerId,beforeModernLines,'NGN',1000,contextDigest)));
    // Same bag session retains its marker across a changed intent association.
    const replacementIntent=await prisma.customOrderCheckoutIntent.create({data:{buyerId,configurationId:config.id,configurationVersionId:version.id,previewHash:randomUUID(),currency:'NGN',requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},buyerPriceSummaryJson:{grandTotal:1000,queueJumpFee:0,subtotal:1000,shippingFee:0,vatAmount:0},expiresAt:new Date(Date.now()+15*60*1000)}});
    await prisma.customOrderCheckoutSession.update({where:{id:session.id},data:{checkoutIntentId:replacementIntent.id}});
    await assertRequote(controller.initializeUnified(dto('relocked-missing'),request('relocked-missing')));
    assert.equal((await quote(false,buyerId,destination)).customQueueDisclosure.status,'AVAILABLE');
    await prisma.customOrderCheckoutSession.update({where:{id:session.id},data:{checkoutIntentId:intent.id}});
    await prisma.customOrderCheckoutIntent.delete({where:{id:replacementIntent.id}});
    await assertRequote(controller.initializeUnified(dto('off-missing-ack'),request('off-missing-ack')));
    await assertRequote(controller.initializeUnified(dto('off-tampered',{...acceptance(first.customQueueDisclosure),digest:'f'.repeat(64)}),request('off-tampered')));
    assert.equal(providerCalls,0);
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),0);
    record('off: genuinely absent untouched legacy quote remains compatible; modern AVAILABLE marks exact buyer intent and session, omitted capability or acceptance cannot downgrade it');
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
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:foreign.intent.id}})).queueDisclosureVersion,null);
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:mismatched.intent.id}})).queueDisclosureVersion,null);
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:mismatched.session.id}})).queueDisclosureVersion,null);
    let sessionReads=0,configurationReads=0;
    const counted={
      customOrderCheckoutSession:{findMany:(args)=>{sessionReads++;return prisma.customOrderCheckoutSession.findMany(args);}},
      customOrderConfiguration:{findMany:(args)=>{configurationReads++;return prisma.customOrderConfiguration.findMany(args);}},
    };
    const scoped=await target.loadUnifiedCustomLineDrafts(buyerId,counted);
    assert.equal(scoped.lines.length,2);
    assert.equal(sessionReads,1); assert.equal(configurationReads,1);
    // First-ever modern issue can be unavailable before a destination exists.
    // This still marks only the exact owned intent/session and stays nonpayable
    // even if the next legacy-shaped request omits capability and consent.
    const foreignUnavailable=await quote(true,unrelated,null);
    assert.equal(foreignUnavailable.customQueueDisclosure.status,'UNAVAILABLE');
    assert.equal(foreignUnavailable.payable,false);
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:foreign.intent.id}})).queueDisclosureVersion,versionKey);
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:foreign.session.id}})).queueDisclosureVersion,versionKey);
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:mismatched.session.id}})).queueDisclosureVersion,null);
    assert.equal((await quote(false,unrelated)).customQueueDisclosure.status,'UNAVAILABLE');
    const noConsentForeignKey='first-unavailable-missing';
    await assertRequote(controller.initializeUnified({...dto(noConsentForeignKey,undefined,unrelated),expectedTotalMinor:230000},{...request(noConsentForeignKey),user:{id:unrelated}}));
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId:unrelated}}),0);
    assert.equal(providerCalls,0);
    record('off: first-ever modern UNAVAILABLE persists exact actor-owned marker; omitted followup capability and consent remain blocked without provider');
    // Unsupported marker conflict must fail closed, without overwriting either.
    await prisma.customOrderCheckoutIntent.update({where:{id:foreign.intent.id},data:{queueDisclosureVersion:'FUTURE_FIXTURE_VERSION'}});
    const unsupported=await quote(true,unrelated);
    assert.equal(unsupported.customQueueDisclosure.status,'UNAVAILABLE');
    assert.equal(unsupported.payable,false);
    assert.equal((await prisma.customOrderCheckoutIntent.findUniqueOrThrow({where:{id:foreign.intent.id}})).queueDisclosureVersion,'FUTURE_FIXTURE_VERSION');
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:foreign.session.id}})).queueDisclosureVersion,versionKey);
    await assertRequote(controller.initializeUnified({...dto('unsupported-marker',acceptance(first.customQueueDisclosure),unrelated),expectedTotalMinor:230000},{...request('unsupported-marker'),user:{id:unrelated}}));
    assert.equal(providerCalls,0);assert.equal(await prisma.paymentAttempt.count({where:{buyerId:unrelated}}),0);
    await prisma.customOrderCheckoutIntent.update({where:{id:foreign.intent.id},data:{queueDisclosureVersion:versionKey}});
    const foreignQuote=await quote(true,unrelated);
    assertCanonicalQuote(foreignQuote,[{lineId:foreign.session.id,brandId:secondOwner.brandId,totalMinor:230000,advisory:'WAIT_EXPECTED'}]);
    assert.equal(providerCalls,0);
    await prisma.customOrderCheckoutSession.deleteMany({where:{id:{in:[second.session.id,foreign.session.id,mismatched.session.id]}}});
    await prisma.customOrderCheckoutIntent.deleteMany({where:{id:{in:[second.intent.id,foreign.intent.id,mismatched.intent.id]}}});
    record('actual quote preserves exact canonical per-seller brand/amount/priority and capacity, fences mismatched and foreign intents, and loads sessions/configurations in two batched reads');
    const initialOffer = await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000,new Date(),new Date(Date.now()+60000),contextDigest);
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:2}});
    const sameClass = await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,
      (await target.loadUnifiedCustomLineDrafts(buyerId)).lines,'NGN',1000,new Date(),new Date(Date.now()+60000),contextDigest);
    assert.equal(initialOffer.digest,sameClass.digest);
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:1}});
    const actualLine=(await target.loadUnifiedCustomLineDrafts(buyerId)).lines[0].disclosure;
    const multi=await buildQueueDisclosureOffer(prisma,queue,{
      buyerId,lines:[actualLine,{...actualLine,lineId:randomUUID(),intentId:randomUUID()}],
      currency:'NGN',totalMinor:200000,paymentPolicyVersion:'fixture-payment-policy-v1',contextDigest:target.customQueueContextDigest([],destination,'Lagos','NGN',0,0,2000,null),
      now:new Date(),expiresAt:new Date(Date.now()+60000)});
    assert(multi.facts.every(fact=>fact.advisory==='WAIT_EXPECTED'));
    record('multiple custom lines never each claim the same last slot; harmless capacity movement preserves exact material digest');
    await prisma.brand.update({where:{id:owner.brandId},data:{isStoreOpen:true}});
    const standardIds=[randomUUID(),randomUUID()];
    for(const id of standardIds) await prisma.product.create({data:{id,brandId:owner.brandId,name:'Synthetic same-price product',price:1000,currency:'NGN',isActive:true,publicationStatus:'PUBLISHED',standardCheckoutEnabled:true,trackInventory:true,allowBackorders:false,totalStock:5,sizes:[],colors:[]}});
    const cartId=randomUUID();await prisma.cartItem.create({data:{id:cartId,userId:buyerId,productId:standardIds[0],quantity:1}});
    const mixed=await quote();assert.equal(mixed.customQueueDisclosure.status,'AVAILABLE');assert.equal(mixed.items.filter(x=>x.lineType==='STANDARD_ITEM').length,1);
    await prisma.cartItem.update({where:{id:cartId},data:{productId:standardIds[1]}});
    const swapped=await quote();assert.equal(swapped.grandTotalMinor,mixed.grandTotalMinor);assert.notEqual(swapped.customQueueDisclosure.digest,mixed.customQueueDisclosure.digest);
    await assertRequote(controller.initializeUnified({...dto('same-total-swap',acceptance(mixed.customQueueDisclosure)),expectedTotalMinor:mixed.grandTotalMinor},request('same-total-swap')));
    assert.equal(providerCalls,0);assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),0);
    assert.deepEqual((await prisma.product.findMany({where:{id:{in:standardIds}},select:{totalStock:true}})).map(row=>row.totalStock),[5,5]);
    await prisma.cartItem.delete({where:{id:cartId}});
    record('same-state changed destination and same-total authoritative standard basket swap require new custom queue consent; no payment attempt or stock reservation');
    // Modern unavailable under default-off remains explicit and blocks a fresh attempt.
    await prisma.customOrderCheckoutIntent.update({where:{id:intent.id},data:{requestSnapshotJson:{queueJumpSelected:true,rushSelected:false},buyerPriceSummaryJson:{grandTotal:1200,queueJumpFee:200,subtotal:1000,shippingFee:0,vatAmount:0}}});
    const unavailable=await quote();
    assert.equal(unavailable.customQueueDisclosure.status,'UNAVAILABLE');
    assert.equal(unavailable.customQueueDisclosure.required,false);
    assert.equal(unavailable.payable,false);
    await assertRequote(controller.initializeUnified({...dto('off-unavailable'),expectedTotalMinor:120000},request('off-unavailable')));
    assert.equal(providerCalls,0);
    await prisma.customOrderCheckoutIntent.update({where:{id:intent.id},data:{requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},buyerPriceSummaryJson:{grandTotal:1000,queueJumpFee:0,subtotal:1000,shippingFee:0,vatAmount:0}}});
    record('off: unavailable priority advisory is explicit and fails closed; no attempt/provider');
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
    const expiredAcceptance=acceptance(fresh.customQueueDisclosure);
    await prisma.customQueueDisclosureQuote.update({where:{id:expiredAcceptance.quoteId},data:{expiresAt:new Date(Date.now()-1000)}});
    await assertRequote(controller.initializeUnified(dto('expired-nonce',expiredAcceptance),request('expired-nonce')));
    const accepted=acceptance((await quote()).customQueueDisclosure);
    await assertRequote(controller.initializeUnified(dto('foreign-nonce',acceptance(foreignQuote.customQueueDisclosure)),request('foreign-nonce')));
    const offer=await target.buildCurrentCustomQueueDisclosure(prisma,buyerId,(await target.loadUnifiedCustomLineDrafts(buyerId)).lines,
      'NGN',1000,new Date(),new Date(Date.now()+60000),contextDigest);
    await assertRequote(assertQueueDisclosure(prisma,{...offer,buyerId:unrelated},accepted,new Date()));
    record('actual unified initialization rejects missing, tampered, expired, foreign and changed material queue disclosure before any provider attempt');
    const rolledBackId=randomUUID();
    await assert.rejects(prisma.$transaction(async tx=>{ await consumeQueueDisclosure(tx,offer,accepted,rolledBackId,new Date());throw new Error('fixture rollback'); }),/fixture rollback/);
    const afterRollback=await prisma.customQueueDisclosureQuote.findUniqueOrThrow({where:{id:accepted.quoteId}});
    assert.equal(afterRollback.acceptedAt,null);assert.equal(afterRollback.checkoutSessionId,null);
    process.env.CUSTOM_QUEUE_DISCLOSURE_REQUIRED='false';
    const key='queue-accepted-'+randomUUID();
    const competingKey='queue-competing-'+randomUUID();
    const competing=await Promise.allSettled([controller.initializeUnified(dto(key,accepted),request(key)),controller.initializeUnified(dto(competingKey,accepted),request(competingKey))]);
    const winnerIndex=competing.findIndex(r=>r.status==='fulfilled'&&r.value.reused===false);
    assert(winnerIndex>=0);
    assert.equal(competing.filter(r=>r.status==='fulfilled'&&r.value.reused===false).length,1);
    for(const outcome of competing) if(outcome.status==='fulfilled'&&outcome.value.reused===true) assert(!Object.hasOwn(outcome.value,'authorizationUrl'));
    const result=competing[winnerIndex].value;
    const replayKey=winnerIndex===0?key:competingKey;
    assert(result.checkoutSessionId);
    assert.equal(result.reused,false);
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
    const replay=await controller.initializeUnified(dto(replayKey,accepted),request(replayKey));
    assert.equal(replay.checkoutSessionId,result.checkoutSessionId);
    assert.equal(replay.reused,true);
    assert.equal(replay.nextAction.type,'PENDING_CONFIRMATION');
    for (const field of ['authorizationUrl','providerAccessCode','bankAccount','callbackUrl']) assert(!Object.hasOwn(replay,field));
    const previousExpiry=createdAttempt.expiresAt;
    const beforeExpiryReplayEvents=await prisma.paymentEvent.count({where:{paymentAttemptId:createdAttempt.id}});
    await prisma.paymentAttempt.update({where:{id:createdAttempt.id},data:{expiresAt:new Date(Date.now()-1000)}});
    const expiredReplay=await controller.initializeUnified(dto(replayKey,accepted),request(replayKey));
    assert.equal(expiredReplay.reused,true);assert.equal(expiredReplay.reference,result.reference);
    assert.equal(expiredReplay.status,createdAttempt.status);assert(!Object.hasOwn(expiredReplay,'authorizationUrl'));
    assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:createdAttempt.id}}),beforeExpiryReplayEvents);
    assert.equal(providerCalls,1);
    await prisma.paymentAttempt.update({where:{id:createdAttempt.id},data:{expiresAt:previousExpiry}});
    const matchingActiveKey='matching-active-'+randomUUID();
    const matchingActive=await controller.initializeUnified(dto(matchingActiveKey,accepted),request(matchingActiveKey));
    assert.equal(matchingActive.reused,true);assert.equal(matchingActive.reference,result.reference);
    assert.equal(matchingActive.checkoutSessionId,result.checkoutSessionId);
    assert.equal(matchingActive.nextAction.type,'PENDING_CONFIRMATION');
    for(const field of ['authorizationUrl','providerAccessCode','bankAccount','callbackUrl']) assert(!Object.hasOwn(matchingActive,field));
    assert.equal(providerCalls,1);
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId}}),1);
    await assertRequote(assertQueueDisclosure(prisma,offer,accepted,new Date()));
    await assertRequote(controller.initializeUnified(dto(replayKey),request(replayKey)));
    await assertRequote(controller.initializeUnified(dto('different-key-missing'),request('different-key-missing')));
    record('real disposable PG and Redis checkout records exactly one accepted quote and provider-mock attempt; rollback, competing requests, exact replay and downgrade denial prove no second charge');
    // Independent never-modern actor, real legacy initialize while flag OFF.
    const oldIntent=await prisma.customOrderCheckoutIntent.create({data:{buyerId:unrelated,configurationId:config.id,configurationVersionId:version.id,previewHash:randomUUID(),currency:'NGN',requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},buyerPriceSummaryJson:{grandTotal:1000,queueJumpFee:0,subtotal:1000,shippingFee:0,vatAmount:0},expiresAt:new Date(Date.now()+15*60*1000)}});
    await prisma.customOrderCheckoutSession.create({data:{buyerId:unrelated,checkoutIntentId:oldIntent.id,resumeToken:randomUUID()}});
    assert(!Object.hasOwn(await quote(false,unrelated),'customQueueDisclosure'));
    const oldKey='legacy-'+randomUUID(); const oldReq=k=>({...request(k),user:{id:unrelated}});
    const legacy=await controller.initializeUnified(dto(oldKey,undefined,unrelated),oldReq(oldKey));
    assert(legacy.checkoutSessionId);assert.equal(legacy.reused,false);assert.equal(providerCalls,2);
    assert.equal((await quote(true,unrelated)).customQueueDisclosure.status,'AVAILABLE');
    const legacyReplay=await controller.initializeUnified(dto(oldKey,undefined,unrelated),oldReq(oldKey));
    assert.equal(legacyReplay.checkoutSessionId,legacy.checkoutSessionId);assert.equal(legacyReplay.reused,true);
    assert.equal(legacyReplay.nextAction.type,'PENDING_CONFIRMATION');
    assert(!Object.hasOwn(legacyReplay,'authorizationUrl'));assert.equal(providerCalls,2);
    await assertRequote(controller.initializeUnified(dto('legacy-different-key',undefined,unrelated),oldReq('legacy-different-key')));
    assert.equal(await prisma.paymentAttempt.count({where:{buyerId:unrelated}}),1);assert.equal(providerCalls,2);
    record('off: never-modern legacy initializes only once; already admitted exact replay remains status-only after later modern offer; a fresh key cannot omit consent');
    // Independent mixed checkout: available capacity still needs modern acknowledgement while flag OFF.
    const immediateBuyer=randomUUID();
    await prisma.user.create({data:{id:immediateBuyer,username:`queue-buyer-${immediateBuyer}`,email:`${immediateBuyer}@example.invalid`,type:'REGULAR',status:'ACTIVE',isEmailVerified:true}});
    await prisma.brand.update({where:{id:owner.brandId},data:{activeOrderCapOverride:1}});
    const immediateIntent=await prisma.customOrderCheckoutIntent.create({data:{buyerId:immediateBuyer,configurationId:config.id,configurationVersionId:version.id,previewHash:randomUUID(),currency:'NGN',requestSnapshotJson:{queueJumpSelected:false,rushSelected:false},buyerPriceSummaryJson:{grandTotal:1000,queueJumpFee:0,subtotal:1000,shippingFee:0,vatAmount:0},expiresAt:new Date(Date.now()+15*60*1000)}});
    const immediateSession=await prisma.customOrderCheckoutSession.create({data:{buyerId:immediateBuyer,checkoutIntentId:immediateIntent.id,resumeToken:randomUUID()}});
    const immediateCartId=randomUUID();
    await prisma.cartItem.create({data:{id:immediateCartId,userId:immediateBuyer,productId:standardIds[0],quantity:1}});
    const immediateQuote=await quote(true,immediateBuyer);
    assert.equal(immediateQuote.payable,true);assert.equal(immediateQuote.customQueueDisclosure.required,false);
    assertCanonicalQuote(immediateQuote,[{lineId:immediateSession.id,brandId:owner.brandId,totalMinor:100000,advisory:'CAPACITY_AVAILABLE_NOW'}]);
    const std=immediateQuote.items.filter(x=>x.lineType==='STANDARD_ITEM');
    assert.equal(std.length,1);assert.equal(std[0].lineId,immediateCartId);assert.equal(std[0].productId,standardIds[0]);
    assert.equal(std[0].lineTotal,1000);assert.equal(immediateQuote.standardSubtotal,1000);assert.equal(immediateQuote.customSubtotal,1000);
    assert.equal(immediateQuote.grandTotalMinor,Math.round((2000+immediateQuote.shippingCost-immediateQuote.discountAmount)*100));
    const immediateReq=key=>({...request(key),user:{id:immediateBuyer}});
    const immediateDto=(key,ack)=>({...dto(key,ack,immediateBuyer),expectedTotalMinor:immediateQuote.grandTotalMinor});
    const beforeStock=(await prisma.product.findUniqueOrThrow({where:{id:standardIds[0]}})).totalStock;assert.equal(beforeStock,5);
    await assertRequote(controller.initializeUnified(immediateDto('immediate-missing',undefined),immediateReq('immediate-missing')));
    assert.equal(providerCalls,2);assert.equal(await prisma.paymentAttempt.count({where:{buyerId:immediateBuyer}}),0);
    assert.equal((await prisma.product.findUniqueOrThrow({where:{id:standardIds[0]}})).totalStock,beforeStock);
    const immediateAck=acceptance(immediateQuote.customQueueDisclosure), immediateKey='immediate-mixed-'+randomUUID();
    const immediate=await controller.initializeUnified(immediateDto(immediateKey,immediateAck),immediateReq(immediateKey));
    assert.equal(immediate.reused,false);assert(immediate.checkoutSessionId);assert.equal(providerCalls,3);
    const immAttempt=await prisma.paymentAttempt.findFirstOrThrow({where:{buyerId:immediateBuyer,checkoutSessionId:immediate.checkoutSessionId}});
    const immEvents=await prisma.paymentEvent.findMany({where:{paymentAttemptId:immAttempt.id,type:'CUSTOM_QUEUE_DISCLOSURE_ACCEPTED'}});
    assert.equal(immEvents.length,1);assert.equal(immEvents[0].payload.totalMinor,immediateQuote.grandTotalMinor);
    assert.equal(immEvents[0].payload.lines[0].advisory,'CAPACITY_AVAILABLE_NOW');assert.equal(immEvents[0].payload.quoteId,immediateAck.quoteId);
    const immNonce=await prisma.customQueueDisclosureQuote.findUniqueOrThrow({where:{id:immediateAck.quoteId}});
    assert.equal(immNonce.checkoutSessionId,immediate.checkoutSessionId);assert(immNonce.acceptedAt);
    const reservations=await prisma.inventoryReservation.findMany({where:{checkoutSessionId:immediate.checkoutSessionId,productId:standardIds[0]}});
    assert.equal(reservations.length,1);assert.equal(reservations[0].quantity,1);assert.equal(reservations[0].status,'RESERVED');
    assert.equal((await prisma.product.findUniqueOrThrow({where:{id:standardIds[0]}})).totalStock,beforeStock-1);
    const immReplay=await controller.initializeUnified(immediateDto(immediateKey,immediateAck),immediateReq(immediateKey));
    assert.equal(immReplay.reused,true);assert.equal(immReplay.reference,immediate.reference);assert.equal(immReplay.nextAction.type,'PENDING_CONFIRMATION');
    for(const field of ['authorizationUrl','providerAccessCode','bankAccount','callbackUrl']) assert(!Object.hasOwn(immReplay,field));
    assert.equal(providerCalls,3);assert.equal(await prisma.paymentAttempt.count({where:{buyerId:immediateBuyer}}),1);
    assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:immAttempt.id,type:'CUSTOM_QUEUE_DISCLOSURE_ACCEPTED'}}),1);
    assert.equal(await prisma.inventoryReservation.count({where:{checkoutSessionId:immediate.checkoutSessionId,productId:standardIds[0]}}),1);
    assert.equal((await prisma.product.findUniqueOrThrow({where:{id:standardIds[0]}})).totalStock,beforeStock-1);
    assert.equal(await prisma.customOrder.count({where:{checkoutIntentId:immediateIntent.id}}),0);
    record('off: mixed immediate capacity requires consent, one mock admission/immutable evidence and one inventory reservation; exact replay status-only, no duplicate/provider');
  } finally {
    await redis.quit();
    global.fetch=originalFetch;
    for(const [key,value] of Object.entries(prior)) { if(value===undefined) delete process.env[key]; else process.env[key]=value; }
  }
};
