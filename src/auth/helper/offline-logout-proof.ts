import { createHmac, timingSafeEqual } from 'node:crypto';

const PREFIX = 'olu1';
const CONTEXT = 'aru:auth:deferred-logout:revocation-only:v1';
const MAX_AGE = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Target = { sid: string; sub: string; authVersion: number };

function mac(payload: string, key: string): Buffer {
  const separatedKey = createHmac('sha256', key).update(CONTEXT).digest();
  return createHmac('sha256', separatedKey).update(payload).digest();
}

export function issueOfflineLogoutProof(target: Target, refreshExpiry: number, key: string, now = Date.now()) {
  const exp = Math.min(now + MAX_AGE, refreshExpiry);
  if (exp <= now) return {};
  const payload = Buffer.from(JSON.stringify({ ...target, exp })).toString('base64url');
  return { logoutRevocationProof: `${PREFIX}:${payload}:${mac(payload, key).toString('base64url')}`,
    logoutRevocationExpiresAt: new Date(exp).toISOString() };
}

export function readOfflineLogoutProof(raw: unknown, keys: string[], now = Date.now()): Target | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  const match = /^olu1:([\w-]+):([\w-]{43})$/.exec(raw);
  if (!match) return null;
  const [, payload, signature] = match;
  const decoded = Buffer.from(signature, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== signature ||
      !keys.some(key => timingSafeEqual(decoded, mac(payload, key)))) return null;
  try {
    const { sid, sub, authVersion, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof sid !== 'string' || !UUID.test(sid) || typeof sub !== 'string' || !UUID.test(sub) ||
        !Number.isSafeInteger(authVersion) || authVersion < 0 || !Number.isSafeInteger(exp) ||
        exp <= now || exp > now + MAX_AGE) return null;
    return { sid, sub, authVersion };
  } catch {
    return null;
  }
}
