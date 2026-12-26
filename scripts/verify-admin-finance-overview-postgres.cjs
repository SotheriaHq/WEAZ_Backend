const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {Client}=require('pg');
const {PrismaClient}=require('@prisma/client');
const {PrismaPg}=require('@prisma/adapter-pg');
require('dotenv').config({quiet:true});
require('ts-node').register({transpileOnly:true});
require('tsconfig-paths/register');
const {AdminFinanceService}=require('../src/admin/finance/admin-finance.service');
const {ReconciliationService}=require('../src/finance/reconciliation.service');
const {FinancialDocumentsService}=require('../src/finance/financial-documents.service');

async function main(){
  const source=new URL(process.env.DATABASE_URL||'');
  assert(['localhost','127.0.0.1','[::1]'].includes(source.hostname),'Loopback disposable database required');
  const database='wiez_finance_overview_'+randomUUID().replaceAll('-','');
  const adminURL=new URL(source);adminURL.pathname='/postgres';
  const testURL=new URL(source);testURL.pathname='/'+database;
  const admin=new Client({connectionString:adminURL.toString()});
  await admin.connect();let created=false,prisma;
  try{
    await admin.query(`CREATE DATABASE "${database}"`);created=true;
    const migration=spawnSync(process.execPath,['node_modules/prisma/build/index.js','migrate','deploy'],{cwd:require('node:path').resolve(__dirname,'..'),env:{...process.env,DATABASE_URL:testURL.toString(),THREADLY_PRISMA_SKIP_SEED:'true'},stdio:'ignore'});
    assert.equal(migration.status,0,'Disposable schema migration');
    const queries=[];prisma=new PrismaClient({adapter:new PrismaPg({connectionString:testURL.toString(),max:10}),log:[{emit:'event',level:'query'}]});
    prisma.$on('query',event=>queries.push(event.query));
    const ownerId=randomUUID(),brandId=randomUUID();
    await prisma.user.create({data:{id:ownerId,username:ownerId,email:ownerId+'@example.invalid'}});
    await prisma.brand.create({data:{id:brandId,ownerId,name:'Disposable finance overview'}});
    const common={provider:'PAYSTACK',providerMode:'test',paymentMethod:'PAYSTACK',currency:'NGN',settlementCurrency:'NGN',orderIds:[]};
    await prisma.paymentAttempt.createMany({data:[{...common,reference:'overview-'+randomUUID(),amount:97500,settlementAmount:97500,status:'PAID'},{...common,reference:'overview-'+randomUUID(),amount:99086.30,status:'PROCESSING'}]});
    await prisma.payout.createMany({data:[{id:randomUUID(),brandId,amount:1000,currency:'NGN',status:'PAID'},{id:randomUUID(),brandId,amount:2000,currency:'NGN',status:'PENDING_APPROVAL'}]});
    const run=await prisma.reconciliationRun.create({data:{scope:'PAYMENTS',status:'COMPLETED'}});
    await prisma.reconciliationItem.create({data:{runId:run.id,status:'DISCREPANCY',referenceType:'PaymentAttempt',summary:'Disposable discrepancy'}});
    await prisma.financialDocument.create({data:{type:'BUYER_RECEIPT',documentNumber:'OV-'+randomUUID(),currency:'NGN',grossAmount:97500}});
    const service=new AdminFinanceService(prisma,{}, {},new ReconciliationService(prisma),new FinancialDocumentsService(prisma),{}, {},{}, {},{});
    const logs=[];service.overviewLogger={error:message=>logs.push(message)};
    const read=async()=>{
      queries.length=0;
      const result=await service.getOverview();
      const selects=queries.filter(q=>/^\s*SELECT\b/i.test(q)).length;
      assert(selects>0&&selects<=20,`Admin finance overview issued ${selects} SELECTs`);
      assert(!queries.some(q=>/^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(q)),'Overview must not mutate data');
      assert.equal(result.gmv,97500,'PROCESSING gross is not paid GMV');
      assert.equal(result.totalPayouts,1000);
      assert.equal(result.pendingPayouts,1);
      assert.equal(result.settlementState.payoutPendingFunds,2000);
      assert.equal(result.unresolvedReconciliationItems,1);
      assert.equal(result.recentRuns.length,1);
      assert.equal(result.recentDocuments.length,1);
      assert.equal(result.queuedCustomHeldAmount,0);
      assert.equal(result.pendingRefundAmount,0);
      return selects;
    };
    const first=await read(),second=await read();
    assert.deepEqual(logs,[]);
    const diagnosticError=new Error('synthetic private payload not for logs');
    await assert.rejects(service.readOverview('recent-financial-documents',()=>Promise.reject(diagnosticError)),error=>error===diagnosticError);
    assert.deepEqual(logs,['Admin finance overview read failed: recent-financial-documents']);
    assert.equal(await prisma.paymentAttempt.count(),2);
    assert.equal(await prisma.payout.count(),2);
    assert.equal(await prisma.reconciliationItem.count(),1);
    console.log(JSON.stringify({passed:true,selects:[first,second],readOnly:true,evidence:'Actual migrated PostgreSQL overview twice preserves paid-only totals and unresolved count, logs only failing query name and preserves original error.'}));
  }finally{
    if(prisma)await prisma.$disconnect();
    if(created){assert(/^wiez_finance_overview_[a-f0-9]{32}$/.test(database));await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);await admin.query(`DROP DATABASE "${database}"`);}
    await admin.end();
  }
}
main().catch(error=>{console.error(error instanceof assert.AssertionError?error.message:error.code||error.name||'Overview fixture failed');process.exitCode=1;});
