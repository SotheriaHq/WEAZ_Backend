import { ForbiddenException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { getLiveSecurityContext } from './security-request-context';
import { lockCurrentSecurityActor } from './security-actor';
import { requiresStrictScopedPilotIssuerMfa } from './mfa-environment-policy';
import type { Authority, ExactProof } from './scoped-sit-pilot-operator-policy';

const unavailable = () => new ForbiddenException('Independent scoped operator issuance is unavailable');

export async function readIndependentScopedIssuer(tx: Prisma.TransactionClient): Promise<{
  authority: Authority; proof: ExactProof; now: number;
}> {
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.transaction !== tx || process.env.APP_ENV !== 'sit' ||
      process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED !== 'true') throw unavailable();
  const { operation } = ctx;
  if (!requiresStrictScopedPilotIssuerMfa(operation.method, operation.route) ||
      operation.policy.scope !== 'ADMIN' || operation.policy.sensitivity !== 'CRITICAL_CHANGE' ||
      !operation.requiredRoles?.includes('SuperAdmin') ||
      operation.actor.id !== process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID) throw unavailable();
  const { user, session } = await lockCurrentSecurityActor(tx, operation.actor);
  const account = await tx.user.findUnique({ where: { id: user.id },
    select: { isEmailVerified: true, scopedPilotOperatorLease: { select: { id: true } } } });
  if (!account?.isEmailVerified || account.scopedPilotOperatorLease || user.role !== 'SuperAdmin' ||
      user.mustResetPassword || session.riskState !== 'NORMAL' || session.parentSessionId) throw unavailable();
  const factor = await tx.securityFactor.findFirst({ where: { userId: user.id, verifiedAt: { not: null },
    revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, select: { id: true } });
  if (!factor) throw unavailable();
  const [id] = (operation.proof ?? '').split('.');
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw unavailable();
  const challenge = await tx.securityStepUpChallenge.findFirst({ where: {
    id, userId: user.id, sessionId: operation.actor.sid, authVersion: user.authVersion,
    operationDigest: operation.operationDigest, method: operation.method, route: operation.route,
    sensitivity: 'CRITICAL_CHANGE', usedByRequestId: operation.requestId, usedAt: { not: null },
    verifiedAt: { not: null },
  }, select: { verifiedAt: true, usedAt: true, expiresAt: true } });
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (!challenge?.verifiedAt || !challenge.usedAt || challenge.expiresAt <= now ||
      challenge.verifiedAt > now || challenge.usedAt > now ||
      now.getTime() - challenge.verifiedAt.getTime() >= 300_000) throw unavailable();
  return { authority: { id: user.id, authVersion: user.authVersion, role: user.role, status: user.status,
    mustResetPassword: user.mustResetPassword, mailboxVerified: true, enrolledFactor: true, scopedPrincipal: false },
    proof: { actorId: user.id, sessionId: operation.actor.sid, authVersion: user.authVersion,
      operationDigest: operation.operationDigest, verifiedAt: challenge.verifiedAt.getTime(),
      expiresAt: challenge.expiresAt.getTime(), challengeConsumedForThisRequest: true }, now: now.getTime() };
}
