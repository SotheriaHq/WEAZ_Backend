const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
require('ts-node').register({transpileOnly:true});
require('tsconfig-paths/register');
const { LedgerService } = require('../src/finance/ledger.service');
const { BrandBalanceService } = require('../src/finance/brand-balance.service');
const { loadBrandPosition } = require('../src/finance/brand-position-query');
const { allocateVerifiedFee, REASON_REFUND_POLICY_VERSION:version } = require('../src/finance/reason-refund-policy');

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
    const attempt=await prisma.paymentAttempt.create({data:{provider:'PAYSTACK',providerMode:'test',reference:'fixture-reason-refund',providerTransactionId:'fixture-tx',paymentMethod:'PAYSTACK',status:'PAID',amount:'150.00',currency:'NGN',orderIds:[]}});
    await prisma.reasonRefundCapture.create({data:{paymentAttemptId:attempt.id,providerTransactionId:'fixture-tx',currency:'NGN',principalMinor:15000n,verifiedFeeMinor:500n,grossMinor:15500n,buyerTermsVersion:version}});
    const allocations=allocateVerifiedFee([{id:'brand-item',kind:'CUSTOM',principalMinor:10000n,brandId},{id:'jump',kind:'JUMP',principalMinor:5000n,brandId}],15000n,500n);
    await prisma.reasonRefundComponent.createMany({data:allocations.map(c=>({paymentAttemptId:attempt.id,componentKey:c.id,kind:c.kind,brandId:c.brandId,principalMinor:c.principalMinor,feeMinor:c.feeMinor}))});
    await assert.rejects(prisma.reasonRefundComponent.update({where:{paymentAttemptId_componentKey:{paymentAttemptId:attempt.id,componentKey:'brand-item'}},data:{feeMinor:1n}}),/IMMUTABLE/);
    const createReserved=async(sourceKey,principalMinor,feeMinor,payer,componentKey)=>{
      return prisma.$transaction(async tx=>{
        const adjusted=payer==='BRAND' ? await debt.raiseAdjustment(tx,{brandId,type:'REFUND_FEE_REIMBURSEMENT',amount:Number(feeMinor)/100,currency:'NGN',reason:'Synthetic draft allocation',sourceKey:'fee:'+sourceKey}) : null;
        const {id:ledgerId}=await ledger.postTransaction(tx,{
          idempotencyKey:'ledger:'+sourceKey,type:'REVERSAL',description:'Synthetic fee reserve',currency:'NGN',totalAmount:Number(feeMinor)/100,
          lines:[
            {code:payer==='BRAND'?`BRAND_WALLET:${brandId}`:'SYSTEM:REIMBURSEMENT_EXPENSE',name:payer==='BRAND'?`Brand Wallet ${brandId}`:'Fee Reimbursement Expense',type:payer==='BRAND'?'LIABILITY':'EXPENSE',subType:payer==='BRAND'?'BRAND_AVAILABLE':'REIMBURSEMENT_EXPENSE',...(payer==='BRAND'?{entityType:'BRAND',entityId:brandId}:{isSystemAccount:true}),direction:'DEBIT',amount:Number(feeMinor)/100},
            {code:'SYSTEM:REFUND_PAYABLE',name:'Refund Payable',type:'LIABILITY',subType:'REFUND_PAYABLE',isSystemAccount:true,direction:'CREDIT',amount:Number(feeMinor)/100}
          ]
        });
        return tx.reasonRefundObligation.create({data:{paymentAttemptId:attempt.id,componentKey,sourceKey,cause:payer==='BRAND'?'BRAND_CANCELLATION':'JUMP_NOT_APPLIED',feePayer:payer,evidenceId:sourceKey,policyVersion:version,buyerTermsVersion:version,sellerTermsVersion:payer==='BRAND'?version:null,principalMinor,feeMinor,currency:'NGN',quoteHash:sourceKey,reservationLedgerId:ledgerId,brandAdjustmentId:adjusted?.id??null}});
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
    console.log('Reason refund draft migration and ledger guards passed on disposable PostgreSQL (no provider)');
  } finally {
    if(prisma) await prisma.$disconnect();
    if(created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
    await admin.end();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
