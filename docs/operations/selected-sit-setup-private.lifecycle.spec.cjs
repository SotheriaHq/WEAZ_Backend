/* Private mounted lifecycle regression; run only in reviewed isolated browser CI, no live network. */
const { test, expect }=require('@playwright/test');
const path=require('node:path');
const root=__dirname;
const url='https://api.weaz.me/auth/selected-sit-setup-screen/';
const password='SyntheticVaultFixture123!';
const proof='saspassword1.12345678-1234-1234-1234-123456789012.'+'A'.repeat(43);
const mailbox='sasmailbox1.12345678-1234-1234-1234-123456789012.'+'B'.repeat(43);
const cap='sascapability1.12345678-1234-1234-1234-123456789012.'+'C'.repeat(43);
const key='J'.repeat(32);
const factorId='12345678-1234-1234-1234-123456789012';
const codes=Array.from({length:10},(_,i)=>'ABCD-EFAB-CDEF-ABCD-0123-4567-890A-000'+i);
test.beforeEach(async ({page,context})=>{
  // Fulfill every request in isolated Playwright. No live origin or external provider reached.
  await context.route('**/*',async route=>{
    const req=route.request(),u=req.url();
    const fixtures={
      [url]:'selected-sit-setup-private.html',
      [url+'selected-sit-setup-private.css']:'selected-sit-setup-private.css',
      [url+'selected-sit-setup-private.js']:'selected-sit-setup-private.js',
      [url+'reauthorize/']:'selected-sit-reauthorize-private.html',
      [url+'reauthorize/selected-sit-reauthorize-private.js']:'selected-sit-reauthorize-private.js'
    };
    if(u===url+'away')return route.fulfill({contentType:'text/html',body:'<p>Away fixture</p>'});
    const name=fixtures[u];if(!name)return route.abort();
    return route.fulfill({path:path.join(root,name),contentType:name.endsWith('.html')?'text/html':name.endsWith('.css')?'text/css':'application/javascript',
      headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});
  });
  await page.addInitScript(({cap,key,factorId,codes})=>{
    const results={'password/request':{ok:true},'password/confirm':{ok:true,next:'VERIFY_MAILBOX',setupCapability:cap},
      'mailbox/request':{ok:true},'mailbox/confirm':{ok:true,next:'ENROLL_FIRST_FACTOR'},
      'factor/begin':{ok:true,factorId,secret:key},'factor/confirm':{ok:true,next:'SIGN_IN_AGAIN',recoveryCodes:codes},cancel:{ok:true,next:'RESTART_SETUP'},
      'reauthorize/confirm':{ok:true,next:'SIGN_IN_AGAIN',expiresAt:new Date(Date.now()+120000).toISOString()}};
    window.fixture={held:null,holdRoute:null,holdAt:'fetch',calls:[],release:null};
    // Deliberately ignore abort completion: real fetch may race with cancellation or parsing.
    window.fetch=async (url,options)=>{
      const route=url.split('/auth/selected-sit-setup/')[1];
      if(!results[route])throw Error('Unexpected network request');
      window.fixture.calls.push({route,signal:options.signal,hasCapability:!!options.headers['X-Aru-Selected-Setup-Capability'],credentials:options.credentials});
      const hold=async at=>{if(window.fixture.holdRoute===route&&window.fixture.holdAt===at){
        window.fixture.held=route;await new Promise(resolve=>{window.fixture.release=resolve;});}};
      await hold('fetch');return {ok:true,json:async()=>{await hold('json');return results[route];}};
    };
  },{cap,key,factorId,codes});
  await page.goto(url);
});
const fill=(p,id,v)=>p.locator('#'+id).fill(v);
const submit=(p,id)=>p.locator('#'+id+' button').click();
async function start(page){
  await fill(page,'email','fixture@example.invalid');await submit(page,'password-request');await expect(page.locator('#password-confirm')).toBeVisible();
}
async function passwordStep(page){
  await fill(page,'password-proof',proof);await fill(page,'new-password',password);await submit(page,'password-confirm');
}
async function toFactor(page){
  await start(page);await passwordStep(page);await expect(page.locator('#mailbox-request')).toBeVisible();
  await submit(page,'mailbox-request');await expect(page.locator('#mailbox-confirm')).toBeVisible();
  await fill(page,'mailbox-proof',mailbox);await submit(page,'mailbox-confirm');await expect(page.locator('#factor-begin')).toBeVisible();
}
async function beginFactor(page){
  await fill(page,'factor-password',password);await submit(page,'factor-begin');
}
async function hold(page,route,at='fetch'){await page.evaluate(({route,at})=>{window.fixture.holdRoute=route;window.fixture.holdAt=at;},{route,at});}
async function pending(page,route){await expect.poll(()=>page.evaluate(()=>window.fixture.held)).toBe(route);}
async function release(page){
  await page.evaluate(async()=>{window.fixture.release();await new Promise(resolve=>setTimeout(resolve,0));});
}
async function hideAndRestore(page){
  await page.evaluate(()=>{
    window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
  });
}
async function clean(page){
  await expect(page.locator('#password-request')).toBeVisible();
  await expect(page.locator('#factor-key')).toHaveText('');
  await expect(page.locator('#codes li')).toHaveCount(0);
  await expect(page.locator('#complete')).toBeHidden();
  await expect(page.locator('#mailbox-request')).toBeHidden();
  await expect(page.locator('#factor-confirm')).toBeHidden();
}
test('late password proof cannot restore capability after pagehide/pageshow',async({page})=>{
  await start(page);await hold(page,'password/confirm');await passwordStep(page);await pending(page,'password/confirm');
  await hideAndRestore(page);
  expect(await page.evaluate(()=>window.fixture.calls.at(-1).signal.aborted)).toBe(true);
  await release(page);await clean(page);
  await fill(page,'email','next@example.invalid');await submit(page,'password-request');
  expect(await page.evaluate(()=>window.fixture.calls.at(-1).hasCapability)).toBe(false);
});
test('late TOTP key cannot revive or reset new state after cancellation',async({page})=>{
  await toFactor(page);await hold(page,'factor/begin','json');await beginFactor(page);await pending(page,'factor/begin');
  await page.locator('#cancel').click();
  await expect(page.locator('#status')).toHaveText('Setup session cancelled.');
  await fill(page,'email','new@example.invalid');
  await release(page);await clean(page);
  await expect(page.locator('#email')).toHaveValue('new@example.invalid');
  expect(await page.evaluate(()=>window.fixture.calls.find(c=>c.route==='factor/begin').signal.aborted)).toBe(true);
});
test('late activation response cannot repopulate recovery codes after pagehide',async({page})=>{
  await toFactor(page);await beginFactor(page);await expect(page.locator('#factor-confirm')).toBeVisible();
  await hold(page,'factor/confirm','json');await fill(page,'factor-code','123456');await fill(page,'confirm-password',password);
  await submit(page,'factor-confirm');await pending(page,'factor/confirm');
  await hideAndRestore(page);await release(page);await clean(page);
  expect(await page.evaluate(()=>window.fixture.calls.find(c=>c.route==='factor/confirm').signal.aborted)).toBe(true);
});
test('actual navigation away and Back never restores pending secret',async({page})=>{
  await toFactor(page);await hold(page,'factor/begin');await beginFactor(page);await pending(page,'factor/begin');
  await page.goto(url+'away');await page.goBack();await clean(page);
  const hasPending=await page.evaluate(()=>typeof window.fixture.release==='function');
  if(hasPending){await release(page);await clean(page);}
});

