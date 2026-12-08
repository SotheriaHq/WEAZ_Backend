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
    ['an empty key ID', `t=${seconds},v1=:${'a'.repeat(128)}`],
    ['a key ID with a space', `t=${seconds},v1=whk_bad id:${'a'.repeat(128)}`],
    ['a key ID with punctuation', `t=${seconds},v1=whk.bad/id:${'a'.repeat(128)}`],
    ['non-numeric timestamp', `t=now,v1=${business.keyId}:${'a'.repeat(128)}`],
  ])('rejects a malformed Paystack-Signature with %s, even inside a legacy window', (_label, value) => {
    const headers = { 'paystack-signature': value, ...legacyHeader(key('test', 'a')) };
    expect(authenticatePaystackWebhook(headers, body, legacyOnly, now).reason).toBe('MODERN_HEADER_MALFORMED');
  });

  it('fails closed on a key ID without a secret or a malformed signing configuration instead of using the legacy signature', () => {
    const keyIdOnly = { ...legacyOnly, PAYSTACK_WEBHOOK_KEY_ID: business.keyId };
    const result = authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, keyIdOnly, now);
    expect(result.merchant).toBeNull();
    expect(result.reason).toBe('SIGNING_CONFIGURATION_INVALID');
    const badPrefix = { ...legacyOnly, PAYSTACK_WEBHOOK_SECRET: 'secret', PAYSTACK_WEBHOOK_KEY_ID: business.keyId };
    expect(authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, badPrefix, now).reason).toBe('SIGNING_CONFIGURATION_INVALID');
    const badKeyId = { ...legacyOnly, PAYSTACK_WEBHOOK_SECRET: business.secret, PAYSTACK_WEBHOOK_KEY_ID: 'key:1' };
    expect(authenticatePaystackWebhook(modernHeader([['key', business.secret]]), body, badKeyId, now).reason).toBe('SIGNING_CONFIGURATION_INVALID');
    const historicalKeyIdOnly = { ...modernBusinessOnly, PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID: personal.keyId };
    expect(authenticatePaystackWebhook(legacyHeader(key('test', 'b')), body, historicalKeyIdOnly, now).merchantReasons.personal).toBe('SIGNING_CONFIGURATION_INVALID');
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

  describe('with only a signing secret configured', () => {
    const secretOnlyBusiness = {
      ...base,
      PAYSTACK_WEBHOOK_SECRET: business.secret,
      PAYSTACK_LEGACY_WEBHOOK_UNTIL: window,
    } as NodeJS.ProcessEnv;
    const secretOnlyBoth = {
      ...base,
      PAYSTACK_WEBHOOK_SECRET: business.secret,
      PAYSTACK_HISTORICAL_WEBHOOK_SECRET: personal.secret,
    } as NodeJS.ProcessEnv;

    it('verifies a modern signature whatever key ID the header carries, or none', () => {
      expect(authenticatePaystackWebhook(modernHeader([['whk_issued_by_paystack', business.secret]]), body, secretOnlyBusiness, now))
        .toMatchObject({ merchant: 'business', mode: 'MODERN', reason: null });
      const noKeyId = { 'paystack-signature': `t=${seconds},v1=${modernSignature(business.secret, seconds)}` };
      expect(authenticatedPaystackMerchant(noKeyId, body, secretOnlyBusiness, now)).toBe('business');
      const upperHex = { 'paystack-signature': `t=${seconds},v1=whk_x:${modernSignature(business.secret, seconds).toUpperCase()}` };
      expect(authenticatedPaystackMerchant(upperHex, body, secretOnlyBusiness, now)).toBe('business');
    });

    it('treats the header key ID as a label: a claimed key ID never authenticates a wrong signature', () => {
      const wrongSecret = modernHeader([['whk_issued_by_paystack', signingSecret('x')]]);
      expect(authenticatePaystackWebhook(wrongSecret, body, secretOnlyBusiness, now).reason).toBe('SIGNATURE_MISMATCH');
      const invalid = { 'paystack-signature': `t=${seconds},v1=whk_issued_by_paystack:${'f'.repeat(128)}` };
      expect(authenticatePaystackWebhook(invalid, body, secretOnlyBusiness, now).reason).toBe('SIGNATURE_MISMATCH');
      const notHex = { 'paystack-signature': `t=${seconds},v1=whk_issued_by_paystack:zz` };
      expect(authenticatePaystackWebhook(notHex, body, secretOnlyBusiness, now).reason).toBe('SIGNATURE_MISMATCH');
    });

    it('still pins the key ID when one is configured', () => {
      const pinned = { ...secretOnlyBusiness, PAYSTACK_WEBHOOK_KEY_ID: business.keyId };
      expect(authenticatedPaystackMerchant(modernHeader([[business.keyId, business.secret]]), body, pinned, now)).toBe('business');
      expect(authenticatePaystackWebhook(modernHeader([['whk_other', business.secret]]), body, pinned, now).reason).toBe('SIGNATURE_MISMATCH');
      const noKeyId = { 'paystack-signature': `t=${seconds},v1=${modernSignature(business.secret, seconds)}` };
      expect(authenticatePaystackWebhook(noKeyId, body, pinned, now).reason).toBe('SIGNATURE_MISMATCH');
    });

    it('accepts a rotation where either entry matches and refuses one where neither does', () => {
      expect(authenticatedPaystackMerchant(modernHeader([['whk_old', signingSecret('o')], ['whk_new', business.secret]]), body, secretOnlyBusiness, now)).toBe('business');
      expect(authenticatedPaystackMerchant(modernHeader([['whk_old', business.secret], ['whk_new', signingSecret('n')]]), body, secretOnlyBusiness, now)).toBe('business');
      expect(authenticatePaystackWebhook(modernHeader([['whk_old', signingSecret('o')], ['whk_new', signingSecret('n')]]), body, secretOnlyBusiness, now).reason).toBe('SIGNATURE_MISMATCH');
    });

    it('identifies the merchant only by the secret that verifies and rejects a header that verifies for both', () => {
      expect(authenticatedPaystackMerchant(modernHeader([['whk_a', business.secret]]), body, secretOnlyBoth, now)).toBe('business');
      expect(authenticatedPaystackMerchant(modernHeader([['whk_a', personal.secret]]), body, secretOnlyBoth, now)).toBe('personal');
      expect(authenticatedPaystackMerchant(modernHeader([['whk_a', signingSecret('z')]]), body, secretOnlyBoth, now)).toBeNull();
      const both = modernHeader([['whk_a', business.secret], ['whk_b', personal.secret]]);
      expect(authenticatePaystackWebhook(both, body, secretOnlyBoth, now).reason).toBe('AMBIGUOUS_MERCHANT');
      const sameSecret = { ...secretOnlyBoth, PAYSTACK_HISTORICAL_WEBHOOK_SECRET: business.secret };
      expect(authenticatePaystackWebhook(modernHeader([['whk_a', business.secret]]), body, sameSecret, now).reason).toBe('SIGNING_CONFIGURATION_OVERLAP');
      const sameKeyId = { ...secretOnlyBoth, PAYSTACK_WEBHOOK_KEY_ID: 'whk_shared', PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID: 'whk_shared' };
      expect(authenticatePaystackWebhook(modernHeader([['whk_shared', business.secret]]), body, sameKeyId, now).reason).toBe('SIGNING_CONFIGURATION_OVERLAP');
    });

    it('refuses downgrade and header stripping for the merchant with a signing secret', () => {
      const stripped = authenticatePaystackWebhook(legacyHeader(key('test', 'a')), body, secretOnlyBusiness, now);
      expect(stripped).toMatchObject({ merchant: null, reason: 'MODERN_HEADER_MISSING' });
      const forged = { 'paystack-signature': `t=${seconds},v1=whk_x:${'0'.repeat(128)}`, ...legacyHeader(key('test', 'a')) };
      expect(authenticatePaystackWebhook(forged, body, secretOnlyBusiness, now).reason).toBe('SIGNATURE_MISMATCH');
      const malformed = { 'paystack-signature': `t=${seconds},v1=:${'0'.repeat(128)}`, ...legacyHeader(key('test', 'a')) };
      expect(authenticatePaystackWebhook(malformed, body, secretOnlyBusiness, now).reason).toBe('MODERN_HEADER_MALFORMED');
    });

    it('bounds the timestamp in both directions', () => {
      const header = modernHeader([['whk_a', business.secret]]);
      expect(authenticatedPaystackMerchant(header, body, secretOnlyBusiness, now - 300000)).toBe('business');
      expect(authenticatePaystackWebhook(header, body, secretOnlyBusiness, now + 301000).reason).toBe('MODERN_TIMESTAMP_OUT_OF_RANGE');
      expect(authenticatePaystackWebhook(header, body, secretOnlyBusiness, now - 301000).reason).toBe('MODERN_TIMESTAMP_OUT_OF_RANGE');
    });

    it('keeps the historical merchant on its bounded legacy check and keeps modern working after the deadline', () => {
      expect(authenticatePaystackWebhook(legacyHeader(key('test', 'b')), body, secretOnlyBusiness, now)).toMatchObject({ merchant: 'personal', mode: 'LEGACY' });
      const expired = { ...secretOnlyBusiness, PAYSTACK_LEGACY_WEBHOOK_UNTIL: new Date(now - 1000).toISOString() };
      expect(authenticatePaystackWebhook(legacyHeader(key('test', 'b')), body, expired, now).merchantReasons.personal).toBe('LEGACY_WINDOW_CLOSED');
      const businessEvent = { ...modernHeader([['whk_a', business.secret]]), ...legacyHeader(key('test', 'a')) };
      expect(authenticatePaystackWebhook(businessEvent, body, expired, now)).toMatchObject({ merchant: 'business', mode: 'MODERN' });
    });

    it('matches the published Paystack reference vectors computed outside this codebase', () => {
      const referenceBody = '{"event":"charge.success","data":{"reference":"123_1730000000","amount":500000,"currency":"NGN","domain":"test"}}';
      const referenceNow = 1793894400 * 1000;
      const first = 'whk_0a1b2c3d:6e77742cdfba46b095cd0abab9b2b6531c7729010a1a6312cc155850aaa790a6e0bfc11c4d6139539639606184c5f0e4fc2df4296c5f2d8afa0ec375bbb616de';
      const second = 'whk_9f8e7d6c:0df9a5a38ecd42e03c8ddbe18314fc4075117a1e7901870a46adf0275cd901b358989be7e2eca3809d5aaeda8f655084da2f9f9d6d4dc83ff84a1e78758e63e4';
      const one = { 'paystack-signature': `t=1793894400,v1=${first}` };
      const two = { 'paystack-signature': `t=1793894400,v1=${first},v1=${second}` };
      const withSecret = (marker: string) => ({ ...base, PAYSTACK_WEBHOOK_SECRET: ['whsec', marker.repeat(64)].join('_') }) as NodeJS.ProcessEnv;
      expect(authenticatedPaystackMerchant(one, referenceBody, withSecret('a'), referenceNow)).toBe('business');
      expect(authenticatedPaystackMerchant(two, referenceBody, withSecret('b'), referenceNow)).toBe('business');
      expect(authenticatePaystackWebhook(one, referenceBody, withSecret('b'), referenceNow).reason).toBe('SIGNATURE_MISMATCH');
    });

    it('keeps secret values out of the rejection description', () => {
      const header = { ...modernHeader([['whk_a', signingSecret('x')]]), ...legacyHeader(key('test', 'a')) };
      const description = describePaystackWebhookRejection(authenticatePaystackWebhook(header, body, secretOnlyBoth, now));
      expect(description).toContain('reason=SIGNATURE_MISMATCH');
      for (const secret of [business.secret, personal.secret, signingSecret('x'), key('test', 'a'), key('test', 'b')]) {
        expect(description).not.toContain(secret);
      }
    });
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
