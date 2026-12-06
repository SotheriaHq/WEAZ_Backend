import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Proof that the brand looked up and saw one exact destination before saving it.
 * Binds brand, bank, account number and the provider holder name for 15 minutes.
 * It proves deliberate confirmation of a lookup, never ownership of the account.
 */
export const DESTINATION_CONFIRMATION_TTL_MS = 15 * 60 * 1000;
const VERSION = 'v1';
const MAX_TOKEN_LENGTH = 2048;

type Destination = {
  brandId: string;
  bankCode: string;
  accountNumber: string;
  holderName: string;
};

const normalizeName = (value: string) =>
  value.normalize('NFC').trim().replace(/\s+/gu, ' ').toUpperCase();

function mac(key: Buffer, destination: Destination, expiresAt: number, encodedName: string) {
  return createHmac('sha256', key)
    .update(
      [
        'aru:payout-destination-confirmation',
        VERSION,
        destination.brandId,
        destination.bankCode,
        destination.accountNumber,
        encodedName,
        String(expiresAt),
      ].join('|'),
    )
    .digest('base64url');
}

/** Derives a purpose-bound key so the token never shares a key with stored ciphertext. */
export function destinationConfirmationKey(storeSecretKey: Buffer): Buffer {
  return createHmac('sha256', storeSecretKey)
    .update('aru:payout-destination-confirmation-key:v1')
    .digest();
}

export function issueDestinationConfirmation(
  key: Buffer,
  destination: Destination,
  now: number,
): { token: string; expiresAt: Date } {
  const expiresAt = now + DESTINATION_CONFIRMATION_TTL_MS;
  const encodedName = Buffer.from(normalizeName(destination.holderName), 'utf8').toString(
    'base64url',
  );
  return {
    token: [VERSION, String(expiresAt), encodedName, mac(key, destination, expiresAt, encodedName)].join('.'),
    expiresAt: new Date(expiresAt),
  };
}

/** Returns the confirmed holder name, or null for any malformed, foreign, altered or expired token. */
export function verifyDestinationConfirmation(
  key: Buffer,
  token: unknown,
  destination: Omit<Destination, 'holderName'>,
  now: number,
): string | null {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const [, rawExpiry, encodedName, signature] = parts;
  if (!/^\d{13}$/.test(rawExpiry) || !/^[A-Za-z0-9_-]{1,512}$/.test(encodedName)) return null;
  const expiresAt = Number(rawExpiry);
  if (
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + DESTINATION_CONFIRMATION_TTL_MS
  )
    return null;
  const holderName = Buffer.from(encodedName, 'base64url').toString('utf8');
  if (Buffer.from(holderName, 'utf8').toString('base64url') !== encodedName) return null;
  const expected = Buffer.from(mac(key, { ...destination, holderName }, expiresAt, encodedName));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return holderName;
}
