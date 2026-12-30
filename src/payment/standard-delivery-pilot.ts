import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Prisma, UserType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { scopedFactorAuthorityDigest } from 'src/auth/access/scoped-sit-pilot-factor-authority';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { requiresStrictStandardDeliveryPilotMfa } from 'src/auth/access/mfa-environment-policy';

type DB = Pick<Prisma.TransactionClient, 'standardDeliveryPilotPermit' | 'user'>;
type Tx = Prisma.TransactionClient;
const TTL = 2 * 60 * 60 * 1000;
const unavailable = () => new ForbiddenException('Exact standard delivery test pilot is unavailable');
const rejected = () => new ConflictException('The exact test pilot scope changed or is no longer eligible');
const canonicalDestination = [{ id: 'ng-la', countryCode: 'NG', subdivisionCode: 'LA',
  countryLabels: ['Nigeria'], subdivisionLabels: ['Lagos'], timeZones: ['Africa/Lagos'] }] as const;
export type PilotScope = {
  shopperId: string; sellerId: string; variantId: string; destinationId: 'ng-la';
};
export type PilotIssue = PilotScope & { approved: true; reason: string };

function activeMerchant(): string | null {
  if (process.env.APP_ENV?.trim().toLowerCase() !== 'sit' ||
      process.env.PAYSTACK_DEPLOYMENT?.trim().toLowerCase() !== 'sit') return null;
  try {
    const merchant = paystackMerchant();
    return merchant === process.env.PAYSTACK_CUSTOMER_FEE_MERCHANT_ID && process.env.PAYSTACK_CUSTOMER_FEE_POLICY === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ? merchant : null;
  } catch { return null; }
}

export async function standardDeliveryPilotCapability(db: DB) {
  const merchant = activeMerchant();
  const standardDeliveryPilotAvailable = Boolean(merchant &&
    String(process.env.PAYSTACK_SANDBOX_ACTOR_IDS ?? '').split(',').some(id =>
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id.trim())));
  const pilot = standardDeliveryPilotAvailable && merchant ? await db.standardDeliveryPilotPermit.findFirst({
    where: { merchant, revokedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true, expiresAt: true, reference: true },
  }) : null;
  return { standardDeliveryPilotAvailable, activePermit: pilot };
}

async function issuerCurrent(db: DB, permit: { issuedById: string; issuedByAuthVersion: number }) {
  const issuer = await db.user.findUnique({ where: { id: permit.issuedById },
    select: { status: true, role: true, authVersion: true, mustResetPassword: true } });
  return issuer?.status === 'ACTIVE' && issuer.role === 'SuperAdmin' &&
    issuer.authVersion === permit.issuedByAuthVersion && !issuer.mustResetPassword;
}

async function currentPermitIssuer(db: DB, permit: { id: string; issuedById: string; issuedByAuthVersion: number;
  shopperId: string; sellerId: string; sellerOwnerId: string; variantId: string; merchant: string; expiresAt: Date }, now: Date) {
  if (!(await issuerCurrent(db, permit))) return false;
  const actor = await db.user.findUnique({ where: { id: permit.issuedById }, select: {
    isEmailVerified: true, securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, take: 11, select: { id: true, kind: true, verifiedAt: true } },
    scopedPilotOperatorLease: { select: { id: true, issuerId: true, issuerAuthVersion: true, issuerFactorDigest: true, operatorAuthVersion: true, operatorFactorDigest: true, operatorSessionId: true,
      activatedAt: true, revokedAt: true, expiresAt: true, boundPermitId: true, shopperId: true, sellerId: true,
      sellerOwnerId: true, variantId: true, merchantId: true } },
  } });
  if (!actor) return false;
  const lease = actor.scopedPilotOperatorLease;
  if (!lease) return true;
  if (process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED !== 'true' || process.env.APP_ENV !== 'sit' ||
      !actor.isEmailVerified || !lease.operatorFactorDigest || scopedFactorAuthorityDigest(actor.securityFactors) !== lease.operatorFactorDigest ||
      !lease.operatorSessionId || !lease.activatedAt || lease.revokedAt ||
      lease.expiresAt <= now || permit.expiresAt > lease.expiresAt || lease.boundPermitId !== permit.id ||
      lease.operatorAuthVersion !== permit.issuedByAuthVersion || lease.shopperId !== permit.shopperId ||
      lease.sellerId !== permit.sellerId || lease.sellerOwnerId !== permit.sellerOwnerId || lease.variantId !== permit.variantId ||
      lease.merchantId !== permit.merchant || lease.issuerId !== process.env.SCOPED_SIT_PILOT_INDEPENDENT_ISSUER_ID) return false;
  const targetSession = await db.user.findUnique({ where: { id: permit.issuedById }, select: {
    refreshTokens: { where: { id: lease.operatorSessionId, issuedAuthVersion: permit.issuedByAuthVersion,
      sessionVersion: 1, parentSessionId: null, riskState: 'NORMAL', expiresAt: { gt: now } }, select: { id: true } } } });
  if (targetSession?.refreshTokens.length !== 1) return false;
  const independent = await db.user.findUnique({ where: { id: lease.issuerId }, select: { id: true, role: true, status: true,
    authVersion: true, mustResetPassword: true, isEmailVerified: true, scopedPilotOperatorLease: { select: { id: true } },
    securityFactors: { where: { verifiedAt: { not: null }, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      take: 11, select: { id: true, kind: true, verifiedAt: true } } } });
  return Boolean(independent && independent.role === 'SuperAdmin' && independent.status === 'ACTIVE' &&
    independent.authVersion === lease.issuerAuthVersion && !independent.mustResetPassword && independent.isEmailVerified &&
    !independent.scopedPilotOperatorLease && scopedFactorAuthorityDigest(independent.securityFactors) === lease.issuerFactorDigest);
}

