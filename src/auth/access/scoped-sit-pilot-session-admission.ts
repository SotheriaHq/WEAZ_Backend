import type { Prisma } from '@prisma/client';
import { scopedFactorAuthorityDigest } from './scoped-sit-pilot-factor-authority';
import { scopedPilotRouteAllowed } from './scoped-sit-pilot-route-policy';

type DB = Pick<Prisma.TransactionClient, 'scopedSitPilotOperatorLease' | 'user' | 'refreshToken'>;
type Admission = { scoped: true; allowed: boolean; expiresAt: Date };
const denied = (expiresAt: Date): Admission => ({ scoped: true, allowed: false, expiresAt });

export async function readScopedPilotSessionAdmission(db: DB, actorId: string, sessionId: string,
  currentAuthVersion: number, method: string, matchedServerRoute: string, now: Date): Promise<Admission | null> {
  const lease = await db.scopedSitPilotOperatorLease.findUnique({ where: { operatorId: actorId } });
  if (!lease) return null;
  const reject = () => denied(lease.expiresAt);
  if (process.env.APP_ENV !== 'sit' || process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED !== 'true' ||
      lease.issuerId !== process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID || lease.revokedAt ||
      lease.expiresAt <= now || lease.issuedAt > now || lease.operatorId !== actorId) return reject();
  const authority = async (id: string) => db.user.findUnique({ where: { id }, select: {
    role: true, status: true, authVersion: true, mustResetPassword: true, isEmailVerified: true,
    passwordCredentialStatus: true, scopedPilotOperatorLease: { select: { id: true } },
    securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, take: 11,
      select: { id: true, kind: true, verifiedAt: true } },
  } });
  const [operator, issuer, sessions] = await Promise.all([
    authority(actorId), authority(lease.issuerId),
    db.refreshToken.findMany({ where: { userId: actorId, sessionVersion: 1, issuedAuthVersion: currentAuthVersion,
      riskState: { not: 'REVOKED' }, expiresAt: { gt: now } }, take: 2,
      select: { id: true, parentSessionId: true, riskState: true } }),
  ]);
  if (!operator || !issuer || operator.role !== 'SuperAdmin' || operator.status !== 'ACTIVE' ||
      operator.authVersion !== currentAuthVersion || operator.mustResetPassword || operator.passwordCredentialStatus !== 'ENABLED' ||
      operator.scopedPilotOperatorLease?.id !== lease.id || issuer.role !== 'SuperAdmin' || issuer.status !== 'ACTIVE' ||
      issuer.authVersion !== lease.issuerAuthVersion || issuer.mustResetPassword || !issuer.isEmailVerified ||
      issuer.scopedPilotOperatorLease || scopedFactorAuthorityDigest(issuer.securityFactors) !== lease.issuerFactorDigest ||
      sessions.length !== 1 || sessions[0].id !== sessionId || sessions[0].parentSessionId || sessions[0].riskState !== 'NORMAL') return reject();
  const operatorFactorDigest = scopedFactorAuthorityDigest(operator.securityFactors);
  const phase = lease.activatedAt ? 'active' : 'pending';
  if (phase === 'active' && (lease.operatorSessionId !== sessionId || lease.operatorFactorDigest !== operatorFactorDigest ||
      lease.operatorAuthVersion !== currentAuthVersion)) return reject();
  const allowed = scopedPilotRouteAllowed({ phase, expiresAt: lease.expiresAt.getTime(), revokedAt: null,
    issuerCurrent: true, mustResetPassword: false, mailboxVerified: operator.isEmailVerified, enrolledFactor: Boolean(operatorFactorDigest),
    factorAuthorityCurrent: lease.operatorFactorDigest === operatorFactorDigest, operatorAuthVersion: lease.operatorAuthVersion,
    currentAuthVersion, operatorSessionId: lease.operatorSessionId, currentSessionId: sessionId },
    method, matchedServerRoute, now.getTime());
  return { scoped: true, allowed, expiresAt: lease.expiresAt };
}

export function scopedPilotSessionLifetime(lease: { expiresAt: Date; revokedAt: Date | null; activatedAt: Date | null;
  operatorSessionId: string | null }, purpose: 'mint' | 'refresh', existingSessionId: string | null,
  activeSessions: readonly string[], now: Date, normalTtlMs: number): number {
  if (process.env.APP_ENV !== 'sit' || process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED !== 'true' ||
      lease.revokedAt || !Number.isFinite(now.getTime()) || !Number.isFinite(lease.expiresAt.getTime()) || !Number.isFinite(normalTtlMs) || normalTtlMs <= 0 || lease.expiresAt <= now) return 0;
  if (purpose === 'mint' && (lease.activatedAt || existingSessionId || activeSessions.length)) return 0;
  if (purpose === 'refresh' && (!existingSessionId || activeSessions.length !== 1 || activeSessions[0] !== existingSessionId ||
      (lease.activatedAt && lease.operatorSessionId !== existingSessionId))) return 0;
  return Math.max(0, Math.min(normalTtlMs, lease.expiresAt.getTime() - now.getTime()));
}
