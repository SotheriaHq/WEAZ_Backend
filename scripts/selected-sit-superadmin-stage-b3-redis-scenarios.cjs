const assert = require('node:assert/strict');
const { createHmac, createHash, randomBytes, randomUUID } = require('node:crypto');
const { ConfigService } = require('@nestjs/config');
const Redis = require('ioredis');
const { RedisThrottlerStorage } = require('../src/auth/guard/redis-throttler.storage');
const { SelectedSitSetupRequestLimiter, SelectedSitSetupRequestBoundary } = require('../src/auth/access/selected-sit-setup-request-boundary');
const { SelectedSitSetupController } = require('../src/auth/access/selected-sit-setup.controller');
const { SelectedSitSetupIngressLimiter } = require('../src/auth/access/selected-sit-setup-ingress');

async function cleanupCounters(direct, keys) {
  if (!keys.size) return;
  assert([...keys].every(key=>/^wiez:throttle:v1:[a-f0-9]{64}$/.test(key)),'Only exact test counter keys may be cleaned');
  // Fail closed rather than reconnect to an unverified instance or silently skip cleanup.
  assert.equal(direct.status,'ready','Redis cleanup connection unavailable');
  await direct.del(...keys);
  assert.equal(direct.status,'ready','Redis cleanup connection lost');
  assert.equal(await direct.exists(...keys),0,'Exact disposable Redis counter cleanup');
  assert.equal(direct.status,'ready','Redis cleanup verification connection lost');
}

