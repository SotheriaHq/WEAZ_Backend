import type { PrismaService } from 'src/prisma/prisma.service';
import { withSecurityWrite } from '../access/transactional-enforcement';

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
