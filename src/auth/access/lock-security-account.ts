import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

export async function lockSecurityAccount(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id" = ${userId}::uuid FOR UPDATE`;
}

/** Keep creation/reactivation of an ORDER dispute ordered with self-deletion.
 * Existing support rights are not conditional on the OTHER party still being
 * active. A shopper/delegate request begun before its OWN deletion must not
 * commit afterwards. Admin support remains governed by existing authorization.
 * Acquire sorted account locks before existing order/dispute locks. */
export async function lockOrderDisputeAccountParties(
  tx: Prisma.TransactionClient,
  orderId: string,
  actor?: { id: string; expectedBuyerId: string | null; expectedBrandId: string; expectedOwnerId: string },
  allowMissingOrder = false,
): Promise<string> {
  const select = { id: true, buyerId: true, brandId: true, brand: { select: { ownerId: true } } } as const;
  const before = await tx.order.findUnique({ where: { id: orderId }, select });
  if (!before) {
    // Legacy orphaned Admin records retain their existing support lifecycle.
    if (allowMissingOrder && !actor) return orderId;
    throw new NotFoundException('Order not found');
  }
  const accounts = [...new Set([before.buyerId, before.brand.ownerId, actor?.id].filter((id): id is string => !!id))].sort();
  for (const id of accounts) await lockSecurityAccount(tx, id);
  const current = await tx.order.findUnique({ where: { id: before.id }, select });
  if (!current || current.buyerId !== before.buyerId || current.brandId !== before.brandId ||
      current.brand.ownerId !== before.brand.ownerId) throw new ConflictException('Order context changed');
  if (actor) {
    if (current.buyerId !== actor.expectedBuyerId || current.brandId !== actor.expectedBrandId ||
        current.brand.ownerId !== actor.expectedOwnerId) throw new ConflictException('Order context changed');
    const user = await tx.user.findUnique({ where: { id: actor.id }, select: { status: true } });
    if (!user || user.status !== 'ACTIVE') throw new ForbiddenException('Sign-in is no longer valid');
  }
  // Self-deletion is a SERIALIZABLE critical transaction. A lock alone
  // can leave its earlier snapshot blind to a newly committed dispute.
  // Publish an MVCC row version while retaining every User value (including
  // authVersion and updatedAt). A stale deletion snapshot then conflicts on
  // its own account-row lock instead of anonymising over an unseen dispute.
  const parties = [...new Set([current.buyerId, current.brand.ownerId].filter((id): id is string => !!id))].sort();
  for (const id of parties) {
    const changed = await tx.$executeRaw`UPDATE "User" SET "authVersion"="authVersion" WHERE "_id"=${id}::uuid`;
    if (changed !== 1) throw new ConflictException('Order context changed');
  }
  return current.id;
}
