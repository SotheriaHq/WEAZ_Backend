/* Selected SIT existing-account reauthorization only. No normal auth cookies or storage. */
(() => {
  'use strict';
  const origin='https://api.weaz.me',path='/auth/selected-sit-setup-screen/reauthorize/';
  const $=id=>document.getElementById(id);
  let current=null, generation=0, paused=false;
  const correct=()=>location.origin===origin&&location.pathname===path&&!location.search&&!location.hash;
  const status=value=>{$('status').textContent=value;};
  const reset=()=>{$('confirm').reset();};
  const invalidate=()=>{generation++;current?.abort();current=null;};
  const clear=()=>{invalidate();reset();$('expires').textContent='';$('complete').hidden=true;$('confirm').hidden=false;$('confirm').querySelector('button').disabled=paused;};
  $('confirm').addEventListener('submit',async event=>{
    event.preventDefault();if(paused||current||!correct())return;
    const op=new AbortController();current=op;const g=++generation;
    const button=$('confirm').querySelector('button');button.disabled=true;
    const live=()=>!paused&&current===op&&generation===g&&!op.signal.aborted;
    try{
      const response=await fetch(origin+'/auth/selected-sit-setup/reauthorize/confirm',{
        method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',cache:'no-store',
        redirect:'error',referrerPolicy:'no-referrer',signal:op.signal,
        body:JSON.stringify({email:$('email').value,password:$('password').value,code:$('code').value}),
      });
      if(!response.ok||!live())throw Error('Unavailable');
      const data=await response.json();
      if(!live()||data?.ok!==true||data.next!=='SIGN_IN_AGAIN'||typeof data.expiresAt!=='string'||
          !Number.isFinite(Date.parse(data.expiresAt))||Date.parse(data.expiresAt)<=Date.now()||Date.parse(data.expiresAt)-Date.now()>7200000)throw Error('Unavailable');
      $('confirm').hidden=true;$('complete').hidden=false;$('expires').textContent='Authority expires: '+new Date(data.expiresAt).toLocaleString();
      status('Your verification is complete. Sign in again separately.');
    }catch{if(live())status('Reauthorization could not continue. Check your current password and authenticator code or retry later.');}
    finally{if(live()){reset();current=null;button.disabled=false;}}
  });
  window.addEventListener('pagehide',()=>{paused=true;clear();status('');});
  window.addEventListener('pageshow',event=>{if(!paused&&!event.persisted)return;paused=!correct();clear();status(paused?'This private page is unavailable here.':'Enter your existing account details privately.');});
  paused=!correct();clear();if(paused)status('This private page is unavailable here.');
})();
