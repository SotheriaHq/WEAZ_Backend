import { ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { getLiveSecurityContext } from './security-request-context';
import { lockSecurityAccount } from './lock-security-account';
import { readIndependentScopedIssuer } from './scoped-sit-pilot-issuer-authority';

const unavailable = () => new ForbiddenException('Scoped operator revocation is unavailable');

export async function revokeScopedPilotOperator(tx: Prisma.TransactionClient) {
  const { authority, now } = await readIndependentScopedIssuer(tx);
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.transaction !== tx || ('/' + ctx.operation.route).replace(/\/+/g,'/').replace(/\/$/,'') !== '/admin/users/scoped-sit-pilot-operator/:id/revoke') throw unavailable();
  const id = ctx.operation.path.match(/\/scoped-sit-pilot-operator\/([0-9a-f-]{36})\/revoke$/i)?.[1];
  const body = ctx.operation.body as { approved?: unknown; reason?: unknown } | null;
  if (!id || !body || Object.keys(body).length !== 2 || body.approved !== true ||
      typeof body.reason !== 'string' || body.reason.trim().length < 8 || body.reason.length > 300) throw unavailable();
  const initial = await tx.scopedSitPilotOperatorLease.findUnique({ where: { id } });
  if (!initial || initial.issuerId !== authority.id || initial.operatorId === authority.id) throw unavailable();
  await lockSecurityAccount(tx, initial.operatorId);
  await tx.$queryRaw`SELECT "id" FROM "ScopedSitPilotOperatorLease" WHERE "id" = ${id}::uuid FOR UPDATE`;
  const lease = await tx.scopedSitPilotOperatorLease.findUnique({ where: { id } });
  if (!lease || lease.issuerId !== authority.id || lease.operatorId !== initial.operatorId) throw unavailable();
  if (lease.revokedAt) return { leaseId: id, revokedAt: lease.revokedAt.toISOString(), alreadyRevoked: true };
  const revokedAt = new Date(now);
  const changed = await tx.scopedSitPilotOperatorLease.updateMany({ where: { id, revokedAt: null }, data: { revokedAt } });
  if (changed.count !== 1) throw unavailable();
  if (lease.boundPermitId) {
    const permit = await tx.standardDeliveryPilotPermit.findUnique({ where: { id: lease.boundPermitId } });
    if (!permit || permit.issuedById !== lease.operatorId || permit.variantId !== lease.variantId ||
        permit.shopperId !== lease.shopperId || permit.sellerId !== lease.sellerId || permit.merchant !== lease.merchantId) throw unavailable();
    await tx.standardDeliveryPilotPermit.updateMany({ where: { id: permit.id, revokedAt: null }, data: { revokedAt } });
  }
  await tx.user.update({ where: { id: lease.operatorId }, data: { authVersion: { increment: 1 } } });
  await tx.refreshToken.deleteMany({ where: { userId: lease.operatorId } });
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: authority.id,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'ScopedSitPilotOperatorLease', targetId: id,
    newState: { operatorId: lease.operatorId, boundPermitId: lease.boundPermitId, revokedAt: revokedAt.toISOString(),
      reason: body.reason.trim(), providerAction: 'NONE' } } });
  return { leaseId: id, revokedAt: revokedAt.toISOString(), alreadyRevoked: false };
}