export async function readShopperPilot(db: DB, shopperId: string, now = new Date()) {
  const merchant = activeMerchant();
  if (!merchant || !sandboxActorAllowed(shopperId) || !db.standardDeliveryPilotPermit?.findFirst) return null;
  const pilot = await db.standardDeliveryPilotPermit.findFirst({ where: { shopperId, merchant, revokedAt: null, expiresAt: { gt: now } } });
  return pilot && await currentPermitIssuer(db, pilot, now) ? pilot : null;
}

export async function readSellerPilot(db: DB, sellerId: string, ownerId: string, now = new Date()) {
  const merchant = activeMerchant();
  if (!merchant || !db.standardDeliveryPilotPermit?.findFirst) return null;
  const pilot = await db.standardDeliveryPilotPermit.findFirst({ where: { sellerId, sellerOwnerId: ownerId,
    merchant, revokedAt: null, expiresAt: { gt: now } } });
  return pilot && sandboxActorAllowed(pilot.shopperId) && await currentPermitIssuer(db, pilot, now) ? pilot : null;
}

export async function bindShopperPilot(tx: Tx, scope: { shopperId: string; sellerId: string;
  variantId: string; quoteId: string; checkoutSessionId: string; reference: string; destinationId: string }) {
  const pilot = await readShopperPilot(tx, scope.shopperId);
  if (!pilot || pilot.sellerId !== scope.sellerId || pilot.variantId !== scope.variantId ||
      scope.destinationId !== canonicalDestination[0].id || pilot.quoteId || pilot.checkoutSessionId || pilot.reference) throw rejected();
  await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${pilot.issuedById}::uuid FOR SHARE`;
  if (!(await issuerCurrent(tx, pilot))) throw rejected();
  const now = new Date();
  const bound = await tx.standardDeliveryPilotPermit.updateMany({ where: { id: pilot.id, revokedAt: null,
    expiresAt: { gt: now }, quoteId: null, checkoutSessionId: null, reference: null },
    data: { quoteId: scope.quoteId, checkoutSessionId: scope.checkoutSessionId, reference: scope.reference } });
  if (bound.count !== 1) throw rejected();
  return pilot.id;
}

export async function boundShopperPilot(db: DB, attempt: { buyerId: string | null; checkoutSessionId: string | null;
  reference: string; paystackMerchantId: string | null; paystackEnvironment: string | null }) {
  if (!attempt.buyerId || !attempt.checkoutSessionId || attempt.paystackEnvironment !== 'test') return null;
  const pilot = await readShopperPilot(db, attempt.buyerId);
  return pilot && pilot.merchant === attempt.paystackMerchantId && pilot.checkoutSessionId === attempt.checkoutSessionId &&
    pilot.reference === attempt.reference && pilot.quoteId ? pilot : null;
}

export function assertPilotApprovalContext(actorId: string) {
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.operation.actor.id !== actorId || ctx.operation.actor.role !== 'SuperAdmin' ||
      ctx.operation.policy.sensitivity !== 'CRITICAL_CHANGE' || !ctx.operation.proof ||
      !requiresStrictStandardDeliveryPilotMfa(ctx.operation.method, ctx.operation.route) ||
      !Number.isSafeInteger(ctx.operation.actor.authVersion) || ctx.operation.actor.authVersion < 0) throw unavailable();
  return ctx.operation.actor;
}

export async function previewStandardDeliveryPilot(tx: Tx, actorId: string, scope: PilotScope) {
  const merchant = activeMerchant();
  if (!merchant || !sandboxActorAllowed(scope.shopperId) || scope.destinationId !== canonicalDestination[0].id) throw unavailable();
  const [buyer, seller, variant] = await Promise.all([
    tx.user.findUnique({ where: { id: scope.shopperId }, select: { id: true, username: true, type: true, role: true, status: true, isEmailVerified: true } }),
    tx.brand.findUnique({ where: { id: scope.sellerId }, select: { id: true, name: true, ownerId: true, verificationStatus: true, isStoreOpen: true } }),
    tx.productVariant.findUnique({ where: { id: scope.variantId }, select: { id: true, size: true, color: true, stock: true, product: { select: {
      id: true, name: true, brandId: true, isActive: true, deletedAt: true, publicationStatus: true, trackInventory: true,
      allowBackorders: true, standardCheckoutEnabled: true, sizingMode: true, customMeasurementKeys: true,
    } } } }),
  ]);
  if (!buyer || buyer.type !== UserType.REGULAR || buyer.role === 'Admin' || buyer.role === 'SuperAdmin' || buyer.status !== 'ACTIVE' || !buyer.isEmailVerified ||
      !seller || seller.ownerId === buyer.id || actorId === buyer.id || actorId === seller.ownerId ||
      seller.verificationStatus !== 'APPROVED' || !seller.isStoreOpen || !variant || variant.stock < 1 ||
      variant.product.brandId !== seller.id || !variant.product.isActive || variant.product.deletedAt ||
      variant.product.publicationStatus !== 'PUBLISHED' || !variant.product.trackInventory ||
      variant.product.allowBackorders || !variant.product.standardCheckoutEnabled ||
      variant.product.customMeasurementKeys.length) throw rejected();
  const active = await tx.standardDeliveryPilotPermit.findFirst({ where: { merchant, revokedAt: null,
    expiresAt: { gt: new Date() } } });
  const matching = active && active.shopperId === buyer.id && active.sellerId === seller.id &&
    active.sellerOwnerId === seller.ownerId && active.variantId === variant.id;
  return { shopperId: buyer.id, sellerId: seller.id, sellerOwnerId: seller.ownerId, variantId: variant.id,
    destinationId: scope.destinationId, merchant, ttlSeconds: TTL / 1000, shopperLabel: buyer.username,
    sellerLabel: seller.name, productLabel: variant.product.name,
    variantLabel: [variant.size, variant.color].filter(Boolean).join(' · '),
    anotherPilotActive: Boolean(active && !matching),
    activePermit: matching && active ? { id: active.id, expiresAt: active.expiresAt,
      quoteId: active.quoteId, checkoutSessionId: active.checkoutSessionId, reference: active.reference } : null };
}

export async function issueStandardDeliveryPilot(tx: Tx, actorId: string, scope: PilotIssue) {
  const actor = assertPilotApprovalContext(actorId);
  if (!(await issuerCurrent(tx, { issuedById: actorId, issuedByAuthVersion: actor.authVersion }))) throw unavailable();
  if (scope.approved !== true || !scope.reason.trim()) throw unavailable();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(24870, 1)`;
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  await tx.standardDeliveryPilotPermit.updateMany({ where: { revokedAt: null, expiresAt: { lte: clock.now } }, data: { revokedAt: clock.now } });
  if (await tx.standardDeliveryPilotPermit.findFirst({ where: { revokedAt: null }, select: { id: true } })) throw rejected();
  const eligible = await previewStandardDeliveryPilot(tx, actorId, scope);
  const permit = await tx.standardDeliveryPilotPermit.create({ data: {
    id: randomUUID(), shopperId: eligible.shopperId, sellerId: eligible.sellerId, sellerOwnerId: eligible.sellerOwnerId,
    variantId: eligible.variantId, merchant: eligible.merchant, issuedById: actorId, issuedByAuthVersion: actor.authVersion,
    destinationCatalog: canonicalDestination as unknown as Prisma.InputJsonValue,
    issuedAt: clock.now, expiresAt: new Date(clock.now.getTime() + TTL),
  } });
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: actorId,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'StandardDeliveryPilotPermit',
    targetId: permit.id, newState: { shopperId: permit.shopperId, sellerId: permit.sellerId, variantId: permit.variantId,
      destinationId: scope.destinationId, expiresAt: permit.expiresAt.toISOString(), reason: scope.reason.trim() } } });
  return permit;
}

export async function revokeStandardDeliveryPilot(tx: Tx, actorId: string, id: string) {
  assertPilotApprovalContext(actorId);
  if (process.env.APP_ENV?.trim().toLowerCase() !== 'sit') throw unavailable();
  const permit = await tx.standardDeliveryPilotPermit.findUnique({ where: { id } });
  if (!permit) throw rejected();
  if (permit.revokedAt) return { id, revokedAt: permit.revokedAt };
  const now = new Date();
  const revoked = await tx.standardDeliveryPilotPermit.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: now } });
  if (revoked.count !== 1) throw rejected();
  await tx.adminAuditLog.create({ data: { id: randomUUID(), actorUserId: actorId,
    action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE, targetType: 'StandardDeliveryPilotPermit',
    targetId: id, newState: { revokedAt: now.toISOString(), reference: permit.reference } } });
  return { id, revokedAt: now };
}
