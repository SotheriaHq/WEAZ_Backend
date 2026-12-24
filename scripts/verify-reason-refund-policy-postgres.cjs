const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { PrismaClient, Prisma } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('ts-node').register({transpileOnly:true});
require('tsconfig-paths/register');
const { LedgerService } = require('../src/finance/ledger.service');
const { BrandBalanceService } = require('../src/finance/brand-balance.service');
const { loadBrandPosition } = require('../src/finance/brand-position-query');
const { allocateVerifiedFee, REASON_REFUND_POLICY_VERSION:version } = require('../src/finance/reason-refund-policy');
const { claimReasonRefundExecution, linkReasonRefundExecution, markReasonRefundAmbiguous, settleReasonRefundFee } = require('../src/finance/reason-refund-execution');
const { reserveReasonRefundFee } = require('../src/finance/reason-refund-fee-reservation');
const { freezeVerifiedReasonRefundCapture } = require('../src/finance/reason-refund-capture');
const { estimatePaystackLocalCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } = require('../src/payment/paystack-customer-fee');

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(['localhost','127.0.0.1','[::1]'].includes(source.hostname), 'Loopback disposable instance required');
  const database = 'reason_refund_draft_' + randomUUID().replaceAll('-','');
  const root = new URL(source); root.pathname='/postgres';
  const test = new URL(source); test.pathname='/' + database;
  const admin = new Client({connectionString:root.toString()});
  await admin.connect();
  let created=false, prisma;
  try {
    await admin.query(`CREATE DATABASE "${database}"`); created=true;
    const applied=spawnSync(process.execPath,['node_modules/prisma/build/index.js','migrate','deploy'],{
      env:{...process.env,DATABASE_URL:test.toString(),THREADLY_PRISMA_SKIP_SEED:'true'},stdio:'inherit'
    });
    assert.equal(applied.status,0);
    prisma=new PrismaClient({adapter:new PrismaPg({connectionString:test.toString(),max:5})});
    const ledger=new LedgerService(prisma);
    const debt=new BrandBalanceService(prisma);
    const ownerId=randomUUID(), brandId=randomUUID();
    await prisma.user.create({data:{id:ownerId,email:'reason-refund-fixture@example.invalid',username:'reason_refund_fixture',type:'BRAND'}});
    await prisma.brand.create({data:{id:brandId,ownerId,name:'Refund fixture'}});
    const accepted=await prisma.legalAcceptance.create({data:{userId:ownerId,documentKey:'SELLER_TERMS',version,source:'STORE_PUBLISH',surface:'fixture'}});
    const buyerId=randomUUID();
    await prisma.user.create({data:{id:buyerId,email:'buyer-reason-refund@example.invalid',username:'buyer_reason_refund'}});
    const acceptedBuyer=await prisma.legalAcceptance.create({data:{userId:buyerId,documentKey:'PAYMENT_POLICY',version,source:'CHECKOUT',surface:'fixture'}});
    const original='fixture-reason-snapshot';
    const est=estimatePaystackLocalCustomerFee(10000);
    const snapshotAttempt=await prisma.paymentAttempt.create({data:{buyerId,provider:'PAYSTACK',providerMode:'test',paystackMerchantId:'fixture-merchant',paystackEnvironment:'test',reference:original,providerTransactionId:'12345',paymentMethod:'PAYSTACK',status:'PAID',amount:'100.00',currency:'NGN',orderIds:[],requestSnapshot:{reasonRefundBuyerTermsVersion:version,reasonRefundSellerTermsEvidence:[{brandId,ownerId,acceptanceId:accepted.id}],customerFeePolicy:PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY,customerFeeAcceptedAt:new Date().toISOString()},responseSnapshot:{providerVerificationTransactionId:'12345',providerVerificationCurrency:'NGN',providerVerificationAmount:est.grossMinor/100,providerVerificationFeesMinor:est.feeMinor,providerCustomerFeeBreakdown:{outcome:'PROVEN',...est}}}});
    const order=await prisma.order.create({data:{id:randomUUID(),brandId,buyerId,customerName:'Fixture',items:[],totalAmount:'100.00',currency:'NGN',status:'PROCESSING',paymentStatus:'PAID',paymentReference:original}});
    const snapshotInput={paymentAttemptId:snapshotAttempt.id,orderIds:[order.id],customOrderIds:[]};
    const captured=await prisma.$transaction(tx=>freezeVerifiedReasonRefundCapture(tx,snapshotInput));
    assert.equal(captured.grossMinor,BigInt(est.grossMinor));
    assert.equal(captured.components[0].sellerTermsAcceptanceId,accepted.id);
    assert.equal(captured.components[0].feeMinor,BigInt(est.feeMinor));
    const replay=await prisma.$transaction(tx=>freezeVerifiedReasonRefundCapture(tx,snapshotInput));
    assert.equal(replay.paymentAttemptId,captured.paymentAttemptId);
    await assert.rejects(prisma.$transaction(tx=>freezeVerifiedReasonRefundCapture(tx,{...snapshotInput,orderIds:[]})),/REFUND_COMPONENT_SNAPSHOT|RECONCILIATION/);
    const attempt=await prisma.paymentAttempt.create({data:{provider:'PAYSTACK',providerMode:'test',reference:'fixture-reason-refund',providerTransactionId:'fixture-tx',paymentMethod:'PAYSTACK',status:'PAID',amount:'150.00',currency:'NGN',orderIds:[]}});
    await prisma.reasonRefundCapture.create({data:{paymentAttemptId:attempt.id,provider:'PAYSTACK',environment:'test',merchantId:'fixture',providerTransactionId:'fixture-tx',currency:'NGN',principalMinor:15000n,verifiedFeeMinor:500n,grossMinor:15500n,buyerTermsVersion:version,buyerTermsAcceptanceId:acceptedBuyer.id}});
    const allocations=allocateVerifiedFee([{id:'brand-item',kind:'CUSTOM',principalMinor:10000n,brandId},{id:'jump',kind:'JUMP',principalMinor:5000n,brandId}],15000n,500n);
    await prisma.reasonRefundComponent.createMany({data:allocations.map(c=>({paymentAttemptId:attempt.id,componentKey:c.id,kind:c.kind,brandId:c.brandId,sellerTermsVersion:version,sellerTermsAcceptanceId:accepted.id,principalMinor:c.principalMinor,feeMinor:c.feeMinor}))});
    await assert.rejects(prisma.reasonRefundComponent.update({where:{paymentAttemptId_componentKey:{paymentAttemptId:attempt.id,componentKey:'brand-item'}},data:{feeMinor:1n}}),/IMMUTABLE/);
    const createReserved=async(sourceKey,principalMinor,feeMinor,payer,componentKey)=>{
      return prisma.$transaction(async tx=>{
        const adjusted=payer==='BRAND' ? await debt.raiseAdjustment(tx,{brandId,type:'REFUND_FEE_REIMBURSEMENT',amount:Number(feeMinor)/100,currency:'NGN',reason:'Synthetic draft allocation',sourceKey:'brand:'+sourceKey}) : null;
        const {id:ledgerId}=await ledger.postTransaction(tx,{
          idempotencyKey:'ledger:'+sourceKey,type:'REVERSAL',description:'Synthetic fee reserve',currency:'NGN',totalAmount:Number(feeMinor)/100,
          lines:[
            {code:payer==='BRAND'?`BRAND_WALLET:${brandId}`:'SYSTEM:REFUND_FEE_REIMBURSEMENT_EXPENSE',name:payer==='BRAND'?`Brand Wallet ${brandId}`:'Fee Reimbursement Expense',type:payer==='BRAND'?'LIABILITY':'EXPENSE',subType:payer==='BRAND'?'BRAND_AVAILABLE':'REFUND_FEE_REIMBURSEMENT_EXPENSE',...(payer==='BRAND'?{entityType:'BRAND',entityId:brandId}:{isSystemAccount:true}),direction:'DEBIT',amount:Number(feeMinor)/100},
            {code:'SYSTEM:REFUND_PAYABLE',name:'Refund Payable',type:'LIABILITY',subType:'REFUND_PAYABLE',isSystemAccount:true,direction:'CREDIT',amount:Number(feeMinor)/100}
          ]
        });
        return tx.reasonRefundObligation.create({data:{paymentAttemptId:attempt.id,componentKey,sourceKey,cause:payer==='BRAND'?'BRAND_CANCELLATION':'JUMP_NOT_APPLIED',feePayer:payer,actorId:payer==='BRAND'?ownerId:null,evidenceId:sourceKey,policyVersion:version,buyerTermsVersion:version,sellerTermsVersion:payer==='BRAND'?version:null,principalMinor,feeMinor,currency:'NGN',quoteHash:sourceKey,reservationLedgerId:ledgerId,brandAdjustmentId:adjusted?.id??null}});
      });
    };
    const row=await createReserved('first',10000n,333n,'BRAND','brand-item');
    assert.equal((await loadBrandPosition(prisma,brandId,'NGN')).position.toFixed(2),'-3.33');
    await prisma.reasonRefundObligation.update({where:{id:row.id},data:{status:'SUBMITTING'}});
    await prisma.reasonRefundObligation.update({where:{id:row.id},data:{status:'AMBIGUOUS'}});
    await assert.rejects(prisma.reasonRefundObligation.update({where:{id:row.id},data:{status:'SUBMITTING'}}),/TRANSITION_INVALID/);
    await assert.rejects(createReserved('duplicate',1n,1n,'BRAND','brand-item'),/CAPTURE_CEILING/);
    assert.equal((await loadBrandPosition(prisma,brandId,'NGN')).position.toFixed(2),'-3.33');
    const concurrent=await Promise.allSettled([
      createReserved('jump-a',5000n,167n,'ARU','jump'),
      createReserved('jump-b',5000n,167n,'ARU','jump'),
    ]);
    assert.equal(concurrent.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(concurrent.filter(x=>x.status==='rejected').length,1);
    const held=await prisma.reasonRefundObligation.aggregate({where:{paymentAttemptId:attempt.id},_sum:{principalMinor:true,feeMinor:true}});
    assert.deepEqual(held._sum,{principalMinor:15000n,feeMinor:500n});
    const hold=await prisma.escrowHold.create({data:{orderId:order.id,buyerId,brandId,totalAmount:'100.00',commissionRate:'10.00',commissionAmount:'10.00',netBrandAmount:'90.00',currency:'NGN',firstReleaseAmount:'30.00',firstReleaseCommissionAmount:'3.00',firstReleaseNetAmount:'27.00',secondReleaseAmount:'70.00',secondReleaseCommissionAmount:'7.00',secondReleaseNetAmount:'63.00'}});
    const canonical=await prisma.standardOrderRefund.create({data:{requestKey:'fixture-standard-refund',orderId:order.id,paymentAttemptId:snapshotAttempt.id,escrowHoldId:hold.id,provider:'PAYSTACK',trigger:'ADMIN',reason:'Fixture only',amount:'100.00',currency:'NGN',settlementAmount:'100.00',settlementCurrency:'NGN',breakdownJson:{}}});
    const authorityEvent=await prisma.paymentEvent.create({data:{paymentAttemptId:snapshotAttempt.id,type:'REASON_REFUND_AUTHORITY_APPROVED',source:'reason-refund-authorized-command',processedAt:new Date(),payload:{sourceType:'STANDARD',sourceId:canonical.id,cause:'BRAND_CANCELLATION',actorType:'BRAND',actorId:ownerId}}});
    const bridgeInput={paymentAttemptId:snapshotAttempt.id,sourceType:'STANDARD',sourceId:canonical.id,authority:{cause:'BRAND_CANCELLATION',actor:'BRAND',evidenceId:authorityEvent.id,sellerTermsVersion:version},actorId:ownerId,eligible:[{componentKey:'standard:'+order.id,principalMinor:10000n}]};
    const bridge=await prisma.$transaction(tx=>reserveReasonRefundFee(tx,ledger,debt,bridgeInput));
    assert.equal(bridge[0].netSourceId,canonical.id);
    assert.equal(bridge[0].feeMinor,BigInt(est.feeMinor));
    const balanceAfter=(await loadBrandPosition(prisma,brandId,'NGN')).position;
    assert.equal(balanceAfter.toFixed(2),(-3.33-est.feeMinor/100).toFixed(2));
    const bridgeReplay=await prisma.$transaction(tx=>reserveReasonRefundFee(tx,ledger,debt,bridgeInput));
    assert.equal(bridgeReplay[0].id,bridge[0].id);
    assert.equal((await loadBrandPosition(prisma,brandId,'NGN')).position.toFixed(2),balanceAfter.toFixed(2));
    const key={paymentAttemptId:snapshotAttempt.id,sourceType:'STANDARD',sourceId:canonical.id};
    // A legacy net-only worker cannot claim this reason-linked row.
    await assert.rejects(prisma.standardOrderRefund.update({where:{id:canonical.id},data:{status:'SUBMITTING',leaseToken:randomUUID(),attempts:{increment:1}}}),/COORDINATED_SUBMISSION_REQUIRED/);
    await assert.rejects(prisma.$transaction(tx=>claimReasonRefundExecution(tx,key)),/RECONCILIATION/);
    // Local disposable test only. No provider request is issued in this script.
    Object.assign(process.env,{REASON_REFUND_POLICY_EXECUTION_ENABLED:'true',PAYSTACK_EXECUTION_SUSPENDED:'false',PAYSTACK_REFUND_ENABLED:'true',PAYSTACK_FEE_REFUND_TEST_REFERENCES:original});
    const claimed=await prisma.$transaction(tx=>claimReasonRefundExecution(tx,key));
    assert.equal(claimed.target.amount.toFixed(2),(est.grossMinor/100).toFixed(2));
    await assert.rejects(prisma.$transaction(tx=>claimReasonRefundExecution(tx,key)),/RECONCILIATION/);
    const result={id:'synthetic-provider-refund',state:'PROCESSED',rawStatus:'processed',amount:new Prisma.Decimal(est.grossMinor).div(100),currency:'NGN',transactionId:'12345',transactionReference:original,note:'Synthetic; no network'};
    await assert.rejects(prisma.$transaction(tx=>linkReasonRefundExecution(tx,key,claimed.leaseToken,{...result,amount:new Prisma.Decimal(100)})),/RECONCILIATION/);
    await prisma.$transaction(tx=>linkReasonRefundExecution(tx,key,claimed.leaseToken,result));
    await prisma.$transaction(tx=>markReasonRefundAmbiguous(tx,key,claimed.leaseToken));
    assert.equal((await prisma.standardOrderRefund.findUniqueOrThrow({where:{id:canonical.id}})).status,'NEEDS_ATTENTION');
    delete process.env.PAYSTACK_FEE_REFUND_TEST_REFERENCES;
    delete process.env.REASON_REFUND_POLICY_EXECUTION_ENABLED;
    // Simulated verified canonical settlement, then exact fee clearance. The
    // dedicated bridge never triggers another submission or provider call.
    await prisma.$transaction(async tx=>{
      await ledger.postTransaction(tx,{idempotencyKey:'ledger:order:'+order.id+':refund_settled:'+canonical.id,type:'REFUND_ISSUED',description:'Synthetic canonical net settlement',referenceType:'StandardOrderRefund',referenceId:canonical.id,totalAmount:'100.00',currency:'NGN',lines:[
        {code:'SYSTEM:REFUND_PAYABLE',name:'Refund Payable',type:'LIABILITY',subType:'REFUND_PAYABLE',isSystemAccount:true,direction:'DEBIT',amount:'100.00'},
        {code:'SYSTEM:GATEWAY_RECEIVABLES',name:'Gateway Receivables',type:'ASSET',subType:'GATEWAY_RECEIVABLES',isSystemAccount:true,direction:'CREDIT',amount:'100.00'},
      ]});
      await tx.standardOrderRefund.update({where:{id:canonical.id},data:{status:'SETTLED',settledAt:new Date()}});
      await settleReasonRefundFee(tx,ledger,key,result);
    });
    const settled=await prisma.reasonRefundObligation.findUniqueOrThrow({where:{id:bridge[0].id}});
    assert.equal(settled.status,'SETTLED');
    await prisma.$transaction(tx=>settleReasonRefundFee(tx,ledger,key,result));
    assert.equal(await prisma.ledgerTransaction.count({where:{idempotencyKey:'settlement:'+bridge[0].sourceKey}}),1);
    assert.equal((await loadBrandPosition(prisma,brandId,'NGN')).position.toFixed(2),balanceAfter.toFixed(2));


    console.log('Reason refund draft migration and ledger guards passed on disposable PostgreSQL (no provider)');
  } finally {
    if(prisma) await prisma.$disconnect();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
