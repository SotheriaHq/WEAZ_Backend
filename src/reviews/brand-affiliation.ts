import { BrandMemberStatus, Prisma } from '@prisma/client';

import { PrismaService } from 'src/prisma/prisma.service';

export const REVIEW_BLOCKING_MEMBER_STATUSES: BrandMemberStatus[] = [
  BrandMemberStatus.ACTIVE,
  BrandMemberStatus.SUSPENDED,
];

type AffiliationClient = Pick<PrismaService, 'brandMember'> | Prisma.TransactionClient;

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
