import * as bodyParser from 'body-parser';
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request, Response, RequestHandler } from 'express';
import type { RedisThrottlerStorage } from '../guard/redis-throttler.storage';
import { SELECTED_SETUP_ROUTES, type SetupRoute, type SelectedSitSetupRequestBoundary } from './selected-sit-setup-request-boundary';

const PREFIX = '/auth/selected-sit-setup/';
const WINDOW = 15 * 60_000;
const BODY_MAX = 2048;
const CONTENT = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const GENERIC = { ok:false,message:'Selected account setup could not continue. Check the latest proof or retry later.' };
const NEUTRAL = { ok:true,message:'If the selected account is eligible, a setup proof will be sent.' };
const enabled = () => process.env.APP_ENV === 'sit' &&
  process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED === 'true' &&
  process.env.EMAIL_OUTBOX_ENCRYPT_BODIES === 'true';
const normalize = (ip: string) => ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;

// Catch recognizable aliases before common parser/logger; never dispatch a
// normalized alias. Actual edge must additionally reject ambiguous encodings
// and prove byte-exact forwarding (no generic route fallback).
export function selectedSetupPathFamily(rawPath: string, base: 'selected-sit-setup'|'selected-sit-setup-screen'='selected-sit-setup'): boolean {
  let path = rawPath;
  const family = new RegExp('^/auth/' + base + '(?:/|$)', 'i');
  for (let depth = 0; depth <= 4; depth++) {
    const normalized = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    const parts: string[] = [];
    for (const segment of normalized.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') { parts.pop(); continue; }
      parts.push(segment);
    }
    if (family.test(normalized) ||
        family.test('/' + parts.join('/'))) return true;
    const decoded = path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (decoded === path) break;
    path = decoded;
  }
  return false;
}

type Store = Pick<RedisThrottlerStorage,'increment'>;
/** Independent pre-parser shared budget. Body limits do not replace the stricter service phase limiter. */
export class SelectedSitSetupIngressLimiter {
  constructor(private readonly store: Store,private readonly key: Buffer) {
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('Selected setup ingress unavailable');
  }
  private digest(value:string) { return createHmac('sha256',this.key).update(value).digest('hex'); }
  async admit(ip:string,phase:string) {
    if (!isIP(ip)) return false;
    const name = 'selected-sit-superadmin-ingress-v1:' + this.digest('fixed-namespace');
    try {
      for (const [key,ceiling] of [['all',60],['phase:'+phase,12],['ip:'+this.digest(ip),30]] as const) {
        const result=await this.store.increment(key,WINDOW,ceiling,WINDOW,name);
        if (!result || result.isBlocked!==false || !Number.isSafeInteger(result.totalHits) || result.totalHits<1 || result.totalHits>ceiling ||
            !Number.isSafeInteger(result.timeToExpire) || result.timeToExpire<1 || result.timeToExpire>WINDOW/1000 || result.timeToBlockExpire!==0) return false;
      }
      return true;
    } catch { return false; }
  }
}

/** Must be mounted BEFORE request logger/general CORS/body parser; never mount alongside the private
 * Nest controller. Exact route dispatch terminates here and never falls through to ordinary auth.
 * Actual deployment must verify trusted edge peer/Express proxy trust, caller origin and header stripping.
 */
export function createSelectedSitSetupIngress(options:{
  limiter:SelectedSitSetupIngressLimiter; boundary:SelectedSitSetupRequestBoundary; ownerOrigin:string;
  trustedProxyPeers:readonly string[];
}):RequestHandler {
  const origin=new URL(options.ownerOrigin);
  if (origin.protocol!=='https:' || origin.origin!==options.ownerOrigin) throw new Error('Selected setup origin unavailable');
  const peers=new Set(options.trustedProxyPeers.map(normalize));
  if ([...peers].some(ip=>!isIP(ip))) throw new Error('Selected setup proxy peer unavailable');
  const parser=bodyParser.json({limit:BODY_MAX,inflate:false,strict:true,type:'application/json'});
  return async (req:Request,res:Response,next)=>{
    const raw=String(req.originalUrl??req.url??'');
    const path=raw.split('?')[0];
    if (!selectedSetupPathFamily(path)) return next();
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Vary','Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
    const route=path.startsWith(PREFIX)?path.slice(PREFIX.length) as SetupRoute:undefined;
    const exact=route!==undefined&&SELECTED_SETUP_ROUTES.includes(route);
    const fallback=exact&&route==='password/request'?NEUTRAL:GENERIC;
    const deny=()=>{ if (!res.headersSent) res.status(200).json(fallback); };
    if (!enabled()) { res.status(404).end(); return; }
    const peer=normalize(req.socket?.remoteAddress??'');
    const ip=normalize(req.ip??'');
    const tls=(req.socket as {encrypted?:boolean}).encrypted===true;
    const trusted=Boolean(isIP(peer)&&isIP(ip)&&req.secure===true&&(tls?peer===ip:peers.has(peer)));
    if (!trusted) { deny(); return; }
    const phase=exact?route!:'invalid';
    if (!(await options.limiter.admit(ip,req.method==='OPTIONS'?'preflight':phase))) {deny();return;}
    // Exact approved Web origin only; custom capability header only on this route family.
    if (!exact||raw.includes('?')||req.headers.origin!==options.ownerOrigin) {deny();return;}
    res.setHeader('Access-Control-Allow-Origin',options.ownerOrigin);
    if (req.method==='OPTIONS') {
      const asked=req.headers['access-control-request-headers'];
      const headers=typeof asked==='string'?asked.split(',').map(v=>v.trim().toLowerCase()):[];
      if (req.headers['access-control-request-method']!=='POST'||headers.some(h=>!['content-type','x-aru-selected-setup-capability'].includes(h))) {deny();return;}
      res.setHeader('Access-Control-Allow-Methods','POST');
      res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Aru-Selected-Setup-Capability');
      res.status(204).end();return;
    }
    if (req.method!=='POST'||req.headers.authorization!==undefined||req.headers.cookie!==undefined||
        typeof req.headers['content-type']!=='string'||!CONTENT.test(req.headers['content-type'])||
        (req.headers['content-encoding']!==undefined&&req.headers['content-encoding']!=='identity')) {deny();return;}
    const len=req.headers['content-length'];
    if (len!==undefined&&(typeof len!=='string'||!/^\d{1,5}$/.test(len)||Number(len)>BODY_MAX)) {deny();return;}
    // The strict parser also enforces the streamed/chunked body limit; parse errors are deliberately
    // swallowed here rather than passed to shared exception telemetry, which might capture request bytes.
    parser(req,res,async error=>{
      if (error) {deny();return;}
      try {
        const result=await options.boundary.execute({route:route!,ip,secure:true,origin:req.headers.origin,
          contentType:req.headers['content-type'],queryPresent:false,capabilityHeader:req.headers['x-aru-selected-setup-capability'],
          ordinaryAuthPresent:false,body:req.body});
        if (!res.headersSent) res.status(200).json(result);
      } catch {deny();}
    });
  };
}
