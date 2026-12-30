import { ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { getLiveSecurityContext } from './security-request-context';
import { lockSecurityAccount } from './lock-security-account';
import { scopedFactorAuthorityDigest } from './scoped-sit-pilot-factor-authority';
import { canUseScopedLease, type Lease } from './scoped-sit-pilot-operator-policy';
import { previewStandardDeliveryPilot } from 'src/payment/standard-delivery-pilot';

const denied = () => new ForbiddenException('Exact scoped operator action is unavailable');
const catalog = [{ id: 'ng-la', countryCode: 'NG', subdivisionCode: 'LA',
  countryLabels: ['Nigeria'], subdivisionLabels: ['Lagos'], timeZones: ['Africa/Lagos'] }];
const routeRoot = '/admin/finance/standard-delivery-pilot';

async function scopedAction(tx: Prisma.TransactionClient, kind: 'issue' | 'revoke') {
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.transaction !== tx || process.env.APP_ENV !== 'sit' ||
      process.env.SCOPED_SIT_PILOT_ISSUANCE_ENABLED !== 'true' ||
      process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED !== 'true') throw denied();
  const { operation } = ctx;
  const route = ('/' + operation.route).replace(/\/+/g,'/').replace(/\/$/,'');
  if (operation.method !== 'POST' || operation.policy.scope !== 'ADMIN' || operation.policy.sensitivity !== 'CRITICAL_CHANGE' ||
      route !== (kind === 'issue' ? routeRoot : routeRoot + '/:id/revoke') || operation.actor.role !== 'SuperAdmin') throw denied();
  const initial = await tx.scopedSitPilotOperatorLease.findUnique({ where: { operatorId: operation.actor.id } });
  if (!initial || initial.issuerId !== process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID) throw denied();
  for (const id of [initial.issuerId, initial.operatorId].sort()) await lockSecurityAccount(tx, id);
  await tx.$queryRaw`SELECT "id" FROM "ScopedSitPilotOperatorLease" WHERE "id" = ${initial.id}::uuid FOR UPDATE`;
  const lease = await tx.scopedSitPilotOperatorLease.findUnique({ where: { id: initial.id } });
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (!lease || lease.operatorId !== operation.actor.id || lease.issuerId !== initial.issuerId ||
      !lease.activatedAt || lease.operatorAuthVersion === null || lease.operatorSessionId !== operation.actor.sid || !lease.operatorFactorDigest || lease.revokedAt ||
      lease.expiresAt <= now || lease.destinationId !== 'ng-la') throw denied();
  const readAuthority = async (id: string) => {
    const account = await tx.user.findUnique({ where: { id }, select: { id: true, status: true, role: true, authVersion: true,
      mustResetPassword: true, isEmailVerified: true, scopedPilotOperatorLease: { select: { id: true } },
      securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, take: 11, select: { id: true, kind: true, verifiedAt: true } } } });
    if (!account) throw denied();
    return { id: account.id, status: account.status, role: account.role, authVersion: account.authVersion, mustResetPassword: account.mustResetPassword,
      mailboxVerified: account.isEmailVerified, enrolledFactor: Boolean(scopedFactorAuthorityDigest(account.securityFactors)), factorDigest: scopedFactorAuthorityDigest(account.securityFactors), scopedPrincipal: Boolean(account.scopedPilotOperatorLease) };
  };
  const operator = await readAuthority(lease.operatorId);
  const issuer = await readAuthority(lease.issuerId);
  if (operator.factorDigest !== lease.operatorFactorDigest || issuer.factorDigest !== lease.issuerFactorDigest) throw denied();
  const session = await tx.refreshToken.findFirst({ where: { id: operation.actor.sid, userId: operator.id,
    issuedAuthVersion: operator.authVersion, sessionVersion: 1, parentSessionId: null, riskState: 'NORMAL', expiresAt: { gt: now } }, select: { id: true } });
  const [proofId] = (operation.proof ?? '').split('.');
  if (!session || !proofId || !/^[0-9a-f-]{36}$/i.test(proofId) || operation.actor.authVersion !== operator.authVersion) throw denied();
  const challenge = await tx.securityStepUpChallenge.findFirst({ where: { id: proofId, userId: operator.id,
    sessionId: session.id, authVersion: operator.authVersion, operationDigest: operation.operationDigest, route: operation.route,
    method: operation.method, sensitivity: 'CRITICAL_CHANGE', usedByRequestId: operation.requestId, usedAt: { not: null },
    verifiedAt: { not: null }, expiresAt: { gt: now } }, select: { verifiedAt: true, usedAt: true, expiresAt: true } });
  if (!challenge?.verifiedAt || !challenge.usedAt || challenge.usedAt > now) throw denied();
  const scope = { shopperId: lease.shopperId, sellerId: lease.sellerId, variantId: lease.variantId,
    destinationId: lease.destinationId, merchantId: lease.merchantId } as const;
  const activeLease: Lease = { phase: 'active', id: lease.id, operatorId: operator.id, issuerId: issuer.id,
    operatorAuthVersion: lease.operatorAuthVersion, issuerAuthVersion: lease.issuerAuthVersion, scope,
    issuedAt: lease.issuedAt.getTime(), activatedAt: lease.activatedAt.getTime(), expiresAt: lease.expiresAt.getTime(),
    revokedAt: null, boundPermitId: lease.boundPermitId };
  const body = operation.body as Record<string, unknown> | null;
  const permitId = kind === 'revoke' ? operation.path.match(/\/standard-delivery-pilot\/([0-9a-f-]{36})\/revoke$/i)?.[1] : undefined;
  if (!body || body.approved !== true || typeof body.reason !== 'string' || body.reason.trim().length < 8 || body.reason.length > 300) throw denied();
  if (kind === 'issue' && (body.shopperId !== scope.shopperId || body.sellerId !== scope.sellerId ||
      body.variantId !== scope.variantId || body.destinationId !== scope.destinationId)) throw denied();
  const seller = await tx.brand.findUnique({ where: { id: scope.sellerId }, select: { ownerId: true } });
  if (!seller || seller.ownerId !== lease.sellerOwnerId) throw denied();
  if (!canUseScopedLease({ context: { environment: 'sit', merchantMode: 'test', now: now.getTime() }, lease: activeLease,
    operator, issuer, scope, sellerOwnerId: seller.ownerId, operation: kind, permitId,
    action: { sessionId: session.id, operationDigest: operation.operationDigest },
    proof: { actorId: operator.id, sessionId: session.id, authVersion: operator.authVersion, operationDigest: operation.operationDigest,
      verifiedAt: challenge.verifiedAt.getTime(), expiresAt: challenge.expiresAt.getTime(), challengeConsumedForThisRequest: true } })) throw denied();
  return { lease, scope, operator, now, reason: body.reason.trim(), permitId };
}

