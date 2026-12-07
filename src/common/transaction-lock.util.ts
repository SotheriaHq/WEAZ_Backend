import { Prisma } from '@prisma/client';

export const lockForTransaction = (
  tx: Prisma.TransactionClient,
  key: string,
) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
