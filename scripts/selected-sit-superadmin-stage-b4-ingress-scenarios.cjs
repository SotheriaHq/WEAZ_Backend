const assert=require('node:assert/strict');
const express=require('express');
const { createSelectedSitSetupIngress }=require('../src/auth/access/selected-sit-setup-ingress');
module.exports=async()=>{
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_ENV_FENCE');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.SELECTED_SIT_SUPERADMIN_DISPOSABLE_TEST,'1');
  assert.equal(process.env.DATABASE_URL,'postgresql://postgres:ci-disposable-only@localhost:5432/postgres');
  const flags=['APP_ENV','SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED','SELECTED_SIT_SUPERADMIN_BINDING_ENABLED','SELECTED_SIT_SUPERADMIN_SETUP_ENABLED',
    'SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED','SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED','EMAIL_OUTBOX_ENCRYPT_BODIES'];
  const saved=Object.fromEntries(flags.map(key=>[key,process.env[key]]));
  Object.assign(process.env,Object.fromEntries(flags.map(key=>[key,key==='APP_ENV'?'sit':'true'])));
  console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_MOUNTED_INGRESS_SETUP');
  const app=express();app.set('trust proxy','loopback');
  let charged=0,called=0,limit=true,ordinary=0;
  const ingress=createSelectedSitSetupIngress({ownerOrigin:'https://fixture.example.invalid',trustedProxyPeers:['127.0.0.1'],
    limiter:{admit:async()=>{charged++;return limit;}},
    boundary:{execute:async input=>{called++;assert.equal(input.route,'password/request');assert.deepEqual(input.body,{email:'fixture@example.invalid'});return {ok:true};}}});
  app.use(ingress);
  app.use((_req,res)=>{ordinary++;res.status(299).end();});
  let server;
  try{
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_LOCAL_SERVER_START');
    server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    const base='http://127.0.0.1:'+server.address().port,route='/auth/selected-sit-setup/password/request';
    const headers={'origin':'https://fixture.example.invalid','content-type':'application/json','x-forwarded-proto':'https'};
    const post=(body,extra={},path=route)=>fetch(base+path,{method:'POST',headers:{...headers,...extra},body,redirect:'error'});
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_EXACT_ALLOWED_REQUEST');
    const good=await post(JSON.stringify({email:'fixture@example.invalid'}));
    assert.equal(good.status,200);assert.deepEqual(await good.json(),{ok:true});assert.equal(good.headers.get('cache-control'),'private, no-store');
    assert.equal(good.headers.get('access-control-allow-origin'),'https://fixture.example.invalid');
    assert.equal(good.headers.get('access-control-allow-credentials'),null);
    assert.equal(called,1);assert.equal(charged,1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_MALFORMED_BODY_LIMIT');
    const malformed=await post('{bad');assert.equal(malformed.status,200);assert.equal(called,1);assert.equal(charged,2);
    const oversized=await post('x'.repeat(2049));assert.equal(oversized.status,200);assert.equal(called,1);assert.equal(charged,3);
    const chunked=new ReadableStream({start(ctrl){ctrl.enqueue(new TextEncoder().encode('x'.repeat(2049)));ctrl.close();}});
    const stream=await fetch(base+route,{method:'POST',headers,body:chunked,duplex:'half'});assert.equal(stream.status,200);assert.equal(called,1);assert.equal(charged,4);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_ORIGIN_AUTH_QUERY_CASE_DENIAL');
    const wrong=await post('{}',{origin:'https://wrong.example.invalid'});assert.equal(wrong.headers.get('access-control-allow-origin'),null);
    await post('{}',{authorization:'Bearer invalid'});await post('{}',{cookie:'x=bad'});await post('{}',{},route+'?proof=bad');
    await post('{}',{},'/AUTH/SELECTED-SIT-SETUP/password/request');assert.equal(called,1);assert.equal(charged,9);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_ALIAS_NO_FALLTHROUGH');
    const http=require('node:http');
    const rawAlias=(path)=>new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port:server.address().port,method:'POST',path,headers:{...headers,'content-length':2}},res=>{
        res.resume();res.on('end',()=>resolve(res.statusCode));
      });req.on('error',reject);req.end('{}');
    });
    for(const alias of ['/\u002561uth/selected-sit-setup/password/request',
      '/auth\u00252fselected-sit-setup/password/request','/auth//selected-sit-setup/password/request',
      '/auth/\u00252573elected-sit-setup/password/request','/auth/a/../selected-sit-setup/password/request']){
      assert.equal(await rawAlias(alias),200);
    }
    assert.equal(called,1);assert.equal(ordinary,0);assert.equal(charged,14);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_CORS_PREFLIGHT');
    const preflight=await fetch(base+route,{method:'OPTIONS',headers:{...headers,'access-control-request-method':'POST',
      'access-control-request-headers':'content-type,x-aru-selected-setup-capability'}});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-credentials'),null);
    const badPreflight=await fetch(base+route,{method:'OPTIONS',headers:{...headers,'access-control-request-method':'POST',
      'access-control-request-headers':'authorization'}});
    assert.equal(badPreflight.status,200);assert.equal(badPreflight.headers.get('access-control-allow-headers'),null);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_RATE_DENIAL');
    limit=false;await post(JSON.stringify({email:'fixture@example.invalid'}));assert.equal(called,1);
    console.log('[SELECTED_SIT_DISPOSABLE_PHASE] B4_DISABLED_UNRELATED_ROUTE');
    delete process.env.SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED;
    const disabled=await post('{}');assert.equal(disabled.status,404);assert.equal(called,1);
    const unrelated=await fetch(base+'/ordinary');assert.equal(unrelated.status,299);assert.equal(ordinary,1);
  }finally{
    if(server)await new Promise(resolve=>{server.close(resolve);server.closeAllConnections?.();});
    for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;
  }
};