/** Source-only selected identity gate; unmarked existing principals retain their current behavior. */
export const selectedSitSuperAdminBindingAuthSelect = {
  select: {
    id: true, expiresAt: true,
    activation: { select: { id: true, activatedAt: true } },
    revocation: { select: { id: true } },
    user: { select: { role: true, status: true, isEmailVerified: true, mustResetPassword: true,
      passwordCredentialStatus: true, password: true,
      securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null }, select: { id: true }, take: 1 },
    } },
  },
} as const;

type SelectedMarker = {
  expiresAt: Date; activation: { id: string; activatedAt: Date } | null; revocation: { id: string } | null;
  user: { role: string; status: string; isEmailVerified: boolean; mustResetPassword: boolean;
    passwordCredentialStatus: string; password: string | null; securityFactors: readonly { id: string }[] };
};

export function selectedSitSuperAdminNormalAuthorityAllowed(marker: SelectedMarker | null | undefined, now = Date.now()): boolean {
  if (!marker) return true;
  return process.env.APP_ENV === 'sit' &&
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED === 'true' &&
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED === 'true' &&
    process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED === 'true' &&
    process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED === 'true' &&
    !!marker.activation && !marker.revocation && marker.activation.activatedAt.getTime() <= now &&
    marker.expiresAt.getTime() > now &&
    marker.user.role === 'SuperAdmin' && marker.user.status === 'ACTIVE' &&
    marker.user.isEmailVerified === true && marker.user.mustResetPassword === false &&
    marker.user.passwordCredentialStatus === 'ENABLED' && !!marker.user.password &&
    marker.user.securityFactors.length === 1;
}
