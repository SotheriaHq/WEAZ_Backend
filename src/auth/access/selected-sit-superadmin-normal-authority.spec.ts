import { selectedSitSuperAdminNormalAuthorityAllowed } from './selected-sit-superadmin-normal-authority';
import { hasSuperAdminTestMfaException, requiredRecoveryApprovals } from './mfa-environment-policy';

describe('Selected SIT SuperAdmin strict test authority', () => {
  const original = process.env;
  const marker = {
    expiresAt: new Date(3000), activation: { id: 'selected', activatedAt: new Date(1000) }, revocation: null,
    user: { role: 'SuperAdmin', status: 'ACTIVE', isEmailVerified: true, mustResetPassword: false,
      passwordCredentialStatus: 'ENABLED', password: 'opaque-hash-fixture', securityFactors: [{ id: 'verified-factor' }] },
  };
  beforeEach(() => {
    process.env = { ...original, APP_ENV: 'sit', SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_BINDING_ENABLED: 'true', SELECTED_SIT_SUPERADMIN_SETUP_ENABLED: 'true',
      SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED: 'true' };
  });
  afterEach(() => { process.env = original; });
  it('leaves unmarked legacy policy unchanged and denies selected test exemption', () => {
    expect(selectedSitSuperAdminNormalAuthorityAllowed(null, 2000)).toBe(true);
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
});
