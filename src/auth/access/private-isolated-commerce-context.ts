export const PRIVATE_ISOLATED_COMMERCE_ROUTE='aru:private-isolated-commerce-route';
export function requiresPrivateCommerceContext(marked:boolean,environment:string|undefined,runtime:string|undefined) {
  return marked && environment==='sit' && runtime==='exact-commerce-api-v1';
}
