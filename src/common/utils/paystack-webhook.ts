import { createHmac, timingSafeEqual } from 'crypto';
import { originatingPaystackSecret, paystackMerchant } from './paystack-secret';

export function authenticatedPaystackMerchant(
  headers: Record<string, unknown>, rawBody: string | undefined,
  env: NodeJS.ProcessEnv = process.env, now = Date.now(),
): string | null {
  if (!rawBody) return null;
  const active = paystackMerchant(env);
  const candidates = [
    [active, env.PAYSTACK_WEBHOOK_SECRET, env.PAYSTACK_WEBHOOK_KEY_ID],
    [env.PAYSTACK_HISTORICAL_MERCHANT_ID?.trim(), env.PAYSTACK_HISTORICAL_WEBHOOK_SECRET, env.PAYSTACK_HISTORICAL_WEBHOOK_KEY_ID],
  ];
  if (candidates[1][1] && candidates[1][1] === candidates[0][1]) return null;
  const modern = headers['paystack-signature'];
  const matches = new Set<string>();
  function equal(signature: string, key: string, prefix = '') {
    if (!/^[a-f0-9]{128}$/.test(signature)) return false;
    const expected = createHmac('sha512', key).update(prefix).update(rawBody!).digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  }
  if (modern !== undefined) {
    if (typeof modern !== 'string' || modern.length > 2048) return null;
    const fields = modern.split(',').map(field => field.trim());
    const times = fields.filter(field => field.startsWith('t='));
    if (times.length !== 1 || !/^t=\d{1,12}$/.test(times[0])) return null;
    const timestamp = times[0].slice(2);
    if (Math.abs(now / 1000 - Number(timestamp)) > 300) return null;
    for (const [id, secret, keyId] of candidates) {
      if (!id || !secret?.startsWith('whsec_') || !keyId?.startsWith('whk_')) continue;
      const prefix = `v1=${keyId}:`;
      if (fields.some(field => field.startsWith(prefix) && equal(field.slice(prefix.length), secret, timestamp + '.'))) matches.add(id);
    }
  } else {
    const deadline = Date.parse(env.PAYSTACK_LEGACY_WEBHOOK_UNTIL ?? '');
    const legacy = headers['x-paystack-signature'];
    if (typeof legacy !== 'string' || !Number.isFinite(deadline) || deadline <= now || deadline - now > 7 * 86400000) return null;
    for (const [id] of candidates) {
      if (id && equal(legacy, originatingPaystackSecret(id, 'test', env))) matches.add(id);
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}
