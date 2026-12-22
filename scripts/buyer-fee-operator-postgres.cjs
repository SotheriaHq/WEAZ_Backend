const assert = require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {createServer}=require('node:http');
const {PaymentService}=require('../src/payment/payment.service');
const {FxRateService}=require('../src/payment/fx-rate.service');
const {LedgerService}=require('../src/finance/ledger.service');
const {NotificationsService}=require('../src/notifications/notifications.service');
const {PushNotificationsService}=require('../src/notifications/push-notifications.service');
const {PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY}=require('../src/payment/paystack-customer-fee');

module.exports=async({prisma,sync,buyerId,brandId})=>{
  const [db]=await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_ledger_race_[a-f0-9]{32}$/.test(db.name));
  const fixtures=new Map();
  let providerReads=0;
  const fixtureSecret='sk_test_'+'f'.repeat(40);
  const server=createServer((req,res)=>{
    const match=/^\/transaction\/verify\/([^/]+)$/.exec(req.url||'');
    if(req.method!=='GET'||!match||req.headers.authorization!==`Bearer ${fixtureSecret}`){res.writeHead(403).end();return;}
    providerReads++;
    const data=fixtures.get(decodeURIComponent(match[1]));
    res.writeHead(data?200:404,{'content-type':'application/json'});
    res.end(JSON.stringify(data?{status:true,data}:{status:false,message:'Not found'}));
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const keys=['PAYSTACK_DEPLOYMENT','PAYSTACK_MERCHANT_ID','PAYSTACK_SECRET_KEY','PAYSTACK_SECRET','PAYSTACK_SECRET_API','PAYSTACK_TEST_SECRET_API','PAYSTACK_HISTORICAL_MERCHANT_ID','PAYSTACK_HISTORICAL_SECRET_KEY','PAYSTACK_CUSTOMER_FEE_POLICY','PAYSTACK_CUSTOMER_FEE_MERCHANT_ID'];
  const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  for(const key of keys) delete process.env[key];
  Object.assign(process.env,{PAYSTACK_DEPLOYMENT:'test',PAYSTACK_MERCHANT_ID:'fixture-buyer-fee',PAYSTACK_SECRET_KEY:fixtureSecret,PAYSTACK_CUSTOMER_FEE_POLICY:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,PAYSTACK_CUSTOMER_FEE_MERCHANT_ID:'fixture-buyer-fee'});
  try{
    const actorId=randomUUID();
    await prisma.user.create({data:{id:actorId,username:actorId,email:`${actorId}@example.invalid`,role:'SuperAdmin'}});
    const registry={getConfig:()=>undefined};
    const notifications=new NotificationsService(prisma,{}, {del:async()=>{}},registry,{getAppName:()=> 'ARU',send:async()=>{}},{},new PushNotificationsService(prisma,registry),{publishOrEmit:async()=>true});
    const payments=new PaymentService(prisma,new FxRateService(prisma),sync,{},notifications,{},undefined,undefined,undefined,undefined,undefined,undefined,`http://127.0.0.1:${server.address().port}`,undefined,undefined,undefined,new LedgerService(prisma));
    const productId=randomUUID();
    await prisma.product.create({data:{id:productId,brandId,name:'Disposable fee reconciliation fixture',price:95000,publicationStatus:'PUBLISHED',trackInventory:true,totalStock:10}});
    async function createFixture({expired=false,missingProof=false,drift=false,stockMissing=false,transactionId=randomUUID()}={}){
      const future=new Date(Date.now()+(expired?-60000:3600000));
      const reference=`fixture-buyer-fee-${randomUUID()}`;
      const session=await prisma.checkoutSession.create({data:{buyerId,idempotencyKey:reference,paymentMethod:'PAYSTACK',status:'PAYMENT_PROCESSING',expiresAt:future,subtotal:95000,shippingCost:2500,grandTotal:97500,currency:'NGN',customerName:'Fee fixture',shippingAddressJson:{state:drift?'ABUJA':'LAGOS'},contactInfoJson:{customerName:'Fee fixture'}}});
      const line=await prisma.checkoutSessionLine.create({data:{checkoutSessionId:session.id,lineType:'STANDARD_ITEM',brandId,productId,quantity:1,unitPrice:95000,lineTotal:95000,currency:'NGN',itemSnapshotJson:{name:'Disposable fee reconciliation fixture',sizingMode:'NONE'}}});
      if(!stockMissing)await prisma.inventoryReservation.create({data:{checkoutSessionId:session.id,checkoutSessionLineId:line.id,productId,quantity:1,expiresAt:future}});
      const attempt=await prisma.paymentAttempt.create({data:{buyerId,subjectType:'UNIFIED_CHECKOUT',checkoutSessionId:session.id,provider:'PAYSTACK',providerMode:'test',paystackMerchantId:'fixture-buyer-fee',paystackEnvironment:'test',paymentMethod:'PAYSTACK',reference,status:'PROCESSING',amount:97500,currency:'NGN',settlementCurrency:'NGN',settlementAmount:97500,orderIds:[],expiresAt:future,responseSnapshot:{providerEvidenceReview:{outcome:'DISCREPANCY',reasons:['OVERPAID']},recoveryAction:'PAYMENT_UNDER_REVIEW'}}});
      fixtures.set(reference,{id:transactionId,domain:'test',status:'success',reference,currency:'NGN',amount:9908630,...(!missingProof?{requested_amount:9750000,fees:158630}:{}),channel:'bank_transfer',paid_at:new Date().toISOString()});
      return {reference,session,line,attempt,approval:{expectedReference:reference,expectedTransactionId:transactionId,expectedGrossMinor:9908630,expectedFeeMinor:158630,reason:'Disposable operator fixture'}};
    }
    const untouched=async f=>{
      assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({where:{id:f.attempt.id}})).status,'PROCESSING');
      assert.equal(await prisma.order.count({where:{paymentReference:f.reference}}),0);
      assert.equal(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:f.attempt.id}}),0);
      assert.equal(await prisma.ledgerTransaction.count({where:{referenceId:f.attempt.id}}),0);
      assert.equal(await prisma.financialDocument.count({where:{paymentAttemptId:f.attempt.id}}),0);
      assert.equal(await prisma.adminAuditLog.count({where:{targetId:f.attempt.id}}),0);
    };
    const valid=await createFixture();
    const preview=await payments.previewLegacyBuyerFeeReconciliation(valid.reference);
    assert.equal(preview.recommendedAction,'RECONCILE_ORIGINAL_ORDER');
    assert.equal(preview.feeProof.outcome,'PROVEN');
    await untouched(valid);
    const result=await payments.reconcileLegacyBuyerFee(valid.reference,actorId,valid.approval);
    assert.equal(result.status,'PAID');assert.equal(result.orderIds.length,1);assert.deepEqual(result.customOrderIds,[]);
    const order=await prisma.order.findUniqueOrThrow({where:{id:result.orderIds[0]}});
    assert.equal(order.totalAmount.toFixed(2),'97500.00');assert.equal(order.paymentStatus,'PAID');
    const attempt=await prisma.paymentAttempt.findUniqueOrThrow({where:{id:valid.attempt.id}});
    assert.equal(attempt.amount.toFixed(2),'97500.00');assert.equal(attempt.settlementAmount.toFixed(2),'97500.00');
    assert.equal(attempt.status,'PAID');assert.equal(attempt.responseSnapshot.providerCustomerFeeBreakdown.grossMinor,9908630);
    const capture=await prisma.paymentCaptureEvidence.findFirstOrThrow({where:{paymentAttemptId:attempt.id}});
    assert.equal(capture.amountMinor,9908630n);assert.equal(capture.disposition,'APPLIED');
    assert.equal((await prisma.checkoutSession.findUniqueOrThrow({where:{id:valid.session.id}})).status,'COMPLETED');
    assert.equal((await prisma.checkoutSessionLine.findUniqueOrThrow({where:{id:valid.line.id}})).status,'COMMITTED');
    assert.equal(await prisma.inventoryReservation.count({where:{checkoutSessionId:valid.session.id,status:'COMMITTED'}}),1);
    assert.equal(await prisma.ledgerTransaction.count({where:{referenceId:attempt.id,metadata:{path:['buyerFunded'],equals:true}}}),2);
    const receipt=await prisma.financialDocument.findFirstOrThrow({where:{paymentAttemptId:attempt.id,type:'BUYER_RECEIPT'}});
    assert.equal(receipt.grossAmount.toFixed(2),'99086.30');
    assert.equal(await prisma.adminAuditLog.count({where:{targetId:attempt.id,actorUserId:actorId}}),1);
    const paidNotice = {recipientId:buyerId,type:'PAYMENT_STATUS_UPDATED',payload:{path:['reference'],equals:valid.reference}};
    assert.equal(await prisma.notification.count({where:paidNotice}),1);
    const reads=providerReads;await assert.rejects(payments.reconcileLegacyBuyerFee(valid.reference,actorId,valid.approval),/not eligible/);assert.equal(providerReads,reads);
    assert.equal(await prisma.notification.count({where:paidNotice}),1);
    const terminal=await createFixture({expired:true});
    await prisma.paymentAttempt.update({where:{id:terminal.attempt.id},data:{status:'EXPIRED'}});
    assert.equal((await payments.previewLegacyBuyerFeeReconciliation(terminal.reference)).recommendedAction,'REVIEW_REFUND');
    await assert.rejects(payments.reconcileLegacyBuyerFee(terminal.reference,actorId,terminal.approval),/not eligible/);
    assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({where:{id:terminal.attempt.id}})).status,'EXPIRED');
    assert.equal(await prisma.paymentCaptureEvidence.count({where:{paymentAttemptId:terminal.attempt.id}}),0);
    assert.equal(await prisma.order.count({where:{paymentReference:terminal.reference}}),0);
    for(const [options,action] of [[{expired:true},'REVIEW_REFUND'],[{missingProof:true},'REVIEW_PROVIDER_EVIDENCE'],[{stockMissing:true},'REVIEW_REFUND']]){
      const f=await createFixture(options);assert.equal((await payments.previewLegacyBuyerFeeReconciliation(f.reference)).recommendedAction,action);
      await assert.rejects(payments.reconcileLegacyBuyerFee(f.reference,actorId,f.approval));await untouched(f);
    }
    const drift=await createFixture({drift:true});
    await assert.rejects(payments.reconcileLegacyBuyerFee(drift.reference,actorId,drift.approval),/Final order totals/);await untouched(drift);
    assert.equal((await prisma.checkoutSessionLine.findUniqueOrThrow({where:{id:drift.line.id}})).status,'PENDING');
    assert.equal(await prisma.inventoryReservation.count({where:{checkoutSessionId:drift.session.id,status:'RESERVED'}}),1);
    return 'disposable PostgreSQL operator proof uses authenticated loopback verification, commits net order and gross receipt with fee clearing/capture/audit once, refuses expired/missing proof/missing stock, and rolls back actual order and capture writes on amount drift';
  } finally{
    for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await new Promise(resolve=>server.close(resolve));
  }
};