export async function issueScopedPilotPermit(tx: Prisma.TransactionClient) {
  const { lease, scope, operator, now, reason } = await scopedAction(tx, 'issue');
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(24870, 1)`;
  await tx.standardDeliveryPilotPermit.updateMany({ where: { revokedAt: null, expiresAt: { lte: now } }, data: { revokedAt: now } });
  if (await tx.standardDeliveryPilotPermit.findFirst({ where: { revokedAt: null }, select: { id: true } })) throw denied();
  const eligible = await previewStandardDeliveryPilot(tx, operator.id, scope);
  if (eligible.merchant !== scope.merchantId || eligible.sellerOwnerId !== lease.sellerOwnerId) throw denied();
  const permit = await tx.standardDeliveryPilotPermit.create({ data: { id: randomUUID(),
    shopperId: scope.shopperId, sellerId: scope.sellerId, sellerOwnerId: eligible.sellerOwnerId, variantId: scope.variantId,
    issuedById: operator.id, issuedByAuthVersion: operator.authVersion, merchant: scope.merchantId,
    destinationCatalog: catalog, issuedAt: now, expiresAt: lease.expiresAt } });
  const bound = await tx.scopedSitPilotOperatorLease.updateMany({ where: { id: lease.id, boundPermitId: null,
    revokedAt: null, expiresAt: { gt: now }, operatorAuthVersion: operator.authVersion }, data: { boundPermitId: permit.id } });
  if (bound.count !== 1) throw denied();
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: operator.id,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'StandardDeliveryPilotPermit', targetId: permit.id,
    newState: { leaseId: lease.id, shopperId: scope.shopperId, sellerId: scope.sellerId, variantId: scope.variantId,
      merchantId: scope.merchantId, expiresAt: permit.expiresAt.toISOString(), reason } } });
  return permit;
}

export async function revokeScopedPilotPermit(tx: Prisma.TransactionClient) {
  const { lease, scope, operator, now, permitId, reason } = await scopedAction(tx, 'revoke');
  if (!permitId) throw denied();
  const permit = await tx.standardDeliveryPilotPermit.findUnique({ where: { id: permitId } });
  if (!permit || permit.issuedById !== operator.id || permit.issuedByAuthVersion !== operator.authVersion ||
      permit.shopperId !== scope.shopperId || permit.sellerId !== scope.sellerId || permit.variantId !== scope.variantId ||
      permit.sellerOwnerId !== lease.sellerOwnerId || permit.merchant !== scope.merchantId) throw denied();
  if (permit.revokedAt) return { id: permit.id, revokedAt: permit.revokedAt };
  const changed = await tx.standardDeliveryPilotPermit.updateMany({ where: { id: permit.id, revokedAt: null }, data: { revokedAt: now } });
  if (changed.count !== 1) throw denied();
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: operator.id,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'StandardDeliveryPilotPermit', targetId: permit.id,
    newState: { leaseId: lease.id, revokedAt: now.toISOString(), reason } } });
  return { id: permit.id, revokedAt: now };
}
