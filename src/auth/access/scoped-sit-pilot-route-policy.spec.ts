import { scopedPilotRouteAllowed } from './scoped-sit-pilot-route-policy';

describe('scoped pilot route admission draft', () => {
  const now = 1000;
  const pending = { phase: 'pending' as const, expiresAt: 2000, revokedAt: null, issuerCurrent: true,
    mailboxVerified: false, enrolledFactor: false, mustResetPassword: false, currentAuthVersion: 2, operatorAuthVersion: null, factorAuthorityCurrent: true, operatorSessionId: null, currentSessionId: 'session' };
  const active = { ...pending, phase: 'active' as const, mailboxVerified: true, enrolledFactor: true, operatorAuthVersion: 2, operatorSessionId: 'session' };
  it('allows own setup only, and never opens arbitrary admin or recovery paths', () => {
    expect(scopedPilotRouteAllowed(pending,'POST','/auth/verify-email/resend',now)).toBe(true);
    expect(scopedPilotRouteAllowed(pending,'POST','/auth/security/mfa/enrollment/request',now)).toBe(false);
    expect(scopedPilotRouteAllowed({...pending,mailboxVerified:true},'POST','/auth/security/mfa/enrollment/request',now)).toBe(true);
    expect(scopedPilotRouteAllowed({...pending,mailboxVerified:true,enrolledFactor:true},'POST','/auth/security/mfa/totp/begin',now)).toBe(false);
    expect(scopedPilotRouteAllowed(pending,'POST','/admin/finance/standard-delivery-pilot',now)).toBe(false);
    for (const route of ['/admin/users','/admin/security/mfa-recovery','/auth/studio-handoff','/auth/change-email/request','/auth/security/mfa/recovery-codes/regenerate','/store/wallet']) {
      expect(scopedPilotRouteAllowed(active,'POST',route,now)).toBe(false);
    }
  });
  it('limits active path shape and denies expired, revoked, changed or unavailable authority', () => {
    expect(scopedPilotRouteAllowed(active,'POST','/admin/finance/standard-delivery-pilot',now)).toBe(true);
    expect(scopedPilotRouteAllowed(active,'GET','/admin/finance/standard-delivery-pilot/capability',now)).toBe(false);
    expect(scopedPilotRouteAllowed(active,'POST','/admin/finance/standard-delivery-pilot/unknown',now)).toBe(false);
    for (const patch of [{ expiresAt: now }, { revokedAt: now }, { issuerCurrent: false },
      { mailboxVerified: false }, { enrolledFactor: false }, { mustResetPassword: true }, { currentAuthVersion: 3 }, { factorAuthorityCurrent: false }, { currentSessionId: 'other' }]) {
      expect(scopedPilotRouteAllowed({...active,...patch},'POST','/admin/finance/standard-delivery-pilot',now)).toBe(false);
    }
  });
});