module.exports = async () => {
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_ENV_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  assert.equal(process.env.DATABASE_URL,'postgresql://postgres:ci-disposable-only@localhost:5432/postgres');
  assert.equal(process.env.REDIS_URL,'redis://localhost:6379');
  // Only exact isolated workflow service; explicit config ignores inherited host/db/password settings.
  const config = new ConfigService({ REDIS_URL:'redis://localhost:6379/0' });
  const direct = new Redis({ host:'localhost',port:6379,db:0,lazyConnect:true,enableOfflineQueue:false,
    connectTimeout:1000,maxRetriesPerRequest:1,commandTimeout:1000 });
  const store = new RedisThrottlerStorage(config);
  const otherStore = new RedisThrottlerStorage(config);
  const original = {};
  const flags = ['APP_ENV','SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED','SELECTED_SIT_SUPERADMIN_BINDING_ENABLED',
    'SELECTED_SIT_SUPERADMIN_SETUP_ENABLED','SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED','SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED','EMAIL_OUTBOX_ENCRYPT_BODIES'];
  for (const f of flags) original[f] = process.env[f];
  Object.assign(process.env,Object.fromEntries(flags.map(f=>[f,f==='APP_ENV'?'sit':'true'])));
  const cleanup = new Set();
  const make = (storage=store,key=randomBytes(32)) => {
    const digest = value => createHmac('sha256',key).update(value).digest('hex');
    const name = 'selected-sit-superadmin-owner-setup-v1:' + digest('fixed-namespace');
    const record = { increment: (...args) => {
      assert.equal(args[4],name);
      cleanup.add('wiez:throttle:v1:'+createHash('sha256').update(name+':'+args[0]).digest('hex'));
      return storage.increment(...args);
    }};
    return { limiter: new SelectedSitSetupRequestLimiter(record,key), key, record };
  };
  try {
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_CLEANUP_NEGATIVE_MOCKS');
    const negativeKeys=new Set(['wiez:throttle:v1:'+'a'.repeat(64)]);
    let disconnectedCalls=0;
    await assert.rejects(cleanupCounters({status:'end',del:async()=>{disconnectedCalls++;},exists:async()=>{disconnectedCalls++;}},negativeKeys),/cleanup connection unavailable/);
    assert.equal(disconnectedCalls,0,'Disconnected cleanup cannot claim success or issue unknown commands');
    const loss={status:'ready',del:async()=>{loss.status='end';},exists:async()=>{disconnectedCalls++;}};
    await assert.rejects(cleanupCounters(loss,negativeKeys),/cleanup connection lost/);
    assert.equal(disconnectedCalls,0,'Connection loss during deletion must prevent false verification');
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_DIRECT_CONNECT');
    await direct.connect();
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_SHARED_PHASE_BUDGET');
    const shared = make(); const second = make(otherStore,shared.key);
    const results = await Promise.all(Array.from({length:12},(_,i)=>(i%2?shared:second).limiter.admit('factor/confirm','127.0.0.'+(i+1),randomUUID())));
    assert.equal(results.filter(Boolean).length,5,'Global phase ceiling across IPs, rotated credentials and instances');
    assert.equal(await shared.limiter.admit('factor/begin','127.0.0.99',randomUUID()),false,'Same budget across begin and confirm');
    assert.equal(await shared.limiter.admit('mailbox/confirm','127.0.0.99',randomUUID()),true,'Independent purpose still available');
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_SHARED_INGRESS_BUDGET');
    const ingressKey=randomBytes(32);
    const ingressName='selected-sit-superadmin-ingress-v1:'+createHmac('sha256',ingressKey).update('fixed-namespace').digest('hex');
    const ingress=storage=>new SelectedSitSetupIngressLimiter({increment:(...args)=>{
      assert.equal(args[4],ingressName);
      cleanup.add('wiez:throttle:v1:'+createHash('sha256').update(ingressName+':'+args[0]).digest('hex'));
      return storage.increment(...args);
    }},ingressKey);
    const a=ingress(store),b=ingress(otherStore);
    const ingressResults=await Promise.all(Array.from({length:13},(_,i)=>(i%2?a:b).admit('127.0.0.'+(i+1),'password/request')));
    assert.equal(ingressResults.filter(Boolean).length,12,'Shared pre-parser ceiling across replicas and IPs');
    assert.equal(await a.admit('127.0.0.99','password/request'),false);
    assert.equal(await b.admit('127.0.0.99','invalid'),true);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_COUNTER_TTLS');
    const ttls = await Promise.all([...cleanup].map(key=>direct.pttl(key)));
    assert(ttls.every(ttl=>ttl>0 && ttl<=900000));
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_STORAGE_FAILURE_DENIAL');
    const failClosed = new SelectedSitSetupRequestLimiter({ increment: async()=>{throw new Error('Unavailable');}},randomBytes(32));
    assert.equal(await failClosed.admit('factor/confirm','127.0.0.1','fixture'),false);

    let calls = 0;
    const setup = { requestPasswordProof: async()=>{calls++}, confirmPasswordProof: async()=>{calls++;return {next:'VERIFY_MAILBOX'}},
      requestMailboxProof: async()=>{calls++;throw new Error('fixture invalid')},confirmMailboxProof: async()=>{calls++;throw new Error('fixture invalid')},
      cancel: async()=>{calls++;return {next:'RESTART_SETUP'}} };
    const factor = { beginTotp: async()=>{calls++;throw new Error('fixture invalid')},confirmTotp: async()=>{calls++;throw new Error('fixture invalid')} };
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_MALFORMED_RECEIPTS');
    const valid = { totalHits:1,isBlocked:false,timeToExpire:900,timeToBlockExpire:0 };
    const invalidResults = [null,{}, {...valid,isBlocked:undefined},{...valid,isBlocked:0},{...valid,isBlocked:true},
      {...valid,timeToExpire:undefined},{...valid,timeToExpire:NaN},{...valid,timeToExpire:Infinity},
      {...valid,timeToExpire:0},{...valid,timeToExpire:901},{...valid,timeToExpire:0.5},
      {...valid,timeToBlockExpire:undefined},{...valid,timeToBlockExpire:NaN},{...valid,timeToBlockExpire:1},
      {...valid,totalHits:undefined},{...valid,totalHits:NaN},{...valid,totalHits:0},{...valid,totalHits:31}];
    for (const bad of invalidResults) {
      let charge = 0;
      const malformedLimiter = new SelectedSitSetupRequestLimiter({ increment:async()=>++charge===2?bad:valid },randomBytes(32));
      const malformedBoundary = new SelectedSitSetupRequestBoundary(malformedLimiter,setup,factor,'https://fixture.example.invalid');
      const malformedResult = await malformedBoundary.execute({route:'password/request',ip:'127.0.0.1',secure:true,
        origin:'https://fixture.example.invalid',contentType:'application/json',queryPresent:false,
        capabilityHeader:undefined,ordinaryAuthPresent:false,body:{email:'synthetic@example.invalid'}});
      assert.equal(malformedResult.ok,true,'Request remains neutral');
      assert.equal(calls,0,'Malformed Redis result must stop before service');
      assert.equal(charge,2,'No further keys charged after malformed result');
    }
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_CONTROLLER_REQUESTS');
    const boundary = new SelectedSitSetupRequestBoundary(make().limiter,setup,factor,'https://fixture.example.invalid');
    const controller = new SelectedSitSetupController(boundary);
    const req = { ip:'127.0.0.1',secure:true,headers:{origin:'https://fixture.example.invalid','content-type':'application/json'},originalUrl:'/auth/selected-sit-setup/password/request' };
    const initial = await controller.passwordRequest(req,{email:'synthetic@example.invalid'});
    assert.equal(initial.ok,true); assert.equal(calls,1);
    assert.deepEqual(await controller.passwordRequest(req,{email:'bad'}),initial); assert.equal(calls,1);
    assert.deepEqual(await controller.passwordRequest({...req,headers:{...req.headers,authorization:'Bearer not-used'}},{email:'synthetic@example.invalid'}),initial); assert.equal(calls,1);
    assert.deepEqual(await controller.passwordRequest({...req,originalUrl:req.originalUrl+'?proof=not-allowed'},{email:'synthetic@example.invalid'}),initial); assert.equal(calls,1);
    assert.deepEqual(await controller.passwordRequest({...req,secure:false},{email:'synthetic@example.invalid'}),initial); assert.equal(calls,1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_MALFORMED_CROSS_BOUNDARY');
    const malformed = await controller.mailboxConfirm(req,{proof:'invalid'});
    assert.equal(malformed.ok,false); assert.equal(calls,1);
    const cap = 'sascapability1.'+randomUUID()+'.'+randomBytes(32).toString('base64url');
    const capReq = {...req,headers:{...req.headers,'x-aru-selected-setup-capability':cap}};
    assert.deepEqual(await controller.mailboxRequest(capReq,{}), malformed); assert.equal(calls,2);
    assert.deepEqual(await controller.mailboxRequest({...capReq,headers:{...capReq.headers,origin:'https://wrong.example.invalid'}},{}),malformed); assert.equal(calls,2);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B3_DISABLED_ROUTE_DENIAL');
    delete process.env.SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED;
    assert.deepEqual(await controller.cancel(capReq,{}),malformed); assert.equal(calls,2);
    assert(cleanup.size>0,'Actual disposable Redis counters must have been created');
    return true;
  } finally {
    store.onModuleDestroy(); otherStore.onModuleDestroy();
    try {
      await cleanupCounters(direct,cleanup);
    } finally {
      direct.disconnect();
      for (const f of flags) if (original[f]===undefined) delete process.env[f]; else process.env[f]=original[f];
    }
  }
};
