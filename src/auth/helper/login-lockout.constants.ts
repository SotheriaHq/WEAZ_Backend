/** Reason stored on a User suspended by the failed-login policy. */
export const LOGIN_LOCKOUT_SUSPENSION_REASON =
  'Automatic security suspension: too many failed login attempts';

/** Prefix that identifies any automatic (non-admin) security suspension. */
export const AUTO_LOCKOUT_REASON_MARKER = 'Automatic security suspension';

/**
 * Reason to store for an admin suspension. A lockout is exempt from commercial
 * restrictions and lifts with a password reset, so admin text must never read
 * as one: a reason starting with the marker is prefixed.
 */
export function adminSuspensionReason(
  reason: string | null | undefined,
): string | null {
  if (typeof reason !== 'string') return null;
  return reason.startsWith(AUTO_LOCKOUT_REASON_MARKER)
    ? `Admin suspension: ${reason}`
    : reason;
}
