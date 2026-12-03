import { BrandMemberStatus, Prisma } from '@prisma/client';

import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Owner decision OD-FG-2 (3 December 2026): people who belong to a brand may
 * still buy from it, but may not review it. That covers the owner and every
 * member who is ACTIVE or SUSPENDED (suspended staff are still part of the
 * brand). An INVITED person has not joined yet and a REMOVED one has left, so
 * both may review like any other buyer.
 */
export const REVIEW_BLOCKING_MEMBER_STATUSES: BrandMemberStatus[] = [
  BrandMemberStatus.ACTIVE,
  BrandMemberStatus.SUSPENDED,
];

type AffiliationClient = Pick<PrismaService, 'brandMember'> | Prisma.TransactionClient;

/** The brands among `brandIds` that `userId` works for (owner excluded). */
export async function findStaffBrandIds(
  prisma: AffiliationClient,
  userId: string,
  brandIds: Array<string | null | undefined>,
): Promise<Set<string>> {
  const ids = [...new Set(brandIds.filter((id): id is string => Boolean(id)))];
  if (!userId || ids.length === 0) return new Set();
  const rows = await prisma.brandMember.findMany({
    where: {
      userId,
      brandId: { in: ids },
      status: { in: REVIEW_BLOCKING_MEMBER_STATUSES },
    },
    select: { brandId: true },
  });
  return new Set(rows.map((row) => row.brandId));
}
