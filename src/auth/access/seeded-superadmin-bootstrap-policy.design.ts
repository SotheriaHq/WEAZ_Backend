/**
 * Design-only predicates for the owner-authorized, seed-only SuperAdmin lifecycle.
 * This module deliberately does not authenticate actors, inspect the environment,
 * reserve slots, issue credentials, modify users or grant runtime authority.
 * Callers must independently prove and transactionally bind every input before
 * a future reviewed seed integration. No current runtime code imports it.
 */
export type SeedReservation = Readonly<{
  environment: string;
  featureEnabled: boolean;
  configuredCap: number;
  occupiedSlots: readonly number[];
  trustedDeploymentVerified: boolean;
  ownerAuthorizationVerified: boolean;
  authorizationDigest: string;
  requestDigest: string;
  nonceUnused: boolean;
  normalizedEmailAvailable: boolean;
  pendingEmailAvailable: boolean;
}>;

const digest = /^[a-f0-9]{64}$/;

/** A legacy incumbent, pending selection or suspended selected identity consumes a slot. */
export function proposedSeedSlot(input: SeedReservation): 1 | 2 | null {
  const cap = input.configuredCap;
  if (input.environment !== 'sit' || input.featureEnabled !== true ||
      (cap !== 1 && cap !== 2) || input.trustedDeploymentVerified !== true ||
      input.ownerAuthorizationVerified !== true || input.nonceUnused !== true ||
      input.normalizedEmailAvailable !== true || input.pendingEmailAvailable !== true ||
      !digest.test(input.authorizationDigest) || input.authorizationDigest !== input.requestDigest ||
      input.occupiedSlots.some(slot => !Number.isSafeInteger(slot) || slot < 1 || slot > cap) ||
      new Set(input.occupiedSlots).size !== input.occupiedSlots.length) return null;
  for (const slot of [1, 2] as const) {
    if (slot <= cap && !input.occupiedSlots.includes(slot)) return slot;
  }
  return null;
}

type SeedSetup = Readonly<{
  environment: string;
  featureEnabled: boolean;
  markerVerified: boolean;
  selected: boolean;
  passwordResetRequired: boolean;
  mailboxVerified: boolean;
  authenticatorVerified: boolean;
  revoked: boolean;
  expiresAt: number;
  now: number;
}>;

function currentSelection(input: SeedSetup): boolean {
  return input.environment === 'sit' && input.featureEnabled === true &&
    input.markerVerified === true && input.selected === true && input.revoked === false &&
    Number.isSafeInteger(input.now) && Number.isSafeInteger(input.expiresAt) &&
    input.now >= 0 && input.expiresAt > input.now;
}

type SetupRoute = Readonly<{ method: string; route: string }>;
const verifyRoutes = new Set([
  'GET /auth/profile',
  'GET /auth/security/mfa',
  'POST /auth/verify-email/resend',
  'POST /auth/verify-email-code',
  'POST /auth/logout',
]);
const enrollmentRoutes = new Set([
  'POST /auth/security/mfa/enrollment/request',
  'POST /auth/security/mfa/enrollment/confirm',
  'POST /auth/security/mfa/totp/begin',
  'POST /auth/security/mfa/totp/confirm',
  'POST /auth/security/mfa/passkeys/begin',
  'POST /auth/security/mfa/passkeys/confirm',
]);

/** Password reset remains a separate mailbox-controlled public flow. */
export function proposedSeedSetupRouteAllowed(input: SeedSetup, operation: SetupRoute): boolean {
  if (!currentSelection(input) || input.passwordResetRequired !== false) return false;
  const key = operation.method + ' ' + operation.route;
  if (verifyRoutes.has(key)) return true;
  return input.mailboxVerified === true && input.authenticatorVerified === false && enrollmentRoutes.has(key);
}

type SeedPrivilegedUse = SeedSetup & Readonly<{
  normalCurrentSession: boolean;
  currentAuthVersion: boolean;
  currentFactorAuthority: boolean;
  exactScopeAllowed: boolean;
  exactOperationProofVerified: boolean;
}>;

/**
 * Never accepts a generic SIT/UAT SuperAdmin exemption. Exact sensitive action
 * authorization, including existing independent recovery/refund requirements,
 * remains a separate mandatory gate; this only describes selected identity admission.
 */
export function proposedSeedPrivilegedUseAllowed(input: SeedPrivilegedUse): boolean {
  return currentSelection(input) && input.passwordResetRequired === false &&
    input.mailboxVerified === true && input.authenticatorVerified === true &&
    input.normalCurrentSession === true && input.currentAuthVersion === true &&
    input.currentFactorAuthority === true && input.exactScopeAllowed === true &&
    input.exactOperationProofVerified === true;
}
