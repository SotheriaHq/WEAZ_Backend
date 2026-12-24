export function hasSuperAdminTestMfaException(
  currentRole: string,
  appEnvironment: string | undefined = process.env.APP_ENV,
): boolean {
  const environment =
    typeof appEnvironment === 'string'
      ? appEnvironment.trim().toLowerCase()
      : '';
  return (
    currentRole === 'SuperAdmin' &&
    (environment === 'sit' || environment === 'uat')
  );
}

export function requiredRecoveryApprovals(currentRole: string): 0 | 2 {
  return hasSuperAdminTestMfaException(currentRole) ? 0 : 2;
}

export function requiresStrictStandardDeliveryPilotMfa(method: string, route: string): boolean {
  const path = ('/' + route).replace(/\/+/g, '/').replace(/\/$/, '');
  return method.toUpperCase() === 'POST' && (path === '/admin/finance/standard-delivery-pilot' || path === '/admin/finance/standard-delivery-pilot/:id/revoke');
}
