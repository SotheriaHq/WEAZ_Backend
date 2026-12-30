import { ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { getLiveSecurityContext } from './security-request-context';
import { lockSecurityAccount } from './lock-security-account';
import { readIndependentScopedIssuer } from './scoped-sit-pilot-issuer-authority';
import { canActivateScopedLease, type PendingLease } from './scoped-sit-pilot-operator-policy';
import { readScopedFactorAuthorityDigest } from './scoped-sit-pilot-factor-authority';
import { previewStandardDeliveryPilot } from 'src/payment/standard-delivery-pilot';

const denied = () => new ForbiddenException('Scoped operator activation is unavailable');
export async function activateScopedPilotOperator(tx: Prisma.TransactionClient) {
  const { authority, proof, now, factorDigest } = await readIndependentScopedIssuer(tx);
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.transaction !== tx || ('/' + ctx.operation.route).replace(/\/+/g,'/').replace(/\/$/,'') !== '/admin/users/scoped-sit-pilot-operator/:id/activate') throw denied();
  const id = ctx.operation.path.match(/\/scoped-sit-pilot-operator\/([0-9a-f-]{36})\/activate$/i)?.[1];
  const body = ctx.operation.body as { approved?: unknown; reason?: unknown } | null;
  if (!id || !body || Object.keys(body).length !== 2 || body.approved !== true ||
      typeof body.reason !== 'string' || body.reason.trim().length < 8 || body.reason.length > 300) throw denied();
  const initial = await tx.scopedSitPilotOperatorLease.findUnique({ where: { id } });
  if (!initial || initial.issuerId !== authority.id || initial.operatorId === authority.id) throw denied();
  await lockSecurityAccount(tx, initial.operatorId);
  await tx.$queryRaw`SELECT "id" FROM "ScopedSitPilotOperatorLease" WHERE "id" = ${id}::uuid FOR UPDATE`;
  const lease = await tx.scopedSitPilotOperatorLease.findUnique({ where: { id } });
  if (!lease || lease.issuerId !== authority.id || lease.operatorId !== initial.operatorId || lease.revokedAt ||
      lease.activatedAt || lease.operatorAuthVersion !== null || lease.issuerFactorDigest !== factorDigest || lease.boundPermitId || lease.destinationId !== 'ng-la') throw denied();
  const user = await tx.user.findUnique({ where: { id: lease.operatorId }, select: {
    id: true, role: true, status: true, authVersion: true, mustResetPassword: true, isEmailVerified: true,
    passwordCredentialStatus: true, password: true,
  } });
  if (!user || !user.password || user.passwordCredentialStatus !== 'ENABLED') throw denied();
  const operatorFactorDigest = await readScopedFactorAuthorityDigest(tx, user.id, new Date(now));
  const sessions = await tx.refreshToken.findMany({ where: { userId: user.id, sessionVersion: 1, issuedAuthVersion: user.authVersion,
    riskState: { not: 'REVOKED' }, expiresAt: { gt: new Date(now) } }, take: 2,
    select: { id: true, parentSessionId: true, strongAuthVersion: true, strongAuthenticatedAt: true, riskState: true } });
  if (!operatorFactorDigest || sessions.length !== 1 || sessions[0].parentSessionId || sessions[0].riskState !== 'NORMAL' ||
      sessions[0].strongAuthVersion !== user.authVersion || !sessions[0].strongAuthenticatedAt ||
      sessions[0].strongAuthenticatedAt.getTime() > now || now - sessions[0].strongAuthenticatedAt.getTime() >= 300_000) throw denied();
  const eligible = await previewStandardDeliveryPilot(tx, authority.id, { shopperId: lease.shopperId, sellerId: lease.sellerId,
    variantId: lease.variantId, destinationId: lease.destinationId });
  if (eligible.anotherPilotActive || eligible.activePermit || eligible.sellerOwnerId !== lease.sellerOwnerId) throw denied();
  const scope = { shopperId: lease.shopperId, sellerId: lease.sellerId, variantId: lease.variantId,
    destinationId: lease.destinationId, merchantId: lease.merchantId } as const;
  const pending: PendingLease = { id, phase: 'pending', operatorId: lease.operatorId, issuerId: lease.issuerId,
    operatorAuthVersion: null, activatedAt: null, issuerAuthVersion: lease.issuerAuthVersion,
    issuedAt: lease.issuedAt.getTime(), expiresAt: lease.expiresAt.getTime(), revokedAt: null, scope, boundPermitId: null };
  if (!canActivateScopedLease({ context: { environment: 'sit', merchantMode: 'test', now }, pending,
    operator: { id: user.id, role: user.role, status: user.status, authVersion: user.authVersion,
      mustResetPassword: user.mustResetPassword, mailboxVerified: user.isEmailVerified, enrolledFactor: true, scopedPrincipal: true },
    issuer: authority, scope: { ...scope, merchantId: eligible.merchant }, sellerOwnerId: eligible.sellerOwnerId,
    action: { sessionId: ctx.operation.actor.sid, operationDigest: ctx.operation.operationDigest }, proof })) throw denied();
  const activatedAt = new Date(now);
  const changed = await tx.scopedSitPilotOperatorLease.updateMany({ where: { id, activatedAt: null,
    operatorAuthVersion: null, revokedAt: null, expiresAt: { gt: activatedAt } },
    data: { activatedAt, operatorAuthVersion: user.authVersion, operatorFactorDigest, operatorSessionId: sessions[0].id } });
  if (changed.count !== 1) throw denied();
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: authority.id,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'ScopedSitPilotOperatorLease', targetId: id,
    newState: { operatorId: user.id, phase: 'ACTIVE', activatedAt: activatedAt.toISOString(),
      operatorAuthVersion: user.authVersion, reason: body.reason.trim() } } });
  return { leaseId: id, activatedAt: activatedAt.toISOString(), expiresAt: lease.expiresAt.toISOString() };
}
