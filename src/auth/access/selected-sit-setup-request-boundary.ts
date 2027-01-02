import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import type { SelectedSitSuperAdminSetupStageB2b } from './seeded-superadmin-setup.stage-b2b';
import type { SelectedSitSuperAdminFirstFactorStageB2c } from './seeded-superadmin-factor.stage-b2c';
import type { SelectedSitReauthorizationActivationService } from './selected-sit-reauthorization.private';
import type { RedisThrottlerStorage } from '../guard/redis-throttler.storage';

export const SELECTED_SETUP_ROUTES = ['password/request','password/confirm','mailbox/request','mailbox/confirm','factor/begin','factor/confirm','cancel','reauthorize/confirm'] as const;
export type SetupRoute = typeof SELECTED_SETUP_ROUTES[number];
type Store = Pick<RedisThrottlerStorage,'increment'>;
const WINDOW = 15 * 60_000;
const GENERIC = Object.freeze({ ok: false, message: 'Selected account setup could not continue. Check the latest proof or retry later.' });
const REQUEST = Object.freeze({ ok: true, message: 'If the selected account is eligible, a setup proof will be sent.' });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const address = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const opaque = (prefix: string, value: string) => {
  const [kind,id,secret,extra] = value.split('.');
  return kind === prefix && uuid.test(id ?? '') && /^[A-Za-z0-9_-]{43}$/.test(secret ?? '') && extra === undefined;
};
const scope = (route: SetupRoute) => route.startsWith('factor/') ? 'factor-password' : route;
const phaseLimit = (route: SetupRoute) => route === 'password/request' || route === 'mailbox/request' ? 6 : 5;
const enabled = () => process.env.APP_ENV === 'sit' &&
  process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED === 'true' &&
  process.env.SELECTED_SIT_SUPERADMIN_OWNER_ROUTE_ENABLED === 'true' &&
  process.env.EMAIL_OUTBOX_ENCRYPT_BODIES === 'true';

/** Shared Redis limits. The global phase ceiling deliberately cannot be bypassed by rotating IP/proof/capability.
 * Each counter's increment and TTL is atomic in the existing Redis Lua script. Partial charges on rejection
 * are intentional; no rollback or fail-open. All requests (including successes) count conservatively.
 * This private boundary must not be mounted until actual trusted deployment identity and full CI are verified.
 */
export class SelectedSitSetupRequestLimiter {
  constructor(private readonly store: Store, private readonly hmacKey: Buffer) {
    if (!Buffer.isBuffer(hmacKey) || hmacKey.length !== 32) throw new Error('Selected setup limiter key unavailable');
  }
  private digest(value: string) { return createHmac('sha256', this.hmacKey).update(value).digest('hex'); }
  async admit(route: SetupRoute, ip: string, identity: string) {
    if (!SELECTED_SETUP_ROUTES.includes(route) || !isIP(ip)) return false;
    const phase = scope(route);
    const name = 'selected-sit-superadmin-owner-setup-v1:' + this.digest('fixed-namespace');
    const limit = phaseLimit(route);
    try {
      // First charge fixed-size global keys. A capped flood cannot spray unbounded subject keys.
      const checks = [
        ['global:all', 30],
        ['global:phase:' + phase, limit],
        ['ip:' + this.digest(ip), 15],
        ['phase:' + phase + ':ip:' + this.digest(ip), limit],
        ['phase:' + phase + ':identity:' + this.digest(identity), limit],
      ] as const;
      for (const [key, ceiling] of checks) {
        const result = await this.store.increment(key, WINDOW, ceiling, WINDOW, name);
        if (!result || result.isBlocked !== false || !Number.isSafeInteger(result.totalHits) || result.totalHits < 1 || result.totalHits > ceiling ||
            !Number.isSafeInteger(result.timeToExpire) || result.timeToExpire < 1 || result.timeToExpire > WINDOW / 1000 ||
            result.timeToBlockExpire !== 0) return false;
      }
      return true;
    } catch { return false; }
  }
}

type SetupInput = { route: SetupRoute; ip: string; secure: boolean; origin: unknown; contentType: unknown; queryPresent: boolean;
  capabilityHeader: unknown; ordinaryAuthPresent: boolean; body: unknown };
