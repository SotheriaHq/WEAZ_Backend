import { createHmac } from 'crypto';
import {
  authenticatePaystackWebhook,
  authenticatedPaystackMerchant,
  describePaystackWebhookRejection,
} from './paystack-webhook';

const key = (mode: 'test' | 'live', marker: string) => ['sk', mode, marker.repeat(40)].join('_');
const signingSecret = (marker: string) => ['whsec', marker.repeat(24)].join('_');
const now = 1765180800000;
const seconds = now / 1000;
const body = '{"event":"charge.success","data":{"reference":"TH-1","domain":"test"}}';
const business = { secret: signingSecret('c'), keyId: 'whk_business_1' };
const personal = { secret: signingSecret('p'), keyId: 'whk_personal_1' };
const window = new Date(now + 3600000).toISOString();

const base = {
  PAYSTACK_DEPLOYMENT: 'sit',
  PAYSTACK_SECRET_KEY: key('test', 'a'),
  PAYSTACK_MERCHANT_ID: 'business',
  PAYSTACK_HISTORICAL_SECRET_KEY: key('test', 'b'),
  PAYSTACK_HISTORICAL_MERCHANT_ID: 'personal',
} as NodeJS.ProcessEnv;
const modernBoth = {
  ...base,
  PAYSTACK_WEBHOOK_SECRET: business.secret,
  PAYSTACK_WEBHOOK_KEY_ID: business.keyId,
  PAYSTACK_HISTORICAL_WEBHOOK_SECRET: personal.secret,
  PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID: personal.keyId,
} as NodeJS.ProcessEnv;
const modernBusinessOnly = {
  ...base,
  PAYSTACK_WEBHOOK_SECRET: business.secret,
  PAYSTACK_WEBHOOK_KEY_ID: business.keyId,
  PAYSTACK_LEGACY_WEBHOOK_UNTIL: window,
} as NodeJS.ProcessEnv;
const legacyOnly = { ...base, PAYSTACK_LEGACY_WEBHOOK_UNTIL: window } as NodeJS.ProcessEnv;

function modernSignature(secret: string, timestamp: number, payload = body) {
  return createHmac('sha512', secret).update(`${timestamp}.${payload}`).digest('hex');
}
function modernHeader(entries: Array<[string, string]>, timestamp = seconds, payload = body) {
  const signatures = entries.map(([keyId, secret]) => `v1=${keyId}:${modernSignature(secret, timestamp, payload)}`);
  return { 'paystack-signature': [`t=${timestamp}`, ...signatures].join(',') };
}
function legacyHeader(secretKey: string, payload = body) {
  return { 'x-paystack-signature': createHmac('sha512', secretKey).update(payload).digest('hex') };
}

