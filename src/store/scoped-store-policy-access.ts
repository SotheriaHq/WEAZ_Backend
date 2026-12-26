import { ForbiddenException } from '@nestjs/common';
import { Prisma, Role, UserType } from '@prisma/client';
import { lockCurrentSecurityActor, type SecurityActor } from 'src/auth/access/security-actor';
import { lockSecurityAccount } from 'src/auth/access/lock-security-account';
import { assertOperationBrand } from 'src/auth/access/operation-brand-binding';
import { assertBrandPermissionInTransaction } from 'src/brands/permissions/brand-permission-tx';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';

const denied = () => new ForbiddenException('Current verified store policy permission is required');

export async function assertScopedStorePolicyAccess(tx: Prisma.TransactionClient, actor: SecurityActor, brandId: string) {
  if (!actor?.id || actor.role !== Role.User || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(brandId)) throw denied();
  assertOperationBrand(brandId);
  const initial = await tx.brand.findUnique({ where: { id: brandId }, select: { ownerId: true } });
  if (!initial) throw denied();
  for (const id of [...new Set([actor.id, initial.ownerId])].sort()) await lockSecurityAccount(tx, id);
  await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${brandId}::uuid FOR SHARE`;
  const brand = await tx.brand.findUnique({ where: { id: brandId }, select: { id: true, ownerId: true, responseTimeSla: true } });
  if (!brand || brand.ownerId !== initial.ownerId) throw denied();
  const { session } = await lockCurrentSecurityActor(tx, actor);
  if (session.riskState !== 'NORMAL') throw denied();
  const [user, owner] = await Promise.all([
    tx.user.findUnique({ where: { id: actor.id }, select: { isEmailVerified: true, type: true } }),
    tx.user.findUnique({ where: { id: brand.ownerId }, select: { isEmailVerified: true } }),
  ]);
  if (!user?.isEmailVerified || !owner?.isEmailVerified ||
      (user.type !== UserType.BRAND && user.type !== UserType.REGULAR) ||
      (brand.ownerId === actor.id && user.type !== UserType.BRAND)) throw denied();
  await assertBrandPermissionInTransaction(tx, actor.id, brand.id, BRAND_PERMISSIONS.SETTINGS_UPDATE);
  return brand;
}
