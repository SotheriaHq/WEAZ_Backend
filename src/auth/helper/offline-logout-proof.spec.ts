import { issueOfflineLogoutProof, readOfflineLogoutProof } from './offline-logout-proof';

const target = {
  sid: '123e4567-e89b-12d3-a456-426614174000',
  sub: '123e4567-e89b-12d3-a456-426614174001',
  authVersion: 2,
};
const key = 'synthetic-test-key';
const now = 1_800_000_000_000;

describe('offline logout proof policy', () => {
  it('round-trips the exact issuance identity and the earlier refresh expiry', () => {
    const expiry = now + 30_000;
    const issued = issueOfflineLogoutProof(target, expiry, key, now);
    expect(readOfflineLogoutProof(issued.logoutRevocationProof, [key], now)).toEqual(target);
    expect(issued.logoutRevocationExpiresAt).toBe(new Date(expiry).toISOString());
    expect(readOfflineLogoutProof(issued.logoutRevocationProof, [key], expiry)).toBeNull();
  });

  it('caps proof lifetime at one day for a longer-lived session', () => {
    const day = 24 * 3600 * 1000;
    const issued = issueOfflineLogoutProof(target, now + 2 * day, key, now);
    expect(issued.logoutRevocationExpiresAt).toBe(new Date(now + day).toISOString());
    expect(readOfflineLogoutProof(issued.logoutRevocationProof, ['next-key', key], now)).toEqual(target);
    expect(readOfflineLogoutProof(issued.logoutRevocationProof, ['next-key'], now)).toBeNull();
    expect(readOfflineLogoutProof(issued.logoutRevocationProof, [key], now + day)).toBeNull();
    expect(issueOfflineLogoutProof(target, now, key, now)).toEqual({});
  });

  it('uses a separate credential format and only accepts a proof in that format', () => {
    const issued = issueOfflineLogoutProof(target, now + 3000, key, now);
    expect(issued.logoutRevocationProof?.split('.')).toHaveLength(1);
    expect(readOfflineLogoutProof(undefined, [key], now)).toBeNull();
    expect(readOfflineLogoutProof('x'.repeat(513), [key], now)).toBeNull();
  });
});
