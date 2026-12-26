import type { Prisma } from '@prisma/client';

export function emailAddressReservedByOther(email: string, userId: string, now: Date): Prisma.UserWhereInput {
  return {
    id: { not: userId },
    OR: [{ email }, { pendingEmail: email, pendingEmailExpiresAt: { gt: now } }],
  };
}

export function expiredEmailReservation(email: string, userId: string, now: Date): Prisma.UserWhereInput {
  return {
    id: { not: userId },
    pendingEmail: email,
    OR: [{ pendingEmailExpiresAt: { lte: now } }, { pendingEmailExpiresAt: null }],
  };
}
