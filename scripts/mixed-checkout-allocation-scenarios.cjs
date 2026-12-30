const assert = require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PaymentService}=require('../src/payment/payment.service');
const {FxRateService}=require('../src/payment/fx-rate.service');
const {NotificationsService}=require('../src/notifications/notifications.service');
const {StandardOrderFinanceSyncService}=require('../src/finance/standard-order-finance-sync.service');
const {StandardOrderEscrowService}=require('../src/finance/standard-order-escrow.service');
const {SettlementCalculatorService}=require('../src/finance/settlement-calculator.service');
const {SettlementPolicyService}=require('../src/finance/settlement-policy.service');
const {SettlementSnapshotService}=require('../src/finance/settlement-snapshot.service');
const {CommissionService}=require('../src/finance/commission.service');
const {FinancialDocumentsService}=require('../src/finance/financial-documents.service');
const {BrandBalanceService}=require('../src/finance/brand-balance.service');
const {PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,estimatePaystackLocalCustomerFee,provePaystackCustomerFee}=require('../src/payment/paystack-customer-fee');

// Disposable PostgreSQL only. A simulated trusted verification response enters the
// real payment status transition; no external provider, actual charge or live state.
module.exports=async function verifyMixedCheckout({prisma,owner,brand,configuration,version,finance,queue}){
  const [database]=await prisma.$queryRaw`SELECT current_database() AS name`;
  assert(/^wiez_issue_race_[a-f0-9]{32}$/.test(database.name));
  const source=new URL(process.env.DATABASE_URL||'');
  assert(['localhost','127.0.0.1','[::1]'].includes(source.hostname));
  const warnings=[],cases=[];
  const logger={warn:m=>warnings.push(m),error:m=>warnings.push(m),debug(){},log(){}};
  const config={getNumber:async()=>{throw Error('Persisted fixture policy required');}};
  if(!await prisma.settlementPolicy.findFirst({where:{orderType:'STANDARD_ORDER',scope:'PLATFORM',currency:'NGN',isDefault:true}}))
    await prisma.settlementPolicy.create({data:{orderType:'STANDARD_ORDER',scope:'PLATFORM',currency:'NGN',releaseMode:'HOLD_UNTIL_DELIVERY',upfrontReleaseEnabled:false,upfrontReleasePercent:0,isDefault:true,effectiveFrom:new Date('2000-01-01')}});
  const calculator=new SettlementCalculatorService(new SettlementPolicyService(prisma,config),new CommissionService(prisma,config));
  const balance=new BrandBalanceService(prisma);
  const escrow=new StandardOrderEscrowService(prisma,config,queue.ledger,calculator,new SettlementSnapshotService(prisma),balance);
  const standard=new StandardOrderFinanceSyncService(prisma,escrow,new FinancialDocumentsService(prisma));
  const inertPush={buildPushPayload:()=>({title:'Synthetic checkout',body:'Synthetic notification',data:{},sound:false}),enqueue:async()=>{}};
  const notifications=new NotificationsService(prisma,{emitAuthorized:async()=>{}},{del:async()=>{}},{getConfig:()=>undefined},{getAppName:()=> 'ARU',send:async()=>{}},{},inertPush,{publishOrEmit:async()=>true});
  notifications.logger=logger;
  const payments=new PaymentService(prisma,new FxRateService(prisma),standard,finance,notifications,{},undefined,undefined,queue,
    undefined,undefined,undefined,undefined,undefined,escrow,balance,queue.ledger);
  payments.logger=logger;
  const actorId=randomUUID();
  const buyer=await prisma.user.create({data:{id:actorId,username:actorId,email:`${actorId}@example.invalid`,type:'REGULAR'}});
  const sellerIds=[randomUUID(),randomUUID()], sellerOwners=[randomUUID(),randomUUID()];
  await prisma.user.createMany({data:sellerOwners.map(id=>({id,username:id,email:`${id}@example.invalid`,type:'BRAND'}))});
  await prisma.brand.createMany({data:sellerIds.map((id,i)=>({id,ownerId:sellerOwners[i],name:`Mixed synthetic seller ${i}`}))});
  const unrelatedProduct=await prisma.product.create({data:{id:randomUUID(),brandId:sellerIds[0],name:'Unrelated cart line',price:200,totalStock:10}});
  const unrelated=await prisma.cartItem.create({data:{id:randomUUID(),userId:buyer.id,productId:unrelatedProduct.id,quantity:4}});
  const amountMinor=530000, amounts=estimatePaystackLocalCustomerFee(amountMinor);
  const newMixed=async()=>{
    const session=await prisma.checkoutSession.create({data:{buyerId:buyer.id,idempotencyKey:randomUUID(),subtotal:300,shippingCost:5000,grandTotal:5300,currency:'NGN',expiresAt:new Date(Date.now()+3600000),customerName:'Mixed synthetic buyer',shippingAddressJson:{state:'LAGOS'},summaryJson:{subtotal:300,shippingCost:5000,discount:0,grandTotal:5300,items:[{name:'Standard one',quantity:1,price:100},{name:'Standard two',quantity:1,price:100},{name:'Custom garment',quantity:1,price:100}]}}});
    const lines=[];
    for(let i=0;i<2;i++){
      // A pre-admitted one-unit reservation already reduced available stock 10→9.
      const product=await prisma.product.create({data:{id:randomUUID(),brandId:sellerIds[i],name:`Synthetic standard ${i}`,price:100,totalStock:9}});
      const cart=await prisma.cartItem.create({data:{id:randomUUID(),userId:buyer.id,productId:product.id,quantity:2}});
      const line=await prisma.checkoutSessionLine.create({data:{checkoutSessionId:session.id,lineType:'STANDARD_ITEM',status:'RESERVED',lineOrder:i,brandId:sellerIds[i],productId:product.id,cartItemId:cart.id,quantity:1,unitPrice:100,lineTotal:100,itemSnapshotJson:{name:`Synthetic standard ${i}`,sizingMode:'NONE'}}});
      await prisma.inventoryReservation.create({data:{checkoutSessionId:session.id,checkoutSessionLineId:line.id,productId:product.id,quantity:1,expiresAt:session.expiresAt}});
      lines.push({product,cart,line});
    }
    const intent=await prisma.customOrderCheckoutIntent.create({data:{buyerId:buyer.id,configurationId:configuration.id,configurationVersionId:version.id,previewHash:randomUUID(),requestSnapshotJson:{customerName:'Mixed synthetic buyer',measurementValues:{},chartLock:{}},buyerPriceSummaryJson:{grandTotal:100},expiresAt:session.expiresAt}});
    const customLine=await prisma.checkoutSessionLine.create({data:{checkoutSessionId:session.id,lineType:'CUSTOM_ORDER',lineOrder:2,brandId:brand.id,checkoutIntentId:intent.id,quantity:1,unitPrice:100,lineTotal:100,itemSnapshotJson:{sourceTitle:'Synthetic custom garment',sourceBrandName:brand.name}}});
    const attempt=await prisma.paymentAttempt.create({data:{reference:`mixed-synthetic-${randomUUID()}`,buyerId:buyer.id,subjectType:'UNIFIED_CHECKOUT',checkoutSessionId:session.id,providerMode:'test',provider:'PAYSTACK',paystackMerchantId:'fixture',paystackEnvironment:'test',paymentMethod:'PAYSTACK',status:'PENDING',amount:5300,currency:'NGN',settlementCurrency:'NGN',settlementAmount:5300,orderIds:[],requestSnapshot:{customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:new Date().toISOString()}}});
    const bag=await prisma.customOrderCheckoutSession.create({data:{buyerId:buyer.id,checkoutIntentId:intent.id,resumeToken:randomUUID(),status:'PAYMENT_INITIATED',lastAttemptId:attempt.id,lastAttemptReference:attempt.reference,lastAttemptStatus:'PENDING',attemptsCount:1}});
    await prisma.paymentAttemptCheckoutIntentLink.create({data:{paymentAttemptId:attempt.id,checkoutIntentId:intent.id,checkoutSessionId:session.id,checkoutSessionLineId:customLine.id}});
    return {session,attempt,lines,intent,bag,customLine};
  };
  const assertUnrelated=async()=>assert.equal((await prisma.cartItem.findUniqueOrThrow({where:{id:unrelated.id}})).quantity,4);
  let transportCalls=0;
  const oldFetch=global.fetch;
  global.fetch=async()=>{transportCalls++;throw Error('Unexpected transport in mixed checkout proof');};
  try{
    const paid=await newMixed();
    const captureId=`synthetic-capture-${randomUUID()}`;
    const proof=provePaystackCustomerFee({policy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,currency:'NGN',expectedNetMinor:amountMinor,evidence:{status:'success',currency:'NGN',channel:'card',authorization:{country_code:'NG'},amount:amounts.grossMinor,requested_amount:amountMinor,fees:amounts.feeMinor}});
    assert.equal(proof.outcome,'PROVEN');
    const update={providerReference:paid.attempt.reference,providerTransactionId:captureId,providerChannel:'CARD',responseSnapshotPatch:{providerCustomerFeeBreakdown:proof,providerVerificationAmount:amounts.grossMinor/100,providerVerificationCurrency:'NGN',providerVerificationFeesMinor:amounts.feeMinor,providerVerificationTransactionId:captureId}};
    await payments.applyAttemptStatus(paid.attempt.reference,buyer.id,'PAID','verify',update);
    const orders=await prisma.order.findMany({where:{unifiedCheckoutSessionId:paid.session.id}});
    assert.equal(orders.length,2);
    assert.deepEqual(orders.map(x=>x.brandId).sort(),[...sellerIds].sort());
    for(const x of orders){assert.equal(x.paymentReference,paid.attempt.reference);assert.equal(x.paymentStatus,'PAID');assert.equal(x.totalAmount.toFixed(2),'2600.00');assert.equal(x.shippingCost.toFixed(2),'2500.00');}
    assert.equal(await prisma.orderItem.count({where:{orderId:{in:orders.map(x=>x.id)}}}),2);
    const customs=await prisma.customOrder.findMany({where:{unifiedCheckoutSessionId:paid.session.id}});
    assert.equal(customs.length,1);assert.equal(customs[0].brandId,brand.id);assert.equal(customs[0].buyerId,buyer.id);assert.equal(customs[0].paymentStatus,'PAID');assert.equal(customs[0].paymentReference,paid.attempt.reference);
    const holds=await prisma.escrowHold.findMany({where:{orderId:{in:orders.map(x=>x.id)}}});
    assert.equal(holds.length,2);
    for(const order of orders){
      const matching=holds.filter(h=>h.orderId===order.id);
      assert.equal(matching.length,1);
      const h=matching[0];
      assert.equal(h.brandId,order.brandId);assert.equal(h.buyerId,buyer.id);assert.equal(h.currency,'NGN');
      assert.equal(h.status,'HELD');assert.equal(h.totalAmount.toFixed(2),'2600.00');
      assert.equal(h.commissionRate.toFixed(2),'10.00');assert.equal(h.commissionAmount.toFixed(2),'260.00');assert.equal(h.netBrandAmount.toFixed(2),'2340.00');
      const snapshots=await prisma.settlementSnapshot.findMany({where:{orderType:'STANDARD_ORDER',orderId:order.id}});
      assert.equal(snapshots.length,1);const snapshot=snapshots[0];
      assert.equal(snapshot.brandId,order.brandId);assert.equal(snapshot.orderId,order.id);assert.equal(snapshot.customOrderId,null);assert.equal(snapshot.currency,'NGN');
      assert.equal(snapshot.grossAmount.toFixed(2),'2600.00');assert.equal(snapshot.commissionRate.toFixed(2),'10.00');
      assert.equal(snapshot.commissionAmount.toFixed(2),'260.00');assert.equal(snapshot.brandNetAmount.toFixed(2),'2340.00');
    }
    const allocations=await prisma.customOrderLedgerAllocation.findMany({where:{customOrderId:customs[0].id,allocationType:'PLACEMENT_CAPTURE'}});
    assert.equal(allocations.length,1);const placement=allocations[0];
    assert.equal(placement.customOrderId,customs[0].id);assert.equal(placement.currency,'NGN');assert.equal(placement.status,'HELD');assert.equal(placement.amount.toFixed(2),'100.00');
    assert.equal(placement.commissionAmount.toFixed(2),'0.00');assert.equal(placement.netBrandAmount.toFixed(2),'0.00');
    const customSnapshots=await prisma.settlementSnapshot.findMany({where:{orderType:'CUSTOM_ORDER',customOrderId:customs[0].id}});
    assert.equal(customSnapshots.length,1);const customSnapshot=customSnapshots[0];
    assert.equal(customSnapshot.brandId,brand.id);assert.equal(customSnapshot.customOrderId,customs[0].id);assert.equal(customSnapshot.orderId,null);assert.equal(customSnapshot.currency,'NGN');
    assert.equal(customSnapshot.grossAmount.toFixed(2),'100.00');assert.equal(customSnapshot.commissionRate.toFixed(2),'10.00');
    assert.equal(customSnapshot.commissionAmount.toFixed(2),'10.00');assert.equal(customSnapshot.brandNetAmount.toFixed(2),'90.00');
    assert.equal(holds.reduce((sum,h)=>sum+Number(h.totalAmount),0)+Number(allocations[0].amount),5300);
    assert.equal(await prisma.paymentAttempt.count({where:{checkoutSessionId:paid.session.id,status:'PAID',providerTransactionId:captureId}}),1);
    assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:paid.attempt.id,type:'STATUS_PAID'}}),1);
    assert.equal(await prisma.inventoryReservation.count({where:{checkoutSessionId:paid.session.id,status:'COMMITTED'}}),2);
    assert.equal(await prisma.paymentAttemptCheckoutIntentLink.count({where:{paymentAttemptId:paid.attempt.id,checkoutIntentId:paid.intent.id,status:'COMMITTED'}}),1);
    assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:paid.bag.id}})).status,'PAID_CONFIRMED');
    for(const x of paid.lines){assert.equal((await prisma.cartItem.findUniqueOrThrow({where:{id:x.cart.id}})).quantity,1);assert.equal((await prisma.product.findUniqueOrThrow({where:{id:x.product.id}})).totalStock,9);}
    await assertUnrelated();
    const receipts=await prisma.financialDocument.findMany({where:{paymentAttemptId:paid.attempt.id,type:'BUYER_RECEIPT'}});
    assert.equal(receipts.length,1);assert.equal(Number(receipts[0].grossAmount),amounts.grossMinor/100);
    assert.equal(receipts[0].metadataJson.orderNetAmount,5300);assert.equal(receipts[0].metadataJson.paymentProcessingFee,amounts.feeMinor/100);
    assert.deepEqual([...receipts[0].metadataJson.orderIds].sort(),orders.map(x=>x.id).sort());assert.deepEqual(receipts[0].metadataJson.customOrderIds,[customs[0].id]);
    const feeJournals=await prisma.ledgerTransaction.findMany({where:{idempotencyKey:{in:[`ledger:buyer-fee-collected:${paid.attempt.id}`,`ledger:payment-fee:${paid.attempt.id}`]}},include:{entries:{include:{account:true}}}});
    assert.equal(feeJournals.length,2);
    for(const [key,type,expected] of [
      [`ledger:buyer-fee-collected:${paid.attempt.id}`,'PAYMENT_RECEIVED',['CREDIT:SYSTEM:BUYER_PROCESSOR_FEE_CLEARING','DEBIT:SYSTEM:GATEWAY_RECEIVABLES']],
      [`ledger:payment-fee:${paid.attempt.id}`,'PROVIDER_FEE',['CREDIT:SYSTEM:GATEWAY_RECEIVABLES','DEBIT:SYSTEM:BUYER_PROCESSOR_FEE_CLEARING']],
    ]){
      const found=feeJournals.filter(j=>j.idempotencyKey===key);
      assert.equal(found.length,1);const j=found[0];
      assert.equal(j.referenceType,'PaymentAttempt');assert.equal(j.referenceId,paid.attempt.id);assert.equal(j.type,type);assert.equal(j.currency,'NGN');
      assert.equal(j.metadata.buyerFunded,true);assert.equal(j.metadata.paymentReference,paid.attempt.reference);assert.equal(Number(j.totalAmount),amounts.feeMinor/100);
      assert.equal(j.entries.length,2);assert(j.entries.every(e=>Number(e.amount)===amounts.feeMinor/100&&e.account.currency==='NGN'));
      assert.deepEqual(j.entries.map(e=>`${e.direction}:${e.account.code}`).sort(),expected);
    }
    const history=await payments.getBuyerPaymentHistoryItem(buyer.id,paid.attempt.reference);
    assert.equal(history.state,'ORDER_READY');assert.equal(history.orderCount,3);
    assert.equal(history.paymentBreakdown.evidence,'VERIFIED');assert.equal(history.paymentBreakdown.transactionNetMinor,amountMinor);assert.equal(history.paymentBreakdown.processingFeeMinor,amounts.feeMinor);assert.equal(history.paymentBreakdown.totalDebitedMinor,amounts.grossMinor);
    await assert.rejects(payments.getBuyerPaymentHistoryItem(owner.id,paid.attempt.reference),/not found/i);
    const before=await prisma.ledgerTransaction.count();
    await payments.applyAttemptStatus(paid.attempt.reference,buyer.id,'PAID','verify',update);
    await payments.finalizeUnifiedCheckoutAttempt(paid.attempt.reference,buyer.id);
    assert.equal(await prisma.ledgerTransaction.count(),before);
    assert.equal(await prisma.order.count({where:{unifiedCheckoutSessionId:paid.session.id}}),2);
    assert.equal(await prisma.customOrder.count({where:{unifiedCheckoutSessionId:paid.session.id}}),1);
    assert.equal(await prisma.financialDocument.count({where:{paymentAttemptId:paid.attempt.id,type:'BUYER_RECEIPT'}}),1);
    assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:paid.attempt.id,type:'STATUS_PAID'}}),1);
    for(const x of paid.lines)assert.equal((await prisma.cartItem.findUniqueOrThrow({where:{id:x.cart.id}})).quantity,1);
    await assertUnrelated();
    cases.push('PAY01 mixed synthetic provider verification: one paid attempt and status event, two standard brands with exact 2600/260/2340 hold+snapshot each, distinct custom brand 100/10/90 snapshot plus full placement held without release or commission, one checkout-wide verified gross receipt and two exact balanced buyer-funded fee journals, exact owner history3 orders, paid quantities only, replay no duplicate capture/order/ledger/receipt or cart consumption.');
    for(const state of ['FAILED','CANCELLED','EXPIRED']){
      const failed=await newMixed();
      const beforeFail=await prisma.ledgerTransaction.count();
      await payments.applyAttemptStatus(failed.attempt.reference,buyer.id,state,'verify');
      await payments.applyAttemptStatus(failed.attempt.reference,buyer.id,state,'verify');
      assert.equal((await prisma.checkoutSession.findUniqueOrThrow({where:{id:failed.session.id}})).status,state);
      assert.equal((await prisma.paymentAttempt.findUniqueOrThrow({where:{id:failed.attempt.id}})).status,state);
      assert.equal(await prisma.paymentEvent.count({where:{paymentAttemptId:failed.attempt.id,type:`STATUS_${state}`}}),1);
      assert.equal(await prisma.inventoryReservation.count({where:{checkoutSessionId:failed.session.id,status:'RELEASED'}}),2);
      assert.equal(await prisma.checkoutSessionLine.count({where:{checkoutSessionId:failed.session.id,status:'CANCELLED'}}),3);
      assert.equal((await prisma.customOrderCheckoutSession.findUniqueOrThrow({where:{id:failed.bag.id}})).status,'ABANDONED');
      assert.equal(await prisma.paymentAttemptCheckoutIntentLink.count({where:{paymentAttemptId:failed.attempt.id,status:'RELEASED'}}),1);
      for(const x of failed.lines){assert.equal((await prisma.product.findUniqueOrThrow({where:{id:x.product.id}})).totalStock,10);assert.equal((await prisma.cartItem.findUniqueOrThrow({where:{id:x.cart.id}})).quantity,2);}
      assert.equal(await prisma.order.count({where:{unifiedCheckoutSessionId:failed.session.id}}),0);
      assert.equal(await prisma.customOrder.count({where:{unifiedCheckoutSessionId:failed.session.id}}),0);
      assert.equal(await prisma.financialDocument.count({where:{paymentAttemptId:failed.attempt.id,type:'BUYER_RECEIPT'}}),0);
      assert.equal(await prisma.ledgerTransaction.count(),beforeFail);
      const history=await payments.getBuyerPaymentHistoryItem(buyer.id,failed.attempt.reference);
      assert.equal(history.state,state);assert.equal(history.orderCount,0);
      await assertUnrelated();
      cases.push(`PAY01 synthetic ${state} mixed attempt: one terminal event, two reservations restored exactly once, all three checkout lines explicitly cancelled, custom checkout retained with ABANDONED state and released intent link, buyer cart quantities and unrelated cart preserved, no order/receipt/ledger or provider transport.`);
    }
    assert.equal(transportCalls,0);
    assert.deepEqual(warnings,[]);
    return {cases,transportCalls,providerMode:'synthetic trusted evidence only, no actual provider',amounts};
  }finally{global.fetch=oldFetch;}
};