test('reauthorization private screen clears credentials after success and issues no session',async({page})=>{
  await page.goto(url+'reauthorize/');await fill(page,'email','fixture@example.invalid');await fill(page,'password',password);await fill(page,'code','123456');
  await submit(page,'confirm');await expect(page.locator('#complete')).toBeVisible();
  await expect(page.locator('#password')).toHaveValue('');await expect(page.locator('#code')).toHaveValue('');
  expect(await page.evaluate(()=>{const c=window.fixture.calls.at(-1);return {route:c.route,capability:c.hasCapability,credentials:c.credentials,storage:localStorage.length+sessionStorage.length};})).toEqual({route:'reauthorize/confirm',capability:false,credentials:'omit',storage:0});
});
test('late reauthorization response cannot restore UI or credentials after pagehide',async({page})=>{
  await page.goto(url+'reauthorize/');await hold(page,'reauthorize/confirm','json');await fill(page,'email','fixture@example.invalid');await fill(page,'password',password);await fill(page,'code','123456');await submit(page,'confirm');await pending(page,'reauthorize/confirm');
  await hideAndRestore(page);await release(page);await expect(page.locator('#complete')).toBeHidden();
  await expect(page.locator('#confirm')).toBeVisible();await expect(page.locator('#email')).toHaveValue('');await expect(page.locator('#password')).toHaveValue('');await expect(page.locator('#code')).toHaveValue('');
  expect(await page.evaluate(()=>window.fixture.calls.at(-1).signal.aborted)).toBe(true);
});
