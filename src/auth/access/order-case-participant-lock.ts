import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Prisma, Role, UserStatus } from '@prisma/client';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { lockSecurityAccount } from './lock-security-account';

type CaseTarget = 'ORDER' | 'CUSTOM_ORDER';
type PartyScope = { id: string; buyerId: string | null; brandId: string; brand: { ownerId: string } };

const target = (tx: Prisma.TransactionClient, kind: CaseTarget, id: string): Promise<PartyScope | null> => {
  const select = { id: true, buyerId: true, brandId: true, brand: { select: { ownerId: true } } } as const;
  return kind === 'ORDER'
    ? tx.order.findUnique({ where: { id }, select })
    : tx.customOrder.findUnique({ where: { id }, select });
};

/**
 * Serialize case admission with deletion's existing User FOR UPDATE lock.
 * Preserve the standard escrow order-row -> dispute-advisory order; participant
 * account locks are acquired in deterministic UUID order between them. Generic
 * custom support cases do not mutate the custom order or acquire its finance lock.
 * No new state is written here. Admin support can address retained historical
 * orders even after a participant has closed their account.
 */
export async function lockOrderCaseParticipants(
  tx: Prisma.TransactionClient,
  kind: CaseTarget,
  id: string,
  actorId: string,
  mode: 'participant' | 'admin',
  expectedAdminRole?: Role,
  expectedAuthVersion?: number,
): Promise<PartyScope | null> {
  if (kind === 'ORDER') {
    await tx.$queryRaw`SELECT "_id" FROM "Order" WHERE "_id" = ${id}::uuid FOR UPDATE`;
  }
  const initial = await target(tx, kind, id);
  const ids = [...new Set([initial?.buyerId, initial?.brand.ownerId, actorId]
    .filter((value): value is string => Boolean(value)).map(value => value.toLowerCase()))].sort();
  for (const userId of ids) await lockSecurityAccount(tx, userId);
  const current = initial ? await target(tx, kind, initial.id) : null;
  if (initial && (!current || current.buyerId !== initial.buyerId || current.brandId !== initial.brandId ||
      current.brand.ownerId !== initial.brand.ownerId)) {
    throw new ConflictException('Order parties changed; retry the case action');
  }
  const users = await tx.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, role: true, status: true, deactivatedReason: true, authVersion: true, mustResetPassword: true },
  });
  const actor = users.find(user => user.id === actorId.toLowerCase());
  if (!actor || actor.status !== UserStatus.ACTIVE ||
      (mode === 'admin' && ((actor.role !== Role.Admin && actor.role !== Role.SuperAdmin) ||
        actor.mustResetPassword || (expectedAdminRole !== undefined && actor.role !== expectedAdminRole) ||
        (expectedAuthVersion !== undefined && actor.authVersion !== expectedAuthVersion)))) {
    throw new ForbiddenException('Case action is no longer authorized');
  }
  if (mode === 'admin' && actor.role === Role.Admin) {
    const grants = await tx.adminPermissionGrant.findMany({
      where: { userId: actor.id, permissionCode: ADMIN_PERMISSIONS.DISPUTES_RESOLVE },
      select: { permissionCode: true },
    });
    if (!grants.some(grant => grant.permissionCode === ADMIN_PERMISSIONS.DISPUTES_RESOLVE)) {
      throw new ForbiddenException('Current administrator permissions are required');
    }
  }
  if (mode === 'participant' && current && users.some(user =>
    (user.id === current.buyerId || user.id === current.brand.ownerId) &&
    user.status === UserStatus.DEACTIVATED && user.deactivatedReason === 'USER_SELF_DELETE')) {
    throw new ConflictException('This order needs account support; contact ARU support');
  }
  return current;
}
