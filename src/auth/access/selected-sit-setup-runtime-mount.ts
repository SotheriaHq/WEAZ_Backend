import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, RequestHandler, Response } from 'express';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isIP } from 'node:net';
import { selectedSetupPathFamily } from 'src/common/http/selected-sit-setup-path';
import { PrismaService } from 'src/prisma/prisma.service';
import { PasswordService } from 'src/auth/helper/password.service';
import { EmailService } from 'src/email/email.service';
import { RedisThrottlerStorage } from '../guard/redis-throttler.storage';
import { SelectedSitSuperAdminSetupStageB2b } from './seeded-superadmin-setup.stage-b2b';
import { SelectedSitSuperAdminFirstFactorStageB2c } from './seeded-superadmin-factor.stage-b2c';
import { SelectedSitReauthorizationActivationService } from './selected-sit-reauthorization.private';
import { SelectedSitSetupRequestBoundary, SelectedSitSetupRequestLimiter } from './selected-sit-setup-request-boundary';
import { createSelectedSitSetupIngress, SelectedSitSetupIngressLimiter } from './selected-sit-setup-ingress';
import { validateOutboxBodySettings } from 'src/email/email-outbox-body';

const ORIGIN = 'https://api.weaz.me';
const SCREEN = '/auth/selected-sit-setup-screen/';
const PROXY = '127.0.0.1';
const REAUTH_SCREEN=SCREEN+'reauthorize/';
const reauthPaths=Object.freeze({[REAUTH_SCREEN]:['selected-sit-reauthorize-private.html','text/html; charset=utf-8'],[REAUTH_SCREEN+'selected-sit-reauthorize-private.js']:['selected-sit-reauthorize-private.js','application/javascript; charset=utf-8']} as const);
const paths = Object.freeze({
  [SCREEN]: ['selected-sit-setup-private.html', 'text/html; charset=utf-8'],
  [SCREEN + 'selected-sit-setup-private.css']: ['selected-sit-setup-private.css', 'text/css; charset=utf-8'],
  [SCREEN + 'selected-sit-setup-private.js']: ['selected-sit-setup-private.js', 'application/javascript; charset=utf-8'],
} as const);
const flags = ['SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED', 'SELECTED_SIT_SUPERADMIN_BINDING_ENABLED',
  'SELECTED_SIT_SUPERADMIN_SETUP_ENABLED', 'SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED',
  'SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED', 'EMAIL_OUTBOX_ENCRYPT_BODIES'] as const;
const normalized = (value:string|undefined) => value === '::ffff:127.0.0.1' ? PROXY : value;
const requested = (env:NodeJS.ProcessEnv) => flags.every(k => env[k] === 'true');
export function selectedSetupRuntimeConfig(env:NodeJS.ProcessEnv) {
  if (env.APP_ENV !== 'sit' || !requested(env)) return null;
  // Actual SIT edge is Caddy terminating TLS and forwarding solely to loopback.
  // This check intentionally refuses arbitrary host/proxy/network configurations.
  if (env.SELECTED_SIT_SETUP_EDGE_VERIFIED !== 'true' || env.APP_HOST !== PROXY ||
      !['1','true','yes'].includes(String(env.TRUST_PROXY??'').trim().toLowerCase())) {
    throw Error('Selected setup edge configuration unavailable');
  }
  const raw=env.SELECTED_SIT_SETUP_LIMITER_KEY;
  const key=Buffer.from(raw??'','base64');
  if(key.length!==32||key.toString('base64')!==raw) throw Error('Selected setup limiter unavailable');
  validateOutboxBodySettings(env);
  return key;
}
function screenFamily(path:string) {return selectedSetupPathFamily(path,'selected-sit-setup-screen');}
function privateHeaders(res:Response) {
  res.setHeader('Cache-Control','private, no-store, max-age=0');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
}
function trusted(req:Request) {
  if(req.secure!==true||normalized(req.socket?.remoteAddress)!==PROXY||req.hostname!=='api.weaz.me')return false;
  const values=(name:string)=>{
    const raw=req.rawHeaders??[];const result:string[]=[];
    for(let i=0;i<raw.length;i+=2)if(raw[i].toLowerCase()===name)result.push(raw[i+1]);
    return result;
  };
  const one=(name:string,expected:string)=>{const actual=values(name);return actual.length===1&&actual[0]===expected;};
  if(!one('host','api.weaz.me')||!one('x-forwarded-host','api.weaz.me')||!one('x-forwarded-proto','https'))return false;
  const forwarded=values('x-forwarded-for');
  if(forwarded.length!==1||!isIP(forwarded[0])||normalized(req.ip)!==normalized(forwarded[0]))return false;
  if(['forwarded','x-real-ip','x-forwarded-port'].some(name=>values(name).length!==0))return false;
  return true;
}
export function createSelectedSetupRuntimeHandler(api:RequestHandler|null, assets:ReadonlyMap<string,{body:Buffer;type:string}>):RequestHandler {
  return (req,res,next)=>{
    const raw=String(req.originalUrl??req.url??'');
    const path=raw.split('?')[0];
    const screen=screenFamily(path), setup=selectedSetupPathFamily(path);
    if(!screen&&!setup)return next();
    privateHeaders(res);
    if(!api||!trusted(req)){res.status(404).end();return;}
    if(screen) {
      const asset=assets.get(raw);
      if(req.method!=='GET'||!asset||req.headers.cookie!==undefined||req.headers.authorization!==undefined){res.status(404).end();return;}
      res.setHeader('Content-Type',asset.type);
      res.status(200).end(asset.body);
      return;
    }
    return api(req,res,next);
  };
}
/** Actual bootstrap mounts BEFORE common request logging, CORS and parsers.
 * Refused/partial activation remains 404 and never instantiates services.
 * Only seven existing capability routes, no Nest controller registration. */
export function installSelectedSitSetupMount(app:INestApplication,config:ConfigService):()=>void {
  if(process.env.APP_ENV!=='sit')return ()=>{};
  const key=selectedSetupRuntimeConfig(process.env);
  const assets=new Map<string,{body:Buffer;type:string}>();
  if(!key){app.use(createSelectedSetupRuntimeHandler(null,assets));return ()=>{};}
  for(const [url,[name,type]] of Object.entries(process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED==='true'?{...paths,...reauthPaths}:paths)) {
    const body=readFileSync(resolve(process.cwd(),'docs/operations',name));
    if(body.length<1||body.length>64*1024)throw Error('Selected setup screen unavailable');
    assets.set(url,{body,type});
  }
  const prisma=app.get(PrismaService);
  const password=app.get(PasswordService);
  const mail=app.get(EmailService);
  const store=new RedisThrottlerStorage(config);
  const setup=new SelectedSitSuperAdminSetupStageB2b(prisma,password,mail);
  const factor=new SelectedSitSuperAdminFirstFactorStageB2c(prisma,config,password,mail);
  const boundary=new SelectedSitSetupRequestBoundary(new SelectedSitSetupRequestLimiter(store,key),setup,factor,ORIGIN,
    process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED==='true'?new SelectedSitReauthorizationActivationService(prisma,config,password):undefined);
  const ingress=createSelectedSitSetupIngress({limiter:new SelectedSitSetupIngressLimiter(store,key),boundary,ownerOrigin:ORIGIN,trustedProxyPeers:[PROXY]});
  app.use(createSelectedSetupRuntimeHandler(ingress,assets));
  return ()=>store.onModuleDestroy();
}
