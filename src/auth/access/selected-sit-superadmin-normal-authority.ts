/** Shared selected identity gate; explicitly unmarked existing principals retain their policy. */
export const selectedSitSuperAdminBindingAuthSelect = {
  select: {
    id: true, expiresAt: true,
    activation: { select: { id: true, activatedAt: true, factorId: true } },
    revocation: { select: { id: true } },
    // Two newest non-revoked activations are sufficient to detect overlapping live grants.
    // Pending and revoked historical leases confer no authority.
    reauthorizationLeases: {
      where: { activation: { isNot: null }, revocation: { is: null } },
      orderBy: { expiresAt: 'desc' }, take: 2,
      select: {
        id: true, bindingId: true, originalActivationId: true, baseAuthVersion: true,
        issuedAt: true, expiresAt: true, activationDeadline: true, actionExpiresAt: true,
        activation: { select: { leaseId: true, authVersion: true, activatedAt: true } },
        revocation: { select: { leaseId: true } },
      },
    },
    user: { select: { role: true, status: true, authVersion: true, isEmailVerified: true, mustResetPassword: true,
      passwordCredentialStatus: true, password: true,
      securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null }, select: { id: true, kind: true, expiresAt: true }, take: 2 },
    } },
  },
} as const;

type SelectedLease = {
  id: string; bindingId: string; originalActivationId: string; baseAuthVersion: number;
  issuedAt: Date; expiresAt: Date; activationDeadline: Date; actionExpiresAt: Date;
  activation: { leaseId: string; authVersion: number; activatedAt: Date } | null;
  revocation: { leaseId: string } | null;
};
type SelectedMarker = {
  id: string; expiresAt: Date; activation: { id: string; activatedAt: Date; factorId: string } | null;
  revocation: { id: string } | null; reauthorizationLeases: readonly SelectedLease[];
  user: { role: string; status: string; authVersion: number; isEmailVerified: boolean; mustResetPassword: boolean;
    passwordCredentialStatus: string; password: string | null; securityFactors: readonly { id: string; kind: string; expiresAt: Date | null }[] };
};
type Binding = SelectedMarker | null | undefined;
const dateMs = (value: unknown) => value instanceof Date ? value.getTime() : NaN;
const validEpoch = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** null = denied, Infinity = explicitly unmarked, otherwise the single effective deadline in ms. */
export function selectedSitSuperAdminEffectiveDeadline(marker: Binding, now = Date.now()): number | null {
  if (!Number.isFinite(now)) return null;
  if (marker === null) return Infinity;
  if (!marker || process.env.APP_ENV !== 'sit' ||
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED !== 'true' ||
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED !== 'true' ||
    process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED !== 'true' ||
    process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED !== 'true' ||
    !marker.id || !marker.activation?.id || marker.revocation !== null ||
    !Number.isFinite(dateMs(marker.activation.activatedAt)) || dateMs(marker.activation.activatedAt) > now ||
    !Number.isFinite(dateMs(marker.expiresAt)) || dateMs(marker.activation.activatedAt) >= dateMs(marker.expiresAt) ||
    !Array.isArray(marker.reauthorizationLeases) || marker.reauthorizationLeases.length > 2 ||
    marker.user?.role !== 'SuperAdmin' || marker.user.status !== 'ACTIVE' ||
    !validEpoch(marker.user.authVersion) || marker.user.isEmailVerified !== true ||
    marker.user.mustResetPassword !== false || marker.user.passwordCredentialStatus !== 'ENABLED' ||
    !marker.user.password || !Array.isArray(marker.user.securityFactors) ||
    marker.user.securityFactors.length < 1 || !marker.user.securityFactors[0]?.id) return null;

  const originalEnd = dateMs(marker.expiresAt);
  const live: SelectedLease[] = [];
  for (const lease of marker.reauthorizationLeases) {
    if (!lease?.id || lease.bindingId !== marker.id || lease.originalActivationId !== marker.activation.id ||
      lease.revocation !== null || !lease.activation || lease.activation.leaseId !== lease.id ||
      !validEpoch(lease.baseAuthVersion) || lease.activation.authVersion !== lease.baseAuthVersion + 1 ||
      !validEpoch(lease.activation.authVersion) || lease.activation.authVersion > marker.user.authVersion ||
      ![lease.issuedAt, lease.expiresAt, lease.activationDeadline, lease.actionExpiresAt, lease.activation.activatedAt]
        .every(value => Number.isFinite(dateMs(value))) ||
      dateMs(lease.issuedAt) < originalEnd || dateMs(lease.issuedAt) > dateMs(lease.activation.activatedAt) ||
      dateMs(lease.activation.activatedAt) > now || dateMs(lease.activation.activatedAt) >= dateMs(lease.activationDeadline) ||
      dateMs(lease.issuedAt) >= dateMs(lease.actionExpiresAt) ||
      dateMs(lease.activationDeadline) > dateMs(lease.actionExpiresAt) ||
      dateMs(lease.activation.activatedAt) >= dateMs(lease.actionExpiresAt) ||
      dateMs(lease.actionExpiresAt) - dateMs(lease.issuedAt) > 15 * 60_000 ||
      dateMs(lease.expiresAt) - dateMs(lease.issuedAt) > 2 * 60 * 60_000 ||
      dateMs(lease.activationDeadline) > dateMs(lease.expiresAt) ||
      dateMs(lease.activationDeadline) - dateMs(lease.issuedAt) > 15 * 60_000 ||
      dateMs(lease.activation.activatedAt) >= dateMs(lease.expiresAt)) return null;
    if (dateMs(lease.expiresAt) > now) live.push(lease);
  }
  if (originalEnd > now) return live.length === 0 ? originalEnd : null;
  if (process.env.SELECTED_SIT_SUPERADMIN_REAUTHORIZATION_ENABLED !== 'true' || live.length !== 1 ||
    live[0].activation?.authVersion !== marker.user.authVersion ||
    marker.user.securityFactors.length !== 1 || marker.user.securityFactors[0].id !== marker.activation.factorId ||
    marker.user.securityFactors[0].kind !== 'TOTP' ||
    (marker.user.securityFactors[0].expiresAt !== null && !(dateMs(marker.user.securityFactors[0].expiresAt) > now))) return null;
  return dateMs(live[0].expiresAt);
}

export function selectedSitSuperAdminNormalAuthorityAllowed(marker: Binding, now = Date.now()): boolean {
  return selectedSitSuperAdminEffectiveDeadline(marker, now) !== null;
}
