/* Selected SIT owner setup only. No normal auth cookies or storage. */
(() => {
  'use strict';
  // Exact verified SIT Web and API origins; deployment still requires independent trusted authority.
  const ownerOrigin='https://api.weaz.me',apiOrigin=ownerOrigin;
  const $=id=>document.getElementById(id);
  const status=message=>{$('status').textContent=message;};
  let capability='',factorId='',busy=false,stage='password-request',generation=0,active=null,paused=false;
  const forms=['password-request','password-confirm','mailbox-request','mailbox-confirm','factor-begin','factor-confirm'];
  const correctLocation=()=>location.origin===ownerOrigin&&location.pathname==='/auth/selected-sit-setup-screen/'&&!location.search&&!location.hash;
  function show(id){stage=id;for(const name of forms) $(name).hidden=name!==id;$('cancel').hidden=id==='complete'||(id==='password-request'&&!busy&&!capability);}
  function clear(){capability='';factorId='';$('factor-key').textContent='';$('factor-private').hidden=true;$('codes').replaceChildren();$('complete').hidden=true;for(const name of forms)$(name).reset();show('password-request');}
  function setBusy(value){busy=value;for(const element of document.querySelectorAll('button')) element.disabled=value||paused;
    // Cancel remains available while a setup request is pending, even before a capability returns.
    $('cancel').hidden=stage==='complete'||(stage==='password-request'&&!busy&&!capability);
    $('cancel').disabled=paused;
  }
  function invalidate(){generation++;if(active)active.controller.abort();active=null;busy=false;}
  function start(lease=capability){invalidate();const op={generation,controller:new AbortController(),lease};active=op;setBusy(true);return op;}
  const current=op=>!paused&&active===op&&op.generation===generation&&!op.controller.signal.aborted;
  const requireCurrent=op=>{if(!current(op))throw new Error('Stale setup operation');};
  function finish(op){if(!current(op))return;active=null;setBusy(false);}
  async function call(op,route,body){
    requireCurrent(op);
    if(!correctLocation())throw new Error('Unavailable');
    const headers={'Content-Type':'application/json'};
    if(op.lease)headers['X-Aru-Selected-Setup-Capability']=op.lease;
    const response=await fetch(apiOrigin+'/auth/selected-sit-setup/'+route,{method:'POST',headers,
      body:JSON.stringify(body),credentials:'omit',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:op.controller.signal});
    requireCurrent(op);
    if(!response.ok)throw new Error('Unavailable');
    const data=await response.json();
    requireCurrent(op);
    if(!data||data.ok!==true)throw new Error('Unavailable');
    return data;
  }
  function bind(id,fn){$(id).addEventListener('submit',async event=>{event.preventDefault();if(paused||busy||stage!==id)return;const op=start();
    try{await fn(op);}catch{if(current(op))status('Setup could not continue. Check the latest code or retry later.');}
    finally{if(current(op)){$(id).reset();finish(op);}}});}
  const value=id=>$(id).value;
  const token=(v,prefix)=>typeof v==='string'&&new RegExp('^'+prefix+'\\.[a-f0-9-]{36}\\.[A-Za-z0-9_-]{43}$','i').test(v);
  bind('password-request',async op=>{await call(op,'password/request',{email:value('email')});requireCurrent(op);show('password-confirm');status('If the selected account is eligible, check your mailbox for the code.');});
  bind('password-confirm',async op=>{const data=await call(op,'password/confirm',{proof:value('password-proof'),password:value('new-password')});requireCurrent(op);
    if(data.next!=='VERIFY_MAILBOX'||!token(data.setupCapability,'sascapability1'))throw new Error('Unavailable');capability=data.setupCapability;show('mailbox-request');status('Request a separate code to verify your mailbox.');});
  bind('mailbox-request',async op=>{await call(op,'mailbox/request',{});requireCurrent(op);show('mailbox-confirm');status('Check your mailbox for the separate verification code.');});
  bind('mailbox-confirm',async op=>{const result=await call(op,'mailbox/confirm',{proof:value('mailbox-proof')});requireCurrent(op);if(result.next!=='ENROLL_FIRST_FACTOR')throw new Error('Unavailable');show('factor-begin');status('Set up your first authenticator.');});
  bind('factor-begin',async op=>{const result=await call(op,'factor/begin',{password:value('factor-password')});requireCurrent(op);
    if(typeof result.factorId!=='string'||!/^[a-f0-9-]{36}$/i.test(result.factorId)||typeof result.secret!=='string'||!/^[A-Z2-7]{32}$/.test(result.secret))throw new Error('Unavailable');
    factorId=result.factorId;$('factor-key').textContent=result.secret;$('factor-private').hidden=false;show('factor-confirm');status('Enter the current code from your authenticator.');});
  bind('factor-confirm',async op=>{const result=await call(op,'factor/confirm',{factorId,code:value('factor-code'),password:value('confirm-password')});requireCurrent(op);
    if(result.next!=='SIGN_IN_AGAIN'||!Array.isArray(result.recoveryCodes)||result.recoveryCodes.length!==10||
      !result.recoveryCodes.every(x=>typeof x==='string'&&/^[A-F0-9]{4}(?:-[A-F0-9]{4}){7}$/.test(x)))throw new Error('Unavailable');
    capability='';factorId='';$('factor-key').textContent='';$('factor-private').hidden=true;show('complete');$('complete').hidden=false;
    $('codes').replaceChildren(...result.recoveryCodes.map(code=>{const li=document.createElement('li');li.textContent=code;return li;}));status('Authenticator verified. Store the recovery codes privately.');});
  $('cancel').addEventListener('click',async()=>{if(paused)return;
    const lease=capability;invalidate();clear();setBusy(false);
    if(!lease){status('Local setup cleared. Any server setup lease expires automatically.');return;}
    const op=start(lease);try{const result=await call(op,'cancel',{});requireCurrent(op);if(result.next!=='RESTART_SETUP')throw new Error('Unavailable');status('Setup session cancelled.');}
    catch{if(current(op))status('Local setup cleared. The server operation may already have completed; any unused setup lease expires automatically.');}
    finally{finish(op);}
  });
  $('finish').addEventListener('click',()=>{if(paused)return;invalidate();clear();setBusy(false);status('Recovery codes cleared. Open the normal ARU sign-in page separately.');});
  window.addEventListener('pagehide',()=>{paused=true;invalidate();clear();status('');setBusy(false);});
  window.addEventListener('pageshow',event=>{if(!event.persisted&&!paused)return;invalidate();clear();paused=!correctLocation();setBusy(false);status(paused?'This private setup page is unavailable here.':'Setup was cleared. Start again if needed.');});
  clear();
  paused=!correctLocation();setBusy(false);if(paused)status('This private setup page is unavailable here.');
})();