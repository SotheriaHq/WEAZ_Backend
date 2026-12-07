import { Prisma, UserStatus } from '@prisma/client';
import { AUTO_LOCKOUT_REASON_MARKER } from '../../auth/helper/login-lockout.constants';
import {
  BRAND_PERMISSIONS,
  type BrandPermissionCode,
} from './brand-permissions';

export const SUSPENDED_OWNER_STAFF_PERMISSIONS: ReadonlySet<BrandPermissionCode> =
  new Set<BrandPermissionCode>([
    BRAND_PERMISSIONS.ORDERS_READ,
    BRAND_PERMISSIONS.ORDERS_UPDATE,
    BRAND_PERMISSIONS.MESSAGES_READ,
    BRAND_PERMISSIONS.MESSAGES_REPLY,
  ]);

export const OWNER_STANDING_SELECT = {
  status: true,
  adminSuspendedReason: true,
} as const;

export type OwnerStanding =
  | { status: UserStatus | string; adminSuspendedReason: string | null }
  | null
  | undefined;

export function ownerRestrictsDelegates(owner: OwnerStanding): boolean {
  if (!owner) return true;
  if (owner.status === UserStatus.ACTIVE) return false;
  const loginLockout =
    owner.status === UserStatus.SUSPENDED &&
    String(owner.adminSuspendedReason ?? '').startsWith(
      AUTO_LOCKOUT_REASON_MARKER,
    );
  return !loginLockout;
}

export function delegatePermissionsUnderOwner<T extends string>(
  permissions: T[],
  owner: OwnerStanding,
): T[] {
  if (!ownerRestrictsDelegates(owner)) return permissions;
  return permissions.filter((permission) =>
    SUSPENDED_OWNER_STAFF_PERMISSIONS.has(permission as BrandPermissionCode),
  );
}

export function ownerInGoodStanding(owner: OwnerStanding): boolean {
  return !ownerRestrictsDelegates(owner);
}

export function ownerInGoodStandingSqlFor(alias: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) {
    throw new Error(`Invalid SQL alias: ${alias}`);
  }
  const ref = Prisma.raw(alias);
  return Prisma.sql`(${ref}.status = 'ACTIVE'
    OR (${ref}.status = 'SUSPENDED'
      AND ${ref}."adminSuspendedReason" LIKE ${`${AUTO_LOCKOUT_REASON_MARKER}%`}))`;
}

export function ownerAllowsDelegatesSql(ownerId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM "User" standing_owner
    WHERE standing_owner."_id" = ${ownerId}
      AND (standing_owner.status = 'ACTIVE'::"UserStatus"
        OR (standing_owner.status = 'SUSPENDED'::"UserStatus"
          AND standing_owner."adminSuspendedReason" LIKE ${`${AUTO_LOCKOUT_REASON_MARKER}%`})))`;
}

export function ownerInGoodStandingWhere(): Prisma.UserWhereInput {
  return {
    OR: [
      { status: UserStatus.ACTIVE },
      {
        status: UserStatus.SUSPENDED,
        adminSuspendedReason: { startsWith: AUTO_LOCKOUT_REASON_MARKER },
      },
    ],
  };
}
