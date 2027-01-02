import { selectedSitSuperAdminEffectiveDeadline, selectedSitSuperAdminNormalAuthorityAllowed } from './selected-sit-superadmin-normal-authority';
import { hasSuperAdminTestMfaException, requiredRecoveryApprovals } from './mfa-environment-policy';

describe('Selected SIT SuperAdmin strict test authority', () => {
  const original = process.env;
  const marker = {
    id: 'binding', expiresAt: new Date(3000), reauthorizationLeases: [], activation: { id: 'selected', factorId: 'verified-factor', activatedAt: new Date(1000) }, revocation: null,
    user: { role: 'SuperAdmin', status: 'ACTIVE', authVersion: 1, isEmailVerified: true, mustResetPassword: false,
      passwordCredentialStatus: 'ENABLED', password: 'opaque-hash-fixture', securityFactors: [{ id: 'verified-factor', kind: 'TOTP', expiresAt: null }] },
  };
  beforeEach(() => {
    process.env = { ...original, APP_ENV: 'sit', SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_BINDING_ENABLED: 'true', SELECTED_SIT_SUPERADMIN_SETUP_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED: 'true', SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED: 'true' };
  });
  afterEach(() => { process.env = original; });
  it('leaves unmarked legacy policy unchanged and denies selected test exemption', () => {
    expect(selectedSitSuperAdminNormalAuthorityAllowed(null, 2000)).toBe(true);
    expect(selectedSitSuperAdminNormalAuthorityAllowed(undefined, 2000)).toBe(false);
    expect(hasSuperAdminTestMfaException('SuperAdmin', 'sit')).toBe(true);
    expect(hasSuperAdminTestMfaException('SuperAdmin', 'sit', true)).toBe(false);
    expect(requiredRecoveryApprovals('SuperAdmin')).toBe(0);
    expect(requiredRecoveryApprovals('SuperAdmin', true)).toBe(2);
  });
  it('allows only a current unrevoked, activated, real mailbox/password/factor setup', () => {
    expect(selectedSitSuperAdminNormalAuthorityAllowed(marker, 2000)).toBe(true);
    expect(selectedSitSuperAdminNormalAuthorityAllowed({ ...marker, activation: null }, 2000)).toBe(false);
    expect(selectedSitSuperAdminNormalAuthorityAllowed({ ...marker, revocation: { id: 'revoked' } }, 2000)).toBe(false);
    expect(selectedSitSuperAdminNormalAuthorityAllowed(marker, 3000)).toBe(false);
    expect(selectedSitSuperAdminNormalAuthorityAllowed({ ...marker, user: { ...marker.user, isEmailVerified: false } }, 2000)).toBe(false);
    expect(selectedSitSuperAdminNormalAuthorityAllowed({ ...marker, user: { ...marker.user, mustResetPassword: true } }, 2000)).toBe(false);
    expect(selectedSitSuperAdminNormalAuthorityAllowed({ ...marker, user: { ...marker.user, securityFactors: [] } }, 2000)).toBe(false);
    process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED = 'false';
    expect(selectedSitSuperAdminNormalAuthorityAllowed(marker, 2000)).toBe(false);
    process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED = 'true';
    process.env.APP_ENV = 'uat';
    expect(selectedSitSuperAdminNormalAuthorityAllowed(marker, 2000)).toBe(false);
  });

  const lease = {
    id: 'lease', bindingId: 'binding', originalActivationId: 'selected', baseAuthVersion: 1,
    issuedAt: new Date(3100), expiresAt: new Date(8000), activationDeadline: new Date(5000),
    actionExpiresAt: new Date(5000), activation: { leaseId: 'lease', authVersion: 2, activatedAt: new Date(4000) },
    revocation: null,
  };
  const renewed = { ...marker, user: { ...marker.user, authVersion: 2 }, reauthorizationLeases: [lease] };
  it('admits only the new personal activation epoch and clamps exactly at expiry', () => {
    expect(selectedSitSuperAdminEffectiveDeadline(renewed, 4500)).toBe(8000);
    expect(selectedSitSuperAdminEffectiveDeadline(renewed, 7999)).toBe(8000);
    expect(selectedSitSuperAdminEffectiveDeadline(renewed, 8000)).toBeNull();
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, user: { ...renewed.user, authVersion: 3 } }, 4500)).toBeNull();
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, user: { ...renewed.user, authVersion: 1 } }, 4500)).toBeNull();
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, revocation: { id: 'revoked' } }, 4500)).toBeNull();
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, reauthorizationLeases: [] }, 4500)).toBeNull();
    for (const securityFactors of [
      [{ id: 'different', kind: 'TOTP', expiresAt: null }],
      [{ id: 'verified-factor', kind: 'PASSKEY', expiresAt: null }],
      [{ id: 'verified-factor', kind: 'TOTP', expiresAt: new Date(4500) }],
      [{ id: 'verified-factor', kind: 'TOTP', expiresAt: null }, { id: 'second', kind: 'TOTP', expiresAt: null }],
    ]) expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, user: { ...renewed.user, securityFactors } }, 4500)).toBeNull();
    process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED = 'false';
    expect(selectedSitSuperAdminEffectiveDeadline(renewed, 4500)).toBeNull();
    expect(selectedSitSuperAdminEffectiveDeadline(marker, 2000)).toBe(3000);
  });
  it.each([
    { ...lease, activation: null },
    { ...lease, bindingId: 'foreign' },
    { ...lease, originalActivationId: 'foreign' },
    { ...lease, activation: { ...lease.activation, leaseId: 'foreign' } },
    { ...lease, baseAuthVersion: 0 },
    { ...lease, revocation: { leaseId: 'lease' } },
    { ...lease, issuedAt: new Date(2900) },
    { ...lease, actionExpiresAt: new Date(3100) },
    { ...lease, actionExpiresAt: new Date(3500) },
    { ...lease, actionExpiresAt: new Date(4000), activationDeadline: new Date(4000) },
    { ...lease, activationDeadline: new Date(4000) },
    { ...lease, expiresAt: new Date(NaN) },
    { ...lease, expiresAt: new Date(lease.issuedAt.getTime() + 2 * 60 * 60_000 + 1) },
    { ...lease, actionExpiresAt: new Date(lease.issuedAt.getTime() + 15 * 60_000 + 1) },
  ])('denies malformed, unactivated or revoked lease %#', invalid => {
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, reauthorizationLeases: [invalid] }, 4500)).toBeNull();
  });
  it('denies overlap even if the other live lease has the older epoch', () => {
    const other = { ...lease, id: 'other', baseAuthVersion: 0,
      activation: { ...lease.activation, leaseId: 'other', authVersion: 1 } };
    expect(selectedSitSuperAdminEffectiveDeadline({ ...renewed, reauthorizationLeases: [lease, other] }, 4500)).toBeNull();
  });
});
