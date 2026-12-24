'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const fsSync=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const {Client}=require('pg');
const root=path.resolve(__dirname,'..');
const fixture='admits exactly one owner-approved fresh TEST gross capture and posts only its net through the existing worker';

async function main(){
  // No implicit DATABASE_URL, no dotenv, no inherited payment credentials.
  assert.equal(process.env.ISOLATED_REFUND_REHEARSAL,'true','Explicit isolated rehearsal consent required');
  assert(process.env.GITHUB_ACTIONS==='true' && process.env.CI==='true','Run only in the dedicated disposable CI service');
  const source=new URL(process.env.ISOLATED_REFUND_REHEARSAL_DATABASE_URL||'');
  assert(['postgresql:','postgres:'].includes(source.protocol) &&
    source.hostname==='127.0.0.1' && source.port==='5432' && source.username==='postgres' &&
    source.pathname==='/postgres' && !source.search && !source.hash,
    'Dedicated loopback PostgreSQL administrative database required');
  assert(!fsSync.existsSync(path.join(root,'.env'))&&!fsSync.existsSync(path.join(root,'prisma','.env')),
    'Use a clean checkout without environment files');
  const database='wiez_queue_validation_'+randomUUID().replaceAll('-','');
  const url=new URL(source);url.pathname='/'+database;
  url.searchParams.set('options','-c timezone=UTC');
  const adm=new Client({connectionString:source.toString()});
  const onlyEnv=Object.fromEntries(['PATH','HOME','TMPDIR','TEMP','TMP','LANG','LC_ALL','SystemRoot'].flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]]]));
  const isolatedEnv={...onlyEnv,CI:'true',NODE_ENV:'test',THREADLY_PRISMA_SKIP_SEED:'true',
    DATABASE_URL:url.toString(),QUEUE_TEST_DATABASE_URL:url.toString(),
    ISOLATED_REFUND_REHEARSAL_PG_PORT:String(source.port||5432),
    NODE_OPTIONS:'--require='+path.join(root,'scripts/isolated-refund-network-guard.cjs'),
  };
  const evidence={kind:'ISOLATED_MOCK_PROVIDER_REHEARSAL',passed:false,created:false,cleanupPassed:false,reportCleanupPassed:false,fixture,providerNetworkAllowed:false,sharedSitTouched:false};
  const run=(args)=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,args,{cwd:root,env:isolatedEnv,stdio:'inherit',windowsHide:true});
    const timer=setTimeout(()=>child.kill('SIGKILL'),180000);
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('close',code=>{clearTimeout(timer);resolve(code);});
  });
  const reportDir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'aru-refund-rehearsal-'));
  try {
    await adm.connect();
    await adm.query('CREATE DATABASE "'+database+'"');evidence.created=true;
    evidence.migrateExit=await run(['node_modules/prisma/build/index.js','migrate','deploy']);
    assert.equal(evidence.migrateExit,0,'Fresh isolated schema migration failed');
    const report=path.join(reportDir,'result.json');
    evidence.testExit=await run(['node_modules/jest/bin/jest.js','src/custom-orders/queue/custom-order-queue.integration.spec.ts','--runInBand','--testNamePattern',fixture,'--json','--outputFile='+report]);
    const result=JSON.parse(await fs.readFile(report,'utf8'));
    const selected=result.testResults.flatMap(s=>s.assertionResults).filter(t=>t.title===fixture);
    evidence.passed=evidence.testExit===0&&result.success&&selected.length===1&&selected[0].status==='passed'&&result.numPassedTests===1;
    assert(evidence.passed,'Exact isolated fixture did not pass');
  } finally{
    try {
      if(evidence.created){
        assert(/^wiez_queue_validation_[a-f0-9]{32}$/.test(database));
        await adm.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()',[database]);
        await adm.query('DROP DATABASE "'+database+'"');evidence.cleanupPassed=true;
      }
    } finally {
      try { await adm.end(); }
      finally {
        try { await fs.rm(reportDir,{recursive:true,force:true});evidence.reportCleanupPassed=true; }
        finally {
          console.log(JSON.stringify(evidence));
          if(!evidence.passed||!evidence.cleanupPassed||!evidence.reportCleanupPassed)process.exitCode=1;
        }
      }
    }
  }
}
main().catch(e=>{console.error(e instanceof assert.AssertionError?e.message:'Isolated rehearsal failed');process.exitCode=1;});
