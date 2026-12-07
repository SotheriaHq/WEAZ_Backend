import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const EMAIL_LINK_TTL_MS = 15 * 60 * 1000;
export const EMAIL_LINK_TTL_LABEL = '15 minutes';

const RANDOM_HEX_LENGTH = 48;
const EXPIRY_HEX_DIGITS = 11;
const EXPIRING_TOKEN_PATTERN = /^[0-9a-f]{59}$/;

export type IssuedEmailToken = {
  token: string;
  stored: string;
  expiresAt: Date;
};

export function digestEmailToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function issueExpiringEmailToken(
  now: number = Date.now(),
  ttlMs: number = EMAIL_LINK_TTL_MS,
): IssuedEmailToken {
  const expiresAtMs = now + ttlMs;
  const token =
    randomBytes(RANDOM_HEX_LENGTH / 2).toString('hex') +
    expiresAtMs.toString(16).padStart(EXPIRY_HEX_DIGITS, '0');
  return {
    token,
    stored: digestEmailToken(token),
    expiresAt: new Date(expiresAtMs),
  };
}

export function emailTokenExpired(token: string, now: number = Date.now()): boolean {
  if (!EXPIRING_TOKEN_PATTERN.test(token)) return true;
  const expiresAtMs = Number.parseInt(token.slice(RANDOM_HEX_LENGTH), 16);
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= now;
}

export function storedEmailTokenMatches(
  stored: string | null | undefined,
  token: string,
): boolean {
  if (!stored) return false;
  const expected = Buffer.from(stored);
  const presented = Buffer.from(digestEmailToken(token));
  return (
    expected.length === presented.length && timingSafeEqual(expected, presented)
  );
}
