import { createHmac } from 'crypto';
import {
  DESTINATION_CONFIRMATION_TTL_MS,
  destinationConfirmationKey,
  issueDestinationConfirmation,
  verifyDestinationConfirmation,
} from './payment-destination-confirmation';

const NOW = Date.UTC(2026, 11, 6, 12);
const key = destinationConfirmationKey(Buffer.alloc(32, 7));
const destination = { brandId: 'brand-1', bankCode: '058', accountNumber: '0123456789' };
const issue = (holderName = 'Okafor  Ada', at = NOW) =>
  issueDestinationConfirmation(key, { ...destination, holderName }, at);

describe('destination confirmation token', () => {
  it('returns the normalised holder name for the exact destination it was issued for', () => {
    const { token, expiresAt } = issue();
    expect(expiresAt.getTime()).toBe(NOW + DESTINATION_CONFIRMATION_TTL_MS);
    expect(verifyDestinationConfirmation(key, token, destination, NOW + 1000)).toBe('OKAFOR ADA');
  });

  it('keeps non-ASCII holder names intact', () => {
    const { token } = issue('Ọkàfọ̀ Adá');
    expect(verifyDestinationConfirmation(key, token, destination, NOW)).toBe('Ọkàfọ̀ Adá'.normalize('NFC').toUpperCase());
  });

  it.each([
    ['another brand', { brandId: 'brand-2' }],
    ['another bank', { bankCode: '044' }],
    ['another account number', { accountNumber: '0123456780' }],
  ])('is refused for %s', (_label, change) => {
    const { token } = issue();
    expect(verifyDestinationConfirmation(key, token, { ...destination, ...change }, NOW)).toBeNull();
  });

  it('is refused at and after expiry', () => {
    const { token } = issue();
    expect(verifyDestinationConfirmation(key, token, destination, NOW + DESTINATION_CONFIRMATION_TTL_MS)).toBeNull();
    expect(verifyDestinationConfirmation(key, token, destination, NOW + DESTINATION_CONFIRMATION_TTL_MS + 1)).toBeNull();
  });

  it('refuses an expiry further ahead than one TTL (clock skew or forged lifetime)', () => {
    const { token } = issue('Okafor Ada', NOW + 60_000);
    expect(verifyDestinationConfirmation(key, token, destination, NOW)).toBeNull();
  });

  it('is refused under another key', () => {
    const { token } = issue();
    const otherKey = destinationConfirmationKey(Buffer.alloc(32, 8));
    expect(verifyDestinationConfirmation(otherKey, token, destination, NOW)).toBeNull();
  });

  it('derives a purpose-bound key distinct from the storage key', () => {
    const storage = Buffer.alloc(32, 7);
    expect(destinationConfirmationKey(storage).equals(storage)).toBe(false);
    expect(destinationConfirmationKey(storage).length).toBe(32);
  });

  it('refuses a token whose holder name was swapped', () => {
    const { token } = issue();
    const [version, expiry, , signature] = token.split('.');
    const forgedName = Buffer.from('BELLO MUSA', 'utf8').toString('base64url');
    expect(verifyDestinationConfirmation(key, [version, expiry, forgedName, signature].join('.'), destination, NOW)).toBeNull();
  });

  it('refuses a token whose expiry was extended, even with a recomputed-looking shape', () => {
    const { token } = issue();
    const [version, , name, signature] = token.split('.');
    const extended = String(NOW + DESTINATION_CONFIRMATION_TTL_MS - 1);
    expect(verifyDestinationConfirmation(key, [version, extended, name, signature].join('.'), destination, NOW)).toBeNull();
  });

  it('refuses a token signed with the raw storage key instead of the derived key', () => {
    const storage = Buffer.alloc(32, 7);
    const expiry = NOW + 60_000;
    const name = Buffer.from('OKAFOR ADA', 'utf8').toString('base64url');
    const mac = createHmac('sha256', storage)
      .update(['aru:payout-destination-confirmation', 'v1', 'brand-1', '058', '0123456789', name, String(expiry)].join('|'))
      .digest('base64url');
    expect(verifyDestinationConfirmation(key, ['v1', String(expiry), name, mac].join('.'), destination, NOW)).toBeNull();
  });

  it.each([
    ['undefined', undefined],
    ['a number', 42],
    ['an empty string', ''],
    ['too long', 'v1.' + 'a'.repeat(2048)],
    ['the wrong version', () => issue().token.replace(/^v1\./u, 'v2.')],
    ['too few parts', () => issue().token.split('.').slice(0, 3).join('.')],
    ['too many parts', () => `${issue().token}.extra`],
    ['a non-numeric expiry', () => issue().token.replace(/^v1\.\d+/u, 'v1.abcdefghijklm')],
    ['a short expiry', () => issue().token.replace(/^v1\.\d+/u, 'v1.123')],
    ['non-canonical base64 in the name', () => {
      const [v, e, n, s] = issue().token.split('.');
      return [v, e, `${n}=`, s].join('.');
    }],
    ['a truncated signature', () => issue().token.slice(0, -2)],
  ])('refuses %s', (_label, value) => {
    const token = typeof value === 'function' ? value() : value;
    expect(verifyDestinationConfirmation(key, token, destination, NOW)).toBeNull();
  });
});
