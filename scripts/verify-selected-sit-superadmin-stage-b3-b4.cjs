const assert=require('node:assert/strict');
async function main(){
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  assert.equal(process.env.DATABASE_URL,'postgresql://postgres:ci-disposable-only@localhost:5432/postgres');
  assert.equal(process.env.REDIS_URL,'redis://localhost:6379');
  require('ts-node').register({transpileOnly:true});require('tsconfig-paths/register');
  await require('./selected-sit-superadmin-stage-b3-redis-scenarios.cjs')();
  console.log(JSON.stringify({proof:'SELECTED_SIT_SUPERADMIN_SHARED_REDIS_SETUP_AND_INGRESS',passed:true,cleanupPassed:true,providerActions:0}));
  await require('./selected-sit-superadmin-stage-b4-ingress-scenarios.cjs')();
  console.log(JSON.stringify({proof:'SELECTED_SIT_SUPERADMIN_MOUNTED_INGRESS',passed:true,providerActions:0}));
}
main().catch(()=>{console.error('Disposable selected setup transport scenarios failed (details withheld).');process.exitCode=1;});
