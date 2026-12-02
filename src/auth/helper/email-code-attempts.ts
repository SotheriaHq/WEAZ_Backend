import type { PrismaService } from 'src/prisma/prisma.service';
import { withSecurityWrite } from '../access/transactional-enforcement';

/**
 * Attempt accounting for emailed one-time codes (`EmailLoginCode`).
 *
 * The budget is spent BEFORE the comparison, in one conditional statement.
 * Reading `attempts`, comparing (an Argon2 verify, tens of milliseconds) and
 * then incrementing let every request that arrived inside that window pass the
 * check, so concurrent guesses could exceed the budget. Here the database row
 * decides: a request that cannot claim an attempt is never compared.
 */
export async function reserveEmailCodeAttempt(
  prisma: PrismaService,
  codeId: string,
  maxAttempts: number,
  now: Date = new Date(),
): Promise<boolean> {
  const reserved = await withSecurityWrite(prisma, async (tx) =>
    tx.emailLoginCode.updateMany({
      where: {
        id: codeId,
        usedAt: null,
        expiresAt: { gt: now },
        attempts: { lt: maxAttempts },
      },
      data: { attempts: { increment: 1 } },
    }),
  );
  return reserved.count === 1;
}

/**
 * Burns a code whose budget is spent, so it stops being the "live" code and
 * a fresh request is required. Returns true when this call burnt it.
 */
export async function burnSpentEmailCode(
  prisma: PrismaService,
  codeId: string,
  maxAttempts: number,
  now: Date = new Date(),
): Promise<boolean> {
  const burnt = await withSecurityWrite(prisma, async (tx) =>
    tx.emailLoginCode.updateMany({
      where: { id: codeId, usedAt: null, attempts: { gte: maxAttempts } },
      data: { usedAt: now },
    }),
  );
  return burnt.count === 1;
}
