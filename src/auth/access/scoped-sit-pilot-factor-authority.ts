import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

type FactorIdentity = { id: string; kind: string; verifiedAt: Date | null };
export function scopedFactorAuthorityDigest(factors: readonly FactorIdentity[]): string | null {
  if (!factors.length || factors.length > 10 || new Set(factors.map(factor => factor.id)).size !== factors.length ||
      factors.some(factor => !factor.id || !factor.kind || !factor.verifiedAt || !Number.isFinite(factor.verifiedAt.getTime()))) return null;
  const canonical = factors.map(factor => [factor.id, factor.kind, factor.verifiedAt!.toISOString()])
    .sort((a,b) => a[0].localeCompare(b[0]));
  return createHash('sha256').update('aru:scoped-pilot:factor-authority:v1:').update(JSON.stringify(canonical)).digest('hex');
}
export async function readScopedFactorAuthorityDigest(tx: Prisma.TransactionClient, userId: string, now: Date) {
  const factors = await tx.securityFactor.findMany({ where: { userId, verifiedAt: { not: null }, revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, take: 11, select: { id: true, kind: true, verifiedAt: true } });
  return scopedFactorAuthorityDigest(factors);
}
