import 'reflect-metadata';
import { MODULE_METADATA, PATH_METADATA, METHOD_METADATA, GUARDS_METADATA, INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { AuthIntentGuard } from 'src/auth/guard/auth-intent.guard';
import { AdaptiveAccessInterceptor } from 'src/auth/access/adaptive-access.interceptor';
import { PrivateIsolatedCommerceRoutesModule, requireDedicatedRoute, IndependentlyIssuedPilotScope } from './isolated-commerce-api-routes';
import { PrivateIsolatedCommerceBusinessModule } from './isolated-commerce-private-business.module';
import { PrivateCommerceLoginRoutes } from './isolated-commerce-private-login';
import { PrivateCommerceJwtStrategy } from './isolated-commerce-private-jwt.strategy';
import { PrivateIsolatedSecurityModule, PrivateIsolatedIssuerRoutes, PrivateIsolatedStepUpRoutes } from './isolated-commerce-private-security-routes';
import { PrivateIsolatedScopeModule, ExistingIndependentPrivatePilotScope } from './isolated-commerce-private-scope';
import { PRIVATE_ISOLATED_COMMERCE_ROUTE, requiresPrivateCommerceContext } from 'src/auth/access/private-isolated-commerce-context';
describe('unregistered exact private commerce route layer',()=>{
  it('declares only exact pilot routes and real authentication/context guards; imports no broad application graph',()=>{
    const module=PrivateIsolatedCommerceRoutesModule;
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS,module)??[]).toEqual([PrivateIsolatedSecurityModule,PrivateIsolatedCommerceBusinessModule]);
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS,PrivateIsolatedSecurityModule)).toEqual([PrivateIsolatedIssuerRoutes,PrivateIsolatedStepUpRoutes,PrivateCommerceLoginRoutes]);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS,PrivateIsolatedSecurityModule)).toContain(PrivateCommerceJwtStrategy);
    expect((Reflect.getMetadata(MODULE_METADATA.IMPORTS,PrivateIsolatedSecurityModule)??[])[0]).toBe(PrivateIsolatedScopeModule);
    const securityRoutes=[PrivateIsolatedIssuerRoutes,PrivateIsolatedStepUpRoutes].flatMap(cls=>{
      expect(Reflect.getMetadata(GUARDS_METADATA,cls)).toEqual(expect.arrayContaining([JwtAuthGuard,AuthIntentGuard]));
      return Object.getOwnPropertyNames(cls.prototype).filter(key=>Reflect.hasMetadata(METHOD_METADATA,cls.prototype[key])).map(key=>
        RequestMethod[Reflect.getMetadata(METHOD_METADATA,cls.prototype[key])]+ ' /'+Reflect.getMetadata(PATH_METADATA,cls)+'/'+Reflect.getMetadata(PATH_METADATA,cls.prototype[key]));
    });
    const loginRoutes=Object.getOwnPropertyNames(PrivateCommerceLoginRoutes.prototype).filter(key=>Reflect.hasMetadata(METHOD_METADATA,PrivateCommerceLoginRoutes.prototype[key as keyof PrivateCommerceLoginRoutes])).map(key=>Reflect.getMetadata(PATH_METADATA,PrivateCommerceLoginRoutes.prototype[key as keyof PrivateCommerceLoginRoutes]));
    expect(loginRoutes.sort()).toEqual(['login','logout','refresh']);
    expect(securityRoutes.sort()).toEqual(['POST /admin/isolated-commerce/:id/issuer-admission','GET /admin/isolated-commerce/:id/provider-credential-approval','POST /admin/isolated-commerce/:id/provider-credential-approval',
      'GET /auth/security/mfa/challenges/:id/passkey-options','POST /auth/security/mfa/challenges/:id/verify'].sort());
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS,PrivateIsolatedScopeModule)??[]).toEqual([]);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS,PrivateIsolatedScopeModule)).toEqual(expect.arrayContaining([{provide:IndependentlyIssuedPilotScope,useClass:ExistingIndependentPrivatePilotScope}]));
    expect(requiresPrivateCommerceContext(true,'sit','exact-commerce-api-v1')).toBe(true);
    expect(requiresPrivateCommerceContext(false,'sit','exact-commerce-api-v1')).toBe(false);
    expect(requiresPrivateCommerceContext(true,'production','exact-commerce-api-v1')).toBe(false);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS,module)??[]).not.toContain(IndependentlyIssuedPilotScope);
    const controllers=Reflect.getMetadata(MODULE_METADATA.CONTROLLERS,module) as Array<Function>;
    const routes=controllers.flatMap(cls=>{
      expect(Reflect.getMetadata(GUARDS_METADATA,cls)).toEqual(expect.arrayContaining([JwtAuthGuard,AuthIntentGuard]));
      expect(Reflect.getMetadata(INTERCEPTORS_METADATA,cls)).toContain(AdaptiveAccessInterceptor);
      expect(Reflect.getMetadata(PRIVATE_ISOLATED_COMMERCE_ROUTE,cls)).toBe(true);
      return Object.getOwnPropertyNames(cls.prototype).filter(key=>Reflect.hasMetadata(METHOD_METADATA,cls.prototype[key])).map(key=>{
        const handler=cls.prototype[key],method=Reflect.getMetadata(METHOD_METADATA,handler),path=Reflect.getMetadata(PATH_METADATA,handler);
        return RequestMethod[method]+' /'+[Reflect.getMetadata(PATH_METADATA,cls),path].map(part=>String(part??'').replace(/^\/+|\/+$/g,'')).filter(Boolean).join('/');
      });
    });
    expect(routes.sort()).toEqual([
      'POST /custom-orders/price-preview','POST /custom-orders','POST /custom-orders/:id/extension-requests/:requestId/respond',
      'POST /payment/quote-isolated-unified','POST /payment/initialize-unified','POST /payment/verify',
      'POST /brands/:brandId/custom-orders/:id/accept','POST /brands/:brandId/custom-orders/:id/extension-requests',
      'POST /admin/isolated-commerce/:id/checkout-approval','POST /admin/dispute-queue/:id/claim',
      'GET /admin/custom-order-queue/orders/:id/test-fee-refund-permit','POST /admin/custom-order-queue/orders/:id/test-fee-refund-permit',
      'POST /admin/dispute-queue/:id/test-fee-refund-resolution',
    ].sort());
  });
  it('rejects direct service call and cannot synthesize issuer authority',async()=>{
    const scope={requireCurrentPilot:jest.fn()};
    await expect(requireDedicatedRoute(scope,'fixture','/payment/initialize-unified')).rejects.toThrow('Dedicated authenticated scoped route required');
    expect(scope.requireCurrentPilot).not.toHaveBeenCalled();
  });
});
