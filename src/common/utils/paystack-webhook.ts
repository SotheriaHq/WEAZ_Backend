import { createHmac, timingSafeEqual } from 'crypto';
import { originatingPaystackSecret, paystackMerchant } from './paystack-secret';

export const PAYSTACK_MODERN_TOLERANCE_SECONDS = 300;
export const PAYSTACK_LEGACY_WINDOW_MAX_MS = 7 * 86400000;

export type PaystackWebhookRejection =
  | 'RAW_BODY_MISSING'
  | 'MERCHANT_CONFIGURATION_INVALID'
  | 'SIGNING_CONFIGURATION_INVALID'
  | 'SIGNING_CONFIGURATION_OVERLAP'
  | 'MODERN_HEADER_MALFORMED'
  | 'MODERN_HEADER_MISSING'
  | 'MODERN_TIMESTAMP_OUT_OF_RANGE'
  | 'LEGACY_WINDOW_CLOSED'
  | 'LEGACY_HEADER_MISSING'
  | 'SIGNATURE_MISMATCH'
  | 'AMBIGUOUS_MERCHANT';

export type PaystackWebhookAuthentication = {
  merchant: string | null;
  mode: 'MODERN' | 'LEGACY' | null;
  reason: PaystackWebhookRejection | null;
  merchantReasons: Record<string, PaystackWebhookRejection>;
  headerKeyIds: string[];
  skewSeconds: number | null;
};

type Signing =
  | { merchant: string; mode: 'MODERN'; secret: string; keyId: string | null }
  | { merchant: string; mode: 'LEGACY' }
  | { merchant: string; mode: 'INVALID' };

type ModernEntry = { keyId: string | null; signature: string };
type ModernHeader = { timestamp: number; entries: ModernEntry[] };

const SIGNATURE_PATTERN = /^[a-fA-F0-9]{128}$/;
const SIGNING_SECRET_PATTERN = /^whsec_\S{1,512}$/;
const CONFIGURED_KEY_ID_PATTERN = /^whk_[A-Za-z0-9_-]{1,200}$/;
const HEADER_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

function signingFor(
  merchant: string | undefined,
  secret: string | undefined,
  keyId: string | undefined,
): Signing | null {
  if (!merchant) return null;
  const cleanSecret = secret?.trim() ?? '';
  const cleanKeyId = keyId?.trim() ?? '';
  if (!cleanSecret && !cleanKeyId) return { merchant, mode: 'LEGACY' };
  if (!SIGNING_SECRET_PATTERN.test(cleanSecret)) return { merchant, mode: 'INVALID' };
  if (cleanKeyId && !CONFIGURED_KEY_ID_PATTERN.test(cleanKeyId)) return { merchant, mode: 'INVALID' };
  return { merchant, mode: 'MODERN', secret: cleanSecret, keyId: cleanKeyId || null };
}

function parseModernHeader(value: unknown): ModernHeader | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const fields = value
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);
  const times = fields.filter((field) => field.startsWith('t='));
  if (times.length !== 1 || !/^t=\d{1,12}$/.test(times[0])) return null;
  const entries: ModernEntry[] = [];
  for (const field of fields) {
    if (!field.startsWith('v1=')) continue;
    const entry = field.slice(3);
    const split = entry.lastIndexOf(':');
    const keyId = split < 0 ? null : entry.slice(0, split);
    if (keyId !== null && !HEADER_KEY_ID_PATTERN.test(keyId)) return null;
    entries.push({ keyId, signature: entry.slice(split + 1) });
  }
  if (entries.length === 0) return null;
  return { timestamp: Number(times[0].slice(2)), entries };
}

function hmacDigest(key: string, prefix: string, rawBody: string) {
  return createHmac('sha512', key).update(prefix).update(rawBody).digest();
}

function digestMatches(expected: Buffer, signature: unknown) {
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) return false;
  return timingSafeEqual(expected, Buffer.from(signature.toLowerCase(), 'hex'));
}

function legacyWindowOpen(env: NodeJS.ProcessEnv, now: number) {
  const deadline = Date.parse(env.PAYSTACK_LEGACY_WEBHOOK_UNTIL ?? '');
  return Number.isFinite(deadline) && deadline > now && deadline - now <= PAYSTACK_LEGACY_WINDOW_MAX_MS;
}

