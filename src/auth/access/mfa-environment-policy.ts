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

/** Exact sandbox financial admission always requires the per-action proof. */
export function requiresStrictTestRefundPermitMfa(method:string,route:string):boolean {
  const path=('/'+route).replace(/\/+/g,'/').replace(/\/$/,'');
  return method.toUpperCase()==='POST' && path==='/admin/custom-order-queue/orders/:id/test-fee-refund-permit';
}

export function requiresStrictStandardDeliveryPilotMfa(method: string, route: string): boolean {
  const path = ('/' + route).replace(/\/+/g, '/').replace(/\/$/, '');
  return method.toUpperCase() === 'POST' && (path === '/admin/finance/standard-delivery-pilot' || path === '/admin/finance/standard-delivery-pilot/:id/revoke');
}

export function requiresStrictScopedPilotIssuerMfa(method: string, route: string): boolean {
  const path = ('/' + route).replace(/\/+/g, '/').replace(/\/$/, '');
  return method.toUpperCase() === 'POST' && (
    path === '/admin/users/scoped-sit-pilot-operator' ||
    path === '/admin/users/scoped-sit-pilot-operator/:id/activate' ||
    path === '/admin/users/scoped-sit-pilot-operator/:id/revoke'
  );
}
