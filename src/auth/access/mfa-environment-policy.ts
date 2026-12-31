export function hasSuperAdminTestMfaException(
  currentRole: string,
  appEnvironment: string | undefined = process.env.APP_ENV,
  selectedSeedIdentity = false,
): boolean {
  const environment =
    typeof appEnvironment === 'string'
      ? appEnvironment.trim().toLowerCase()
      : '';
  return (
    !selectedSeedIdentity && currentRole === 'SuperAdmin' &&
    (environment === 'sit' || environment === 'uat')
  );
}

export function requiredRecoveryApprovals(currentRole: string, selectedSeedIdentity = false): 0 | 2 {
  return hasSuperAdminTestMfaException(currentRole, undefined, selectedSeedIdentity) ? 0 : 2;
}

/** Exact sandbox financial admission always requires the per-action proof. */
export function requiresStrictTestRefundPermitMfa(method:string,route:string):boolean {
  const path=('/'+route).replace(/\/+/g,'/').replace(/\/$/,'');
  return method.toUpperCase()==='POST' && path==='/admin/custom-order-queue/orders/:id/test-fee-refund-permit';
}

export function requiresStrictStandardDeliveryPilotMfa(method: string, route: string): boolean {
  const path = ('/' + route).replace(/\/+/g, '/').replace(/\/$/, '');
  return method.toUpperCase() === 'POST' && (path === '/admin/finance/standard-delivery-pilot' || path === '/admin/finance/standard-delivery-pilot/:id/revoke');
}
