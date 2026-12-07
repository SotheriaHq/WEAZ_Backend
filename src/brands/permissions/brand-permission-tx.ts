import { ForbiddenException } from '@nestjs/common';
import { BrandMemberRole, Prisma } from '@prisma/client';
import {
  BrandPermissionCode,
  KNOWN_BRAND_PERMISSION_CODES,
  ROLE_DEFAULT_PERMISSIONS,
} from './brand-permissions';
import {
  ownerAllowsDelegatesSql,
  SUSPENDED_OWNER_STAFF_PERMISSIONS,
} from './owner-standing';






export function brandPermissionPredicateSql(
  userId: string,
  permission: BrandPermissionCode,
  brandId: Prisma.Sql,
  ownerId: Prisma.Sql,
): Prisma.Sql {
  const roles = [
    ...new Set<BrandMemberRole>([
      BrandMemberRole.OWNER,
      ...Object.entries(ROLE_DEFAULT_PERMISSIONS)
        .filter(([, permissions]) =>
          permissions.some((code) => code === permission),
        )
        .map(([role]) => role as BrandMemberRole),
    ]),
  ];

  const ownerGate = SUSPENDED_OWNER_STAFF_PERMISSIONS.has(permission)
    ? Prisma.sql`TRUE`
    : ownerAllowsDelegatesSql(ownerId);
  return Prisma.sql`(${ownerId} = ${userId}::uuid OR (${ownerGate} AND EXISTS (
      SELECT 1 FROM "BrandMember" permission_member
      WHERE permission_member."brandId" = ${brandId} AND permission_member."userId" = ${userId}::uuid
        AND permission_member.status = 'ACTIVE'
        AND (permission_member.role IN (${Prisma.join(roles.map((role) => Prisma.sql`${role}::"BrandMemberRole"`))})
          OR EXISTS (SELECT 1 FROM "BrandPermissionGrant" permission_grant
            WHERE permission_grant."brandMemberId" = permission_member.id AND permission_grant."permissionCode" = ${permission}))
    )))`;
}






export async function lockBrandMemberForRevocation(
  tx: Prisma.TransactionClient,
  brandMemberId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "BrandMember" WHERE id = ${brandMemberId}::uuid FOR UPDATE`;
}



















export async function assertBrandPermissionInTransaction(
  tx: Prisma.TransactionClient,
  userId: string,
  brandId: string,
  permission: BrandPermissionCode,
): Promise<void> {
  if (!KNOWN_BRAND_PERMISSION_CODES.has(permission))
    throw new ForbiddenException('Unknown brand permission');
  await tx.$queryRaw`
    SELECT id FROM "BrandMember"
    WHERE "brandId" = ${brandId}::uuid AND "userId" = ${userId}::uuid
    FOR SHARE`;
  const predicate = brandPermissionPredicateSql(
    userId,
    permission,
    Prisma.sql`brand."_id"`,
    Prisma.sql`brand."ownerId"`,
  );
  const allowed = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT brand."_id" AS id FROM "Brand" brand
    WHERE brand."_id" = ${brandId}::uuid AND ${predicate}`);
  if (allowed.length !== 1)
    throw new ForbiddenException(
      'You do not have permission for this brand action',
    );
}
