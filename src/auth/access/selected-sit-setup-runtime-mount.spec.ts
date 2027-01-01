import { selectedSetupRuntimeConfig, createSelectedSetupRuntimeHandler } from './selected-sit-setup-runtime-mount';
import { sentryScrubHooks } from '../../common/observability/sentry-scrub';

describe('selected SIT setup runtime mount',()=>{
  const enabled={APP_ENV:'sit',SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED:'true',SELECTED_SIT_SUPERADMIN_BINDING_ENABLED:'true',
    SELECTED_SIT_SUPERADMIN_SETUP_ENABLED:'true',SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED:'true',
    SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED:'true',EMAIL_OUTBOX_ENCRYPT_BODIES:'true',SELECTED_SIT_SETUP_EDGE_VERIFIED:'true',
    APP_HOST:'127.0.0.1',TRUST_PROXY:'1',SELECTED_SIT_SETUP_LIMITER_KEY:Buffer.alloc(32,1).toString('base64'),
    EMAIL_OUTBOX_BODY_KEY:Buffer.alloc(32,2).toString('base64')};
  it('requires explicit SIT flags and exact edge/keys; never enables ordinary environments',()=>{
    expect(selectedSetupRuntimeConfig({APP_ENV:'sit'})).toBeNull();
    expect(selectedSetupRuntimeConfig({...enabled,APP_ENV:'production'})).toBeNull();
    expect(selectedSetupRuntimeConfig({...enabled,SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED:'false'})).toBeNull();
    expect(()=>selectedSetupRuntimeConfig({...enabled,SELECTED_SIT_SETUP_EDGE_VERIFIED:'false'})).toThrow();
    expect(()=>selectedSetupRuntimeConfig({...enabled,APP_HOST:'0.0.0.0'})).toThrow();
    expect(()=>selectedSetupRuntimeConfig({...enabled,TRUST_PROXY:'true',SELECTED_SIT_SETUP_LIMITER_KEY:'bad'})).toThrow();
    expect(()=>selectedSetupRuntimeConfig({...enabled,EMAIL_OUTBOX_BODY_KEY:'bad'})).toThrow();
    expect(selectedSetupRuntimeConfig(enabled)).toEqual(Buffer.alloc(32,1));
  });
  it('denies disabled routes and aliases without ordinary fallthrough',()=>{
    const headers:Record<string,string>={};
    const end=jest.fn(),res:any={setHeader:(k:string,v:string)=>{headers[k]=v;},status:jest.fn().mockReturnThis(),end};
    const next=jest.fn();
    const middleware=createSelectedSetupRuntimeHandler(null,new Map());
    for(const path of ['/auth/selected-sit-setup/password/request','/AUTH/SELECTED-SIT-SETUP-SCREEN/','/auth/%73elected-sit-setup/password/request']){
      middleware({originalUrl:path} as any,res,next);expect(res.status).toHaveBeenLastCalledWith(404);
    }
    expect(next).not.toHaveBeenCalled();expect(headers['Cache-Control']).toContain('no-store');
    middleware({originalUrl:'/ordinary'} as any,res,next);expect(next).toHaveBeenCalledTimes(1);
  });
  it('drops selected private setup error and transaction telemetry entirely',()=>{
    expect(sentryScrubHooks.beforeSend({request:{url:'https://api.weaz.me/auth/selected-sit-setup/password/confirm'}} as any)).toBeNull();
    expect(sentryScrubHooks.beforeSendTransaction({transaction:'POST /auth/selected-sit-setup/factor/confirm'} as any)).toBeNull();
    expect(sentryScrubHooks.beforeSend({request:{url:'https://api.weaz.me/ordinary'}} as any)).not.toBeNull();
    const alias='https://api.weaz.me/auth/%252573elected-sit-setup/factor/confirm';
    const secret='opaque-fixture-secret-not-a-real-proof';
    expect(sentryScrubHooks.beforeSend({request:{url:alias,data:{password:secret},headers:{'x-aru-selected-setup-capability':secret}}} as any)).toBeNull();
    expect(sentryScrubHooks.beforeSendTransaction({transaction:'POST '+alias,extra:{proof:secret}} as any)).toBeNull();
    const span=sentryScrubHooks.beforeSendSpan({description:'POST '+alias,data:{body:secret,capability:secret}} as any);
    expect(span).toMatchObject({description:'selected-setup-private',data:{}});expect(JSON.stringify(span)).not.toContain(secret);
    expect(sentryScrubHooks.beforeBreadcrumb({message:'POST '+alias,data:{capability:secret}} as any)).toBeNull();
    expect(sentryScrubHooks.beforeSendLog({message:'selected request',attributes:{url:alias,capability:secret}} as any)).toBeNull();
    const ordinary=sentryScrubHooks.beforeSend({request:{url:'https://api.weaz.me/ordinary',data:{password:secret},headers:{'x-aru-selected-setup-capability':secret}},extra:{capability:secret}} as any);
    expect(JSON.stringify(ordinary)).not.toContain(secret);
  });
});