describe('Paystack webhook signature verification', () => {
  it('verifies a Paystack-Signature for the merchant whose key ID and signing secret match', () => {
    const result = authenticatePaystackWebhook(modernHeader([[business.keyId, business.secret]]), body, modernBoth, now);
    expect(result).toMatchObject({ merchant: 'business', mode: 'MODERN', reason: null });
    expect(authenticatedPaystackMerchant(modernHeader([[personal.keyId, personal.secret]]), body, modernBoth, now)).toBe('personal');
  });

  it('refuses a downgrade when the modern header is stripped from a merchant that has a signing secret', () => {
    const result = authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, modernBusinessOnly, now);
    expect(result.merchant).toBeNull();
    expect(result.reason).toBe('MODERN_HEADER_MISSING');
  });

  it('never falls back to the legacy signature when the modern signature fails', () => {
    const forged = { 'paystack-signature': `t=${seconds},v1=${business.keyId}:${'0'.repeat(128)}` };
    const headers = { ...forged, ...legacyHeader(key('test', 'a')) };
    const result = authenticatePaystackWebhook(headers, body, modernBusinessOnly, now);
    expect(result.merchant).toBeNull();
    expect(result.reason).toBe('SIGNATURE_MISMATCH');
  });

  it('keeps time-bounded legacy verification for a merchant without a signing secret while both headers arrive', () => {
    const headers = { ...modernHeader([['whk_unconfigured', signingSecret('u')]]), ...legacyHeader(key('test', 'a')) };
    expect(authenticatePaystackWebhook(headers, body, legacyOnly, now)).toMatchObject({ merchant: 'business', mode: 'LEGACY' });
    expect(authenticatePaystackWebhook(headers, body, base, now).reason).toBe('LEGACY_WINDOW_CLOSED');
    const tooLong = { ...base, PAYSTACK_LEGACY_WEBHOOK_UNTIL: new Date(now + 8 * 86400000).toISOString() };
    expect(authenticatePaystackWebhook(headers, body, tooLong, now).reason).toBe('LEGACY_WINDOW_CLOSED');
    expect(authenticatePaystackWebhook(headers, body, legacyOnly, now + 3600000).reason).toBe('LEGACY_WINDOW_CLOSED');
    expect(authenticatePaystackWebhook(modernHeader([['whk_unconfigured', signingSecret('u')]]), body, legacyOnly, now).reason).toBe('LEGACY_HEADER_MISSING');
  });

  it('serves the historical merchant by legacy signature while the active merchant uses its signing secret', () => {
    const personalEvent = legacyHeader(key('test', 'b'));
    expect(authenticatePaystackWebhook(personalEvent, body, modernBusinessOnly, now)).toMatchObject({ merchant: 'personal', mode: 'LEGACY' });
    const businessEvent = { ...modernHeader([[business.keyId, business.secret]]), ...legacyHeader(key('test', 'a')) };
    expect(authenticatePaystackWebhook(businessEvent, body, modernBusinessOnly, now)).toMatchObject({ merchant: 'business', mode: 'MODERN' });
  });

  it('accepts either signature during a signing secret rotation and rejects a tampered entry for the configured key', () => {
    const rotation = modernHeader([['whk_business_0', signingSecret('o')], [business.keyId, business.secret]]);
    expect(authenticatedPaystackMerchant(rotation, body, modernBoth, now)).toBe('business');
    const tampered = {
      'paystack-signature': `t=${seconds},v1=whk_business_0:${modernSignature(signingSecret('o'), seconds)},v1=${business.keyId}:${'a'.repeat(128)}`,
    };
    expect(authenticatePaystackWebhook(tampered, body, modernBoth, now).reason).toBe('SIGNATURE_MISMATCH');
  });

  it('bounds the timestamp to five minutes either side and binds the signature to the exact body and time', () => {
    const header = modernHeader([[business.keyId, business.secret]]);
    expect(authenticatePaystackWebhook(header, body, modernBoth, now + 299000).merchant).toBe('business');
    expect(authenticatePaystackWebhook(header, body, modernBoth, now + 301000).reason).toBe('MODERN_TIMESTAMP_OUT_OF_RANGE');
    expect(authenticatePaystackWebhook(header, body, modernBoth, now - 301000).reason).toBe('MODERN_TIMESTAMP_OUT_OF_RANGE');
    expect(authenticatePaystackWebhook(header, `${body} `, modernBoth, now).reason).toBe('SIGNATURE_MISMATCH');
    const shifted = { 'paystack-signature': header['paystack-signature'].replace(`t=${seconds}`, `t=${seconds + 1}`) };
    expect(authenticatePaystackWebhook(shifted, body, modernBoth, now).reason).toBe('SIGNATURE_MISMATCH');
  });

  it.each([
    ['two timestamps', `t=${seconds},t=${seconds},v1=${business.keyId}:${'a'.repeat(128)}`],
    ['no signature entry', `t=${seconds}`],
    ['entry without key separator', `t=${seconds},v1=${'a'.repeat(128)}`],
    ['non-numeric timestamp', `t=now,v1=${business.keyId}:${'a'.repeat(128)}`],
  ])('rejects a malformed Paystack-Signature with %s, even inside a legacy window', (_label, value) => {
    const headers = { 'paystack-signature': value, ...legacyHeader(key('test', 'a')) };
    expect(authenticatePaystackWebhook(headers, body, legacyOnly, now).reason).toBe('MODERN_HEADER_MALFORMED');
  });

  it('fails closed on a partial or malformed signing configuration instead of using the legacy signature', () => {
    const partial = { ...legacyOnly, PAYSTACK_WEBHOOK_SECRET: business.secret };
    const result = authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, partial, now);
    expect(result.merchant).toBeNull();
    expect(result.reason).toBe('SIGNING_CONFIGURATION_INVALID');
    const badPrefix = { ...legacyOnly, PAYSTACK_WEBHOOK_SECRET: 'secret', PAYSTACK_WEBHOOK_KEY_ID: business.keyId };
    expect(authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, badPrefix, now).reason).toBe('SIGNING_CONFIGURATION_INVALID');
  });

  it('refuses overlapping signing configuration between merchants', () => {
    const sameKeyId = { ...modernBoth, PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID: business.keyId };
    expect(authenticatePaystackWebhook(modernHeader([[business.keyId, business.secret]]), body, sameKeyId, now).reason).toBe('SIGNING_CONFIGURATION_OVERLAP');
    const sameSecret = { ...modernBoth, PAYSTACK_HISTORICAL_WEBHOOK_SECRET: business.secret };
    expect(authenticatePaystackWebhook(modernHeader([[business.keyId, business.secret]]), body, sameSecret, now).reason).toBe('SIGNING_CONFIGURATION_OVERLAP');
  });

  it('keeps merchants and provider environments isolated', () => {
    expect(authenticatedPaystackMerchant(modernHeader([[business.keyId, personal.secret]]), body, modernBoth, now)).toBeNull();
    const liveHistorical = { ...legacyOnly, PAYSTACK_HISTORICAL_SECRET_KEY: key('live', 'b') };
    const result = authenticatePaystackWebhook(legacyHeader(key('live', 'b')), body, liveHistorical, now);
    expect(result.merchant).toBeNull();
    expect(result.merchantReasons.personal).toBe('MERCHANT_CONFIGURATION_INVALID');
    const liveActive = { ...legacyOnly, PAYSTACK_SECRET_KEY: key('live', 'a') };
    expect(authenticatePaystackWebhook(legacyHeader(key('live', 'a')), body, liveActive, now).reason).toBe('MERCHANT_CONFIGURATION_INVALID');
  });

  it('returns a rejection instead of throwing when merchant configuration is missing', () => {
    expect(() => authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, { PAYSTACK_DEPLOYMENT: 'sit' }, now)).not.toThrow();
    expect(authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, { PAYSTACK_DEPLOYMENT: 'sit' }, now).reason).toBe('MERCHANT_CONFIGURATION_INVALID');
    expect(authenticatePaystackWebhook({}, undefined, modernBoth, now).reason).toBe('RAW_BODY_MISSING');
  });

  it('describes a rejection with reasons, public key IDs and clock skew but no secret material', () => {
    const header = modernHeader([['whk_other', signingSecret('o')]], seconds - 12);
    const description = describePaystackWebhookRejection(authenticatePaystackWebhook(header, body, modernBusinessOnly, now));
    expect(description).toContain('reason=SIGNATURE_MISMATCH');
    expect(description).toContain('business=SIGNATURE_MISMATCH');
    expect(description).toContain('headerKeyIds=whk_other');
    expect(description).toContain('skewSeconds=12');
    for (const secret of [business.secret, key('test', 'a'), key('test', 'b'), signingSecret('o')]) {
      expect(description).not.toContain(secret);
    }
  });
});
