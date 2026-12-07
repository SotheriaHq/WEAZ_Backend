export const LOGIN_LOCKOUT_SUSPENSION_REASON =
  'Automatic security suspension: too many failed login attempts';

export const AUTO_LOCKOUT_REASON_MARKER = 'Automatic security suspension';

export function adminSuspensionReason(
  reason: string | null | undefined,
): string | null {
  if (typeof reason !== 'string') return null;
  return reason.startsWith(AUTO_LOCKOUT_REASON_MARKER)
    ? `Admin suspension: ${reason}`
    : reason;
}
