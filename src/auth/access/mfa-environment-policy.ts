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
  return method.toUpperCase()==='POST' && (path==='/admin/custom-order-queue/orders/:id/test-fee-refund-permit' || path==='/admin/isolated-commerce/:id/checkout-approval' || path==='/admin/dispute-queue/:id/test-fee-refund-resolution'||(process.env.ARU_ISOLATED_COMMERCE_RUNTIME==='exact-commerce-api-v1'&&
    (path==='/admin/isolated-commerce/:id/provider-credential-approval'||path==='/admin/isolated-commerce/:id/issuer-admission'||path==='/admin/dispute-queue/:id/claim')));
}

export function requiresStrictStandardDeliveryPilotMfa(method: string, route: string): boolean {
  const path = ('/' + route).replace(/\/+/g, '/').replace(/\/$/, '');
  return method.toUpperCase() === 'POST' && (path === '/admin/finance/standard-delivery-pilot' || path === '/admin/finance/standard-delivery-pilot/:id/revoke');
}
