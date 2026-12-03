import { Prisma, UserStatus } from '@prisma/client';
import { AUTO_LOCKOUT_REASON_MARKER } from '../../auth/helper/login-lockout.constants';
import {
  BRAND_PERMISSIONS,
  type BrandPermissionCode,
} from './brand-permissions';

/**
 * While the legal brand owner is not in good standing, everyone else on the
 * brand (co-owners included) keeps only order and message work, so customers
 * with open orders are still served while the rest of the brand is frozen.
 */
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

/**
 * True when the owner's state restricts delegates. An automatic login-lockout
 * suspension does not count: anyone who knows the owner's email could trigger
 * it, and it must not let a stranger freeze a brand's staff.
 */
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

/**
 * The same standing rule, read as commercial eligibility (OD-E1): Market
 * listings, purchases, custom-order intake and existing custom-order work keep
 * going through an automatic login lockout. An admin suspension or a
 * deactivation still stops them.
 */
export function ownerInGoodStanding(owner: OwnerStanding): boolean {
  return !ownerRestrictsDelegates(owner);
}

/**
 * SQL predicate for an owner row already in scope as `alias` (for example
 * `u` in `JOIN "User" u`). Text comparison, so it also works where the column
 * is read without the enum cast.
 */
export function ownerInGoodStandingSqlFor(alias: string): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) {
    throw new Error(`Invalid SQL alias: ${alias}`);
  }
  const ref = Prisma.raw(alias);
  return Prisma.sql`(${ref}.status = 'ACTIVE'
    OR (${ref}.status = 'SUSPENDED'
      AND ${ref}."adminSuspendedReason" LIKE ${`${AUTO_LOCKOUT_REASON_MARKER}%`}))`;
}

/** SQL counterpart of !ownerRestrictsDelegates for the owner at `ownerId`. */
export function ownerAllowsDelegatesSql(ownerId: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM "User" standing_owner
    WHERE standing_owner."_id" = ${ownerId}
      AND (standing_owner.status = 'ACTIVE'::"UserStatus"
        OR (standing_owner.status = 'SUSPENDED'::"UserStatus"
          AND standing_owner."adminSuspendedReason" LIKE ${`${AUTO_LOCKOUT_REASON_MARKER}%`})))`;
}

/**
 * Prisma counterpart of !ownerRestrictsDelegates, for filtering a brand's
 * `owner` relation. New purchases use the same standing rule as delegates: a
 * suspended or deactivated owner's brand takes no new orders, a login lockout
 * does not stop it.
 */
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
