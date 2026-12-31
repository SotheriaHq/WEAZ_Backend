import {
  proposedSeedSlot, proposedSeedSetupRouteAllowed, proposedSeedPrivilegedUseAllowed,
  type SeedReservation,
} from './seeded-superadmin-bootstrap-policy.design';

const requestDigest = 'a'.repeat(64);
const reservation: SeedReservation = {
  environment: 'sit', featureEnabled: true, configuredCap: 2, occupiedSlots: [1],
  trustedDeploymentVerified: true, ownerAuthorizationVerified: true,
  authorizationDigest: requestDigest, requestDigest, nonceUnused: true,
  normalizedEmailAvailable: true, pendingEmailAvailable: true,
};
const setup = {
  environment: 'sit', featureEnabled: true, markerVerified: true, selected: true,
  passwordResetRequired: false, mailboxVerified: false, authenticatorVerified: false,
  revoked: false, expiresAt: 3000, now: 2000,
};

describe('Design only: owner-authorized seed-only SuperAdmin policy', () => {
  it('permits only one or two selected slots, counting incumbents and reservations', () => {
    expect(proposedSeedSlot({ ...reservation, occupiedSlots: [], configuredCap: 1 })).toBe(1);
    expect(proposedSeedSlot({ ...reservation, configuredCap: 1 })).toBeNull();
    expect(proposedSeedSlot(reservation)).toBe(2);
    expect(proposedSeedSlot({ ...reservation, occupiedSlots: [1, 2] })).toBeNull();
    expect(proposedSeedSlot({ ...reservation, occupiedSlots: [2] })).toBe(1);
    for (const cap of [0, 3, Infinity, NaN]) expect(proposedSeedSlot({ ...reservation, configuredCap: cap })).toBeNull();
    for (const occupiedSlots of [[1, 1], [3], [0], [-1], [1.5]]) expect(proposedSeedSlot({ ...reservation, occupiedSlots })).toBeNull();
  });
  it('fails closed without trusted deployment, owner exact approval, free identity and unused nonce', () => {
    for (const environment of ['production', 'uat', 'test', '', 'SIT']) {
      expect(proposedSeedSlot({ ...reservation, environment })).toBeNull();
    }
    for (const field of ['featureEnabled', 'trustedDeploymentVerified', 'ownerAuthorizationVerified', 'nonceUnused',
      'normalizedEmailAvailable', 'pendingEmailAvailable'] as const) {
      expect(proposedSeedSlot({ ...reservation, [field]: false })).toBeNull();
    }
    expect(proposedSeedSlot({ ...reservation, authorizationDigest: 'b'.repeat(64) })).toBeNull();
    expect(proposedSeedSlot({ ...reservation, authorizationDigest: '', requestDigest: '' })).toBeNull();
  });
  it('allows only exact setup operations after reset, and no factor enrollment until real mailbox verification', () => {
    expect(proposedSeedSetupRouteAllowed(setup, { method: 'POST', route: '/auth/verify-email/resend' })).toBe(true);
    expect(proposedSeedSetupRouteAllowed(setup, { method: 'POST', route: '/auth/verify-email-code' })).toBe(true);
    expect(proposedSeedSetupRouteAllowed(setup, { method: 'POST', route: '/auth/security/mfa/totp/begin' })).toBe(false);
    expect(proposedSeedSetupRouteAllowed({ ...setup, mailboxVerified: true }, { method: 'POST', route: '/auth/security/mfa/totp/begin' })).toBe(true);
    expect(proposedSeedSetupRouteAllowed({ ...setup, mailboxVerified: true, authenticatorVerified: true }, { method: 'POST', route: '/auth/security/mfa/totp/begin' })).toBe(false);
    for (const route of ['/admin/dashboard', '/admin/users', '/admin/finance', '/auth/profile/other', '/brands', '/market']) {
      expect(proposedSeedSetupRouteAllowed(setup, { method: 'GET', route })).toBe(false);
    }
    expect(proposedSeedSetupRouteAllowed({ ...setup, passwordResetRequired: true }, { method: 'GET', route: '/auth/profile' })).toBe(false);
    expect(proposedSeedSetupRouteAllowed({ ...setup, revoked: true }, { method: 'GET', route: '/auth/profile' })).toBe(false);
    expect(proposedSeedSetupRouteAllowed({ ...setup, now: setup.expiresAt }, { method: 'GET', route: '/auth/profile' })).toBe(false);
  });
  it('requires both real identity setup and current strict scoped proof; no environment exemption', () => {
    const ready = { ...setup, mailboxVerified: true, authenticatorVerified: true,
      normalCurrentSession: true, currentAuthVersion: true, currentFactorAuthority: true,
      exactScopeAllowed: true, exactOperationProofVerified: true };
    expect(proposedSeedPrivilegedUseAllowed(ready)).toBe(true);
    for (const field of ['featureEnabled', 'markerVerified', 'selected', 'mailboxVerified', 'authenticatorVerified',
      'normalCurrentSession', 'currentAuthVersion', 'currentFactorAuthority', 'exactScopeAllowed', 'exactOperationProofVerified'] as const) {
      expect(proposedSeedPrivilegedUseAllowed({ ...ready, [field]: false })).toBe(false);
    }
    expect(proposedSeedPrivilegedUseAllowed({ ...ready, passwordResetRequired: true })).toBe(false);
    expect(proposedSeedPrivilegedUseAllowed({ ...ready, revoked: true })).toBe(false);
    expect(proposedSeedPrivilegedUseAllowed({ ...ready, now: ready.expiresAt })).toBe(false);
    expect(proposedSeedPrivilegedUseAllowed({ ...ready, environment: 'uat' })).toBe(false);
  });
});