type SetupService = Pick<SelectedSitSuperAdminSetupStageB2b, 'requestPasswordProof'|'confirmPasswordProof'|'requestMailboxProof'|'confirmMailboxProof'|'cancel'>;
type FactorService = Pick<SelectedSitSuperAdminFirstFactorStageB2c,'beginTotp'|'confirmTotp'>;
type ReauthorizationService = Pick<SelectedSitReauthorizationActivationService,'confirm'>;
const fields = { 'password/request': ['email'],'password/confirm': ['proof','password'],'mailbox/request': [],
  'mailbox/confirm': ['proof'],'factor/begin': ['password'],'factor/confirm': ['factorId','code','password'],cancel: [],'reauthorize/confirm':['email','password','code'] } as const;
const boundedString = (value: unknown, max: number): string => typeof value === 'string' && value.length <= max ? value : '';

/** Exact capability-only contract; no normal authorization header, JWT/refresh, cookie, normal actor,
 * or generic MFA endpoint is involved. Adapter must supply trusted Express req.ip/req.secure only.
 */
export class SelectedSitSetupRequestBoundary {
  constructor(private readonly limiter: SelectedSitSetupRequestLimiter, private readonly setup: SetupService,
    private readonly factor: FactorService, private readonly ownerOrigin: string, private readonly reauthorization?: ReauthorizationService) {
    const url = new URL(ownerOrigin);
    if (url.protocol !== 'https:' || url.origin !== ownerOrigin) throw new Error('Selected setup origin unavailable');
  }
  async execute(input: SetupInput): Promise<Record<string,unknown>> {
    const neutral = input.route === 'password/request' ? REQUEST : GENERIC;
    if (!enabled() || !SELECTED_SETUP_ROUTES.includes(input.route)) return neutral;
    if(input.route==='reauthorize/confirm' && (process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED!=='true'||!this.reauthorization))return GENERIC;
    const raw = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body as Record<string,unknown> : {};
    const cap = boundedString(input.capabilityHeader, 128);
    const email = boundedString(raw.email, 254).trim().toLowerCase();
    const proof = boundedString(raw.proof, 128);
    // Only bounded data is ever hashed. The fixed phase counter covers malformed or changed subjects.
    const id = input.route === 'password/request' || input.route==='reauthorize/confirm' ? email :
      input.route === 'password/confirm' ? proof : cap;
    if (!(await this.limiter.admit(input.route, input.ip, id || '<invalid>'))) return neutral;
    if (input.ordinaryAuthPresent || !input.secure || input.origin !== this.ownerOrigin || input.queryPresent ||
        typeof input.contentType !== 'string' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(input.contentType)) return neutral;
    const keys = fields[input.route] as readonly string[];
    if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body) ||
        Object.keys(raw).length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(raw,key))) return neutral;
    if (input.route === 'password/request' || input.route === 'password/confirm' || input.route==='reauthorize/confirm') {
      if (input.capabilityHeader !== undefined) return neutral;
    } else if (!opaque('sascapability1', cap)) return neutral;
    const password = boundedString(raw.password, 128);
    const code = boundedString(raw.code, 6);
    const factorId = boundedString(raw.factorId,36);
    try {
      switch (input.route) {
        case 'password/request':
          if (address.test(email)) await this.setup.requestPasswordProof(email);
          return REQUEST;
        case 'password/confirm':
          if (!opaque('saspassword1',proof) || password.length < 12) return GENERIC;
          return { ok:true, ...await this.setup.confirmPasswordProof(proof,password) };
        case 'mailbox/request': return { ok:true, ...await this.setup.requestMailboxProof(cap) };
        case 'mailbox/confirm':
          if (!opaque('sasmailbox1',proof)) return GENERIC;
          return { ok:true, ...await this.setup.confirmMailboxProof(cap,proof) };
        case 'factor/begin':
          if (password.length < 12) return GENERIC;
          return { ok:true, ...await this.factor.beginTotp(cap,password) };
        case 'factor/confirm':
          if (password.length < 12 || !uuid.test(factorId) || !/^\d{6}$/.test(code)) return GENERIC;
          return { ok:true, ...await this.factor.confirmTotp(cap,factorId,code,password) };
        case 'cancel': return { ok:true, ...await this.setup.cancel(cap) };
        case 'reauthorize/confirm':
          if (!this.reauthorization || !address.test(email) || password.length < 12 || !/^\d{6}$/.test(code)) return GENERIC;
          return { ok:true,...await this.reauthorization.confirm(email,password,code) };
      }
    } catch { return neutral; }
  }
}