export function authenticatePaystackWebhook(
  headers: Record<string, unknown>,
  rawBody: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): PaystackWebhookAuthentication {
  const merchantReasons: Record<string, PaystackWebhookRejection> = {};
  let headerKeyIds: string[] = [];
  let skewSeconds: number | null = null;
  const reject = (reason: PaystackWebhookRejection): PaystackWebhookAuthentication => ({
    merchant: null,
    mode: null,
    reason,
    merchantReasons,
    headerKeyIds,
    skewSeconds,
  });
  if (!rawBody) return reject('RAW_BODY_MISSING');
  let active: string;
  try {
    active = paystackMerchant(env);
  } catch {
    return reject('MERCHANT_CONFIGURATION_INVALID');
  }
  const signings = [
    signingFor(active, env.PAYSTACK_WEBHOOK_SECRET, env.PAYSTACK_WEBHOOK_KEY_ID),
    signingFor(
      env.PAYSTACK_HISTORICAL_MERCHANT_ID?.trim(),
      env.PAYSTACK_HISTORICAL_WEBHOOK_SECRET,
      env.PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID,
    ),
  ].filter((signing): signing is Signing => signing !== null);
  const modernSignings = signings.filter(
    (signing): signing is Extract<Signing, { mode: 'MODERN' }> => signing.mode === 'MODERN',
  );
  if (
    modernSignings.length === 2 &&
    (modernSignings[0].secret === modernSignings[1].secret ||
      (modernSignings[0].keyId !== null && modernSignings[0].keyId === modernSignings[1].keyId))
  ) {
    return reject('SIGNING_CONFIGURATION_OVERLAP');
  }
  const rawModern = headers['paystack-signature'];
  const modern = rawModern === undefined ? undefined : parseModernHeader(rawModern);
  if (modern === null) return reject('MODERN_HEADER_MALFORMED');
  if (modern) {
    headerKeyIds = modern.entries.map(({ keyId }) => (keyId ?? '-').slice(0, 64));
    skewSeconds = Math.round(now / 1000 - modern.timestamp);
  }
  const matches = new Map<string, 'MODERN' | 'LEGACY'>();
  for (const signing of signings) {
    if (signing.mode === 'INVALID') {
      merchantReasons[signing.merchant] = 'SIGNING_CONFIGURATION_INVALID';
      continue;
    }
    if (signing.mode === 'MODERN') {
      if (!modern) {
        merchantReasons[signing.merchant] = 'MODERN_HEADER_MISSING';
        continue;
      }
      if (Math.abs(now / 1000 - modern.timestamp) > PAYSTACK_MODERN_TOLERANCE_SECONDS) {
        merchantReasons[signing.merchant] = 'MODERN_TIMESTAMP_OUT_OF_RANGE';
        continue;
      }
      const expected = hmacDigest(signing.secret, `${modern.timestamp}.`, rawBody);
      const verified = modern.entries.some(
        ({ keyId, signature }) =>
          (signing.keyId === null || keyId === signing.keyId) && digestMatches(expected, signature),
      );
      if (verified) matches.set(signing.merchant, 'MODERN');
      else merchantReasons[signing.merchant] = 'SIGNATURE_MISMATCH';
      continue;
    }
    if (!legacyWindowOpen(env, now)) {
      merchantReasons[signing.merchant] = 'LEGACY_WINDOW_CLOSED';
      continue;
    }
    const legacy = headers['x-paystack-signature'];
    if (typeof legacy !== 'string') {
      merchantReasons[signing.merchant] = 'LEGACY_HEADER_MISSING';
      continue;
    }
    let secretKey: string;
    try {
      secretKey = originatingPaystackSecret(signing.merchant, 'test', env);
    } catch {
      merchantReasons[signing.merchant] = 'MERCHANT_CONFIGURATION_INVALID';
      continue;
    }
    if (digestMatches(hmacDigest(secretKey, '', rawBody), legacy)) matches.set(signing.merchant, 'LEGACY');
    else merchantReasons[signing.merchant] = 'SIGNATURE_MISMATCH';
  }
  if (matches.size === 1) {
    const [[merchant, mode]] = [...matches];
    return { merchant, mode, reason: null, merchantReasons, headerKeyIds, skewSeconds };
  }
  if (matches.size > 1) return reject('AMBIGUOUS_MERCHANT');
  return reject(merchantReasons[active] ?? 'SIGNATURE_MISMATCH');
}

export function describePaystackWebhookRejection(result: PaystackWebhookAuthentication): string {
  const merchants = Object.entries(result.merchantReasons)
    .map(([merchant, reason]) => `${merchant}=${reason}`)
    .join(' ');
  return [
    `reason=${result.reason ?? 'NONE'}`,
    merchants && `merchants: ${merchants}`,
    result.headerKeyIds.length > 0 && `headerKeyIds=${result.headerKeyIds.join('|')}`,
    result.skewSeconds !== null && `skewSeconds=${result.skewSeconds}`,
  ]
    .filter(Boolean)
    .join('; ');
}

export function authenticatedPaystackMerchant(
  headers: Record<string, unknown>,
  rawBody: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): string | null {
  return authenticatePaystackWebhook(headers, rawBody, env, now).merchant;
}
