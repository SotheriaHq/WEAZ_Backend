import {
  BrandMemberRole,
  BrandMemberStatus,
  type Prisma,
} from '@prisma/client';
import {
  OWNER_STANDING_SELECT,
  ownerRestrictsDelegates,
} from './permissions/owner-standing';

export function isActiveOwnerMembership(member: { role: BrandMemberRole; status: BrandMemberStatus } | null | undefined): boolean {
  return member?.role === BrandMemberRole.OWNER && member.status === BrandMemberStatus.ACTIVE;
}

/**
 * Canonical ownership rule shared by domain checks and locked authorization.
 * A co-owner loses owner powers while the legal owner is suspended.
 */
export async function hasBrandOwnership(
  client: Pick<Prisma.TransactionClient, 'brandMember' | 'user'>,
  userId: string,
  brand: { id: string; ownerId: string },
): Promise<boolean> {
  if (brand.ownerId === userId) return true;
  const member = await client.brandMember.findUnique({
    where: { brandId_userId: { brandId: brand.id, userId } }, select: { role: true, status: true },
  });
  if (!isActiveOwnerMembership(member)) return false;
  const owner = await client.user.findUnique({
    where: { id: brand.ownerId },
    select: OWNER_STANDING_SELECT,
  });
  return !ownerRestrictsDelegates(owner);
}
