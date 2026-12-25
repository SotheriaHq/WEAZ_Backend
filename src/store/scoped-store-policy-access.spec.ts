import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Role, UserType } from '@prisma/client';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { EmailVerifiedGuard } from 'src/auth/guard/email-verified.guard';
import { assertScopedStorePolicyAccess } from './scoped-store-policy-access';
import { StoreController } from './store.controller';
import { StoreService } from './store.service';

const brandId = '00000000-0000-4000-8000-000000000001';
const actorId = '00000000-0000-4000-8000-000000000002';
const ownerId = '00000000-0000-4000-8000-000000000003';
const actor = { id: actorId, sid: '00000000-0000-4000-8000-000000000004', authVersion: 2, role: Role.User };

const fixture = () => {
  const brand = { id: brandId, ownerId, responseTimeSla: '24h' };
  const user = { id: actorId, role: Role.User, status: 'ACTIVE', type: UserType.REGULAR as UserType, isEmailVerified: true,
    authVersion: actor.authVersion, mustResetPassword: false, email: 'manager@example.invalid' };
  const owner = { ...user, id: ownerId, type: UserType.BRAND };
  const permit = jest.fn().mockReturnValue(true);
  const policy = { brandId, shippingMethods: ['standard'], shippingRegions: ['Nigeria'], returnsAccepted: false };
  const tx = {
    $queryRaw: jest.fn(async (query: any) => Array.isArray(query) ? [] : permit() ? [{ id: brandId }] : []),
    brand: { findUnique: jest.fn().mockImplementation(async ({ where }) => where.id === brandId ? brand : null) },
    user: { findUnique: jest.fn().mockImplementation(async ({ where }) => where.id === actorId ? user : where.id === ownerId ? owner : null) },
    refreshToken: { findFirst: jest.fn().mockResolvedValue({ id: actor.sid, parentSessionId: null, riskState: 'NORMAL' }) },
    storePolicy: { upsert: jest.fn().mockResolvedValue(policy), findUnique: jest.fn().mockResolvedValue(policy) },
    $transaction: jest.fn(),
  };
  tx.$transaction.mockImplementation(async work => work(tx));
  return { tx, user, owner, brand, permit, policy };
};

describe('explicit brand-scoped delegated policy access', () => {
  it('requires a current verified actor and exact transaction permission for the requested brand', async () => {
    const { tx } = fixture();
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).resolves.toMatchObject({ id: brandId, ownerId });
    const predicate = tx.$queryRaw.mock.calls.map(([query]) => query).find(query => !Array.isArray(query));
    expect(predicate.values).toEqual(expect.arrayContaining([brandId, actorId, 'settings.update']));
  });

  it('blocks wrong brand, missing permission, unverified owner or actor, stale session and platform administrator', async () => {
    const { tx, user, owner, permit } = fixture();
    await expect(assertScopedStorePolicyAccess(tx as any, actor, '00000000-0000-4000-8000-000000000009')).rejects.toBeInstanceOf(ForbiddenException);
    permit.mockReturnValue(false);
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).rejects.toBeInstanceOf(ForbiddenException);
    permit.mockReturnValue(true);
    user.isEmailVerified = false;
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).rejects.toBeInstanceOf(ForbiddenException);
    user.isEmailVerified = true; owner.isEmailVerified = false;
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).rejects.toBeInstanceOf(ForbiddenException);
    owner.isEmailVerified = true;
    await expect(assertScopedStorePolicyAccess(tx as any, { ...actor, authVersion: 3 }, brandId)).rejects.toThrow('Session is no longer valid');
    await expect(assertScopedStorePolicyAccess(tx as any, { ...actor, role: Role.Admin }, brandId)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps explicit legal owner access on the same exact scoped permission check', async () => {
    const { tx, user, brand } = fixture();
    brand.ownerId = actorId;
    user.type = UserType.BRAND;
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).resolves.toMatchObject({ id: brandId, ownerId: actorId });
    user.type = UserType.REGULAR;
    await expect(assertScopedStorePolicyAccess(tx as any, actor, brandId)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rechecks membership permission at the policy write boundary; a concurrent revocation does not write', async () => {
    const { tx, permit } = fixture();
    const service = new StoreService(tx as any, {} as any, {} as any, {} as any);
    permit.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(service.updateScopedStorePolicies(actor, brandId, { returnsAccepted: false })).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.storePolicy.upsert).not.toHaveBeenCalled();
    await expect(service.updateScopedStorePolicies(actor, brandId, { sizeChart: { url: 'data:image/png;base64,AAAA' } } as any)).rejects.toThrow('Size chart media');
    expect(tx.storePolicy.upsert).not.toHaveBeenCalled();
  });

  it('reads and writes only the explicitly authorized brand, leaving the actor role unchanged', async () => {
    const { tx, user } = fixture();
    const service = new StoreService(tx as any, {} as any, {} as any, {} as any);
    await expect(service.getScopedStorePolicies(actor, brandId)).resolves.toMatchObject({ brandId });
    await expect(service.updateScopedStorePolicies(actor, brandId, { returnsAccepted: false })).resolves.toMatchObject({ brandId });
    expect(tx.storePolicy.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { brandId }, update: { returnsAccepted: false } }));
    expect(tx.storePolicy.findUnique.mock.calls.every(([arg]) => arg.where.brandId === brandId)).toBe(true);
    expect(user.role).toBe(Role.User);
  });

  it('binds controller to explicit brand and authenticated actor; does not remove existing owner guards', async () => {
    const service = { getScopedStorePolicies: jest.fn().mockResolvedValue({ brandId }), updateScopedStorePolicies: jest.fn().mockResolvedValue({ brandId }) };
    const controller = new StoreController(service as any, {} as any);
    const req = { user: actor } as any;
    await expect(controller.getScopedStorePolicies(brandId, req)).resolves.toEqual({ brandId });
    await controller.updateScopedStorePolicies(brandId, { returnsAccepted: false }, req);
    expect(service.getScopedStorePolicies).toHaveBeenCalledWith(actor, brandId);
    expect(service.updateScopedStorePolicies).toHaveBeenCalledWith(actor, brandId, { returnsAccepted: false });
    for (const name of ['getScopedStorePolicies','updateScopedStorePolicies','getScopedStandardDeliverySettings','updateScopedStandardDeliverySettings','getScopedCustomOrderLeadTimeImpact'] as const) {
      const handler = StoreController.prototype[name];
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toContain('store/brands/:brandId/policies');
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual(expect.arrayContaining([JwtAuthGuard, EmailVerifiedGuard]));
    }
    expect(Reflect.getMetadata(GUARDS_METADATA, StoreController.prototype.updateStorePolicies)).toHaveLength(3);
    expect(Reflect.getMetadata(GUARDS_METADATA, StoreController.prototype.openStore)).toHaveLength(3);
  });
});
