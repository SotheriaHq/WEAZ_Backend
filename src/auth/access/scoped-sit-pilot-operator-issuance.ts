import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, PasswordCredentialStatus, Prisma, Role, UserStatus, UserType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { isEmail } from 'class-validator';
import { previewStandardDeliveryPilot } from 'src/payment/standard-delivery-pilot';
import { getLiveSecurityContext } from './security-request-context';
import { readIndependentScopedIssuer } from './scoped-sit-pilot-issuer-authority';
import { canIssueScopedLease } from './scoped-sit-pilot-operator-policy';

type Issuance = { email: string; firstName: string; lastName: string; shopperId: string;
  sellerId: string; variantId: string; destinationId: 'ng-la'; expiresAt: string; approved: true; reason: string };
const unavailable = () => new ForbiddenException('Independent scoped operator issuance is unavailable');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keys = ['email', 'firstName', 'lastName', 'shopperId', 'sellerId', 'variantId', 'destinationId', 'expiresAt', 'approved', 'reason'];

function parseIssuance(value: unknown): Issuance {
  const v = value as Partial<Issuance> | null;
  if (!v || typeof v !== 'object' || Object.keys(v).length !== keys.length ||
      !keys.every(k => Object.prototype.hasOwnProperty.call(v, k)) ||
      typeof v.email !== 'string' || v.email !== v.email.trim().toLowerCase() || !isEmail(v.email) ||
      v.email.length > 254 || typeof v.firstName !== 'string' || !v.firstName.trim() || v.firstName.length > 80 ||
      typeof v.lastName !== 'string' || !v.lastName.trim() || v.lastName.length > 80 ||
      typeof v.shopperId !== 'string' || !uuid.test(v.shopperId) || typeof v.sellerId !== 'string' || !uuid.test(v.sellerId) ||
      typeof v.variantId !== 'string' || !uuid.test(v.variantId) || v.destinationId !== 'ng-la' ||
      typeof v.expiresAt !== 'string' || !Number.isFinite(Date.parse(v.expiresAt)) ||
      new Date(v.expiresAt).toISOString() !== v.expiresAt || v.approved !== true ||
      typeof v.reason !== 'string' || v.reason.trim().length < 8 || v.reason.length > 300) throw new BadRequestException('Review the exact scoped operator issuance terms');
  return v as Issuance;
}

export async function reserveScopedPilotOperator(tx: Prisma.TransactionClient) {
  const { authority, proof, now, factorDigest } = await readIndependentScopedIssuer(tx);
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.transaction !== tx || ('/' + ctx.operation.route).replace(/\/+/g, '/').replace(/\/$/, '') !== '/admin/users/scoped-sit-pilot-operator') throw unavailable();
  const dto = parseIssuance(ctx.operation.body);
  const expiresAt = new Date(dto.expiresAt);
  const eligible = await previewStandardDeliveryPilot(tx, authority.id, dto);
  if (eligible.anotherPilotActive || eligible.activePermit) throw unavailable();
  const existing = await tx.user.findFirst({ where: { OR: [
    { email: { equals: dto.email, mode: 'insensitive' } }, { pendingEmail: { equals: dto.email, mode: 'insensitive' } },
  ] }, select: { id: true } });
  const pendingEmail = await tx.adminEmailChangeRequest.findFirst({ where: {
    newEmail: { equals: dto.email, mode: 'insensitive' }, status: { in: ['PENDING_VERIFICATION', 'PENDING_APPROVAL'] },
  }, select: { id: true } });
  const operatorId = randomUUID();
  const leaseId = randomUUID();
  const scope = { shopperId: dto.shopperId, sellerId: dto.sellerId, variantId: dto.variantId,
    destinationId: dto.destinationId, merchantId: eligible.merchant } as const;
  if (!canIssueScopedLease({ context: { environment: 'sit', merchantMode: 'test', now }, issuer: authority,
    subjectId: operatorId, scope, sellerOwnerId: eligible.sellerOwnerId, expiresAt: expiresAt.getTime(),
    newSubjectReservedAndEmailAvailable: !existing && !pendingEmail,
    action: { sessionId: ctx.operation.actor.sid, operationDigest: ctx.operation.operationDigest }, proof })) throw unavailable();
  await tx.user.create({ data: {
    id: operatorId, username: 'scoped-pilot-' + randomUUID().replaceAll('-', '').slice(0, 20), email: dto.email, role: Role.SuperAdmin,
    type: UserType.REGULAR, status: UserStatus.ACTIVE, isEmailVerified: false, mustResetPassword: true,
    passwordCredentialStatus: PasswordCredentialStatus.NOT_SET, password: null,
    userProfile: { create: { firstName: dto.firstName.trim(), lastName: dto.lastName.trim() } },
  } });
  await tx.scopedSitPilotOperatorLease.create({ data: { id: leaseId, operatorId, issuerId: authority.id,
    ...scope, sellerOwnerId: eligible.sellerOwnerId, issuerAuthVersion: authority.authVersion, issuerFactorDigest: factorDigest,
    issuedAt: new Date(now), expiresAt } });
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: authority.id,
    action: AdminAuditAction.ADMIN_USER_CREATE, targetType: 'ScopedSitPilotOperatorLease', targetId: leaseId,
    newState: { operatorId, email: dto.email, scope: scope as Prisma.InputJsonObject, expiresAt: dto.expiresAt,
      reason: dto.reason.trim(), phase: 'PENDING', credentialDelivery: 'OWNER_INITIATED_ADMIN_PASSWORD_RESET' } } });
  return { leaseId, expiresAt: dto.expiresAt, state: 'PENDING' as const,
    nextAction: 'Owner must use the normal admin password reset to their own mailbox. Account remains quarantined.' };
}
