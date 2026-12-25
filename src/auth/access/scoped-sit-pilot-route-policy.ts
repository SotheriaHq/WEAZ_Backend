type State = { phase: 'pending' | 'active'; expiresAt: number; revokedAt: number | null;
  mailboxVerified: boolean; enrolledFactor: boolean; mustResetPassword: boolean; operatorAuthVersion: number | null;
  currentAuthVersion: number; issuerCurrent: boolean; factorAuthorityCurrent: boolean; operatorSessionId: string | null; currentSessionId: string; };
const setup = new Set([
  'GET /auth/profile', 'GET /auth/security/mfa', 'POST /auth/verify-email/resend', 'POST /auth/verify-email-code',
  'POST /auth/security/mfa/enrollment/request', 'POST /auth/security/mfa/enrollment/confirm',
  'POST /auth/security/mfa/totp/begin', 'POST /auth/security/mfa/totp/confirm',
  'POST /auth/security/mfa/passkeys/begin', 'POST /auth/security/mfa/passkeys/confirm', 'POST /auth/logout',
]);
const active = new Set([
  'GET /auth/profile', 'GET /auth/security/mfa', 'POST /auth/logout',
  'GET /auth/security/mfa/challenges/:id/passkey-options', 'POST /auth/security/mfa/challenges/:id/verify',
  'GET /admin/finance/standard-delivery-pilot', 'POST /admin/finance/standard-delivery-pilot',
  'POST /admin/finance/standard-delivery-pilot/:id/revoke',
]);
export function scopedPilotRouteAllowed(state: State, method: string, route: string, now: number): boolean {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(state.expiresAt) || state.expiresAt <= now ||
      state.revokedAt !== null || state.issuerCurrent !== true || state.mustResetPassword) return false;
  const key = method.toUpperCase() + ' ' + route;
  if (state.phase === 'pending' && state.operatorAuthVersion === null) {
    if (!state.mailboxVerified && key !== 'GET /auth/profile' && key !== 'GET /auth/security/mfa' &&
        key !== 'POST /auth/verify-email/resend' && key !== 'POST /auth/verify-email-code' && key !== 'POST /auth/logout') return false;
    if (state.enrolledFactor && (key.startsWith('POST /auth/security/mfa/enrollment/') ||
        key.startsWith('POST /auth/security/mfa/totp/') || key.startsWith('POST /auth/security/mfa/passkeys/'))) return false;
    return setup.has(key);
  }
  return state.phase === 'active' && state.mailboxVerified && state.enrolledFactor &&
    state.operatorAuthVersion === state.currentAuthVersion && state.factorAuthorityCurrent &&
    state.operatorSessionId === state.currentSessionId && active.has(key);
}
