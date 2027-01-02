import { preserveAcceptedStandardRecovery, type AcceptedStandardRecoveryV2 } from './standard-capture-recovery-v2';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { AdminAuditAction, Prisma, UserType } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { paystackMerchant, sandboxActorAllowed } from 'src/common/utils/paystack-secret';
import { selectedSitSuperAdminBindingAuthSelect, selectedSitSuperAdminEffectiveDeadline } from 'src/auth/access/selected-sit-superadmin-normal-authority';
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

type IssuerIdentity = { issuedById: string; issuedByAuthVersion: number };
async function issuerEffectiveDeadline(db: DB, permit: IssuerIdentity, now = new Date()) {
  const issuer = await db.user.findUnique({ where: { id: permit.issuedById },
    select: { status: true, role: true, authVersion: true, mustResetPassword: true,
      selectedSitSuperAdminBinding: selectedSitSuperAdminBindingAuthSelect } });
  if (issuer?.status !== 'ACTIVE' || issuer.role !== 'SuperAdmin' ||
    issuer.authVersion !== permit.issuedByAuthVersion || issuer.mustResetPassword) return null;
  return selectedSitSuperAdminEffectiveDeadline(issuer.selectedSitSuperAdminBinding, Math.max(now.getTime(), Date.now()));
}

export async function readShopperPilot(db: DB, shopperId: string, now = new Date()) {
  const merchant = activeMerchant();
  if (!merchant || !sandboxActorAllowed(shopperId) || !db.standardDeliveryPilotPermit?.findFirst) return null;
  const pilot = await db.standardDeliveryPilotPermit.findFirst({ where: { shopperId, merchant, revokedAt: null, expiresAt: { gt: now } } });
  return pilot && await issuerEffectiveDeadline(db, pilot, now) !== null ? pilot : null;
}

export async function readSellerPilot(db: DB, sellerId: string, ownerId: string, now = new Date()) {
  const merchant = activeMerchant();
  if (!merchant || !db.standardDeliveryPilotPermit?.findFirst) return null;
  const pilot = await db.standardDeliveryPilotPermit.findFirst({ where: { sellerId, sellerOwnerId: ownerId,
    merchant, revokedAt: null, expiresAt: { gt: now } } });
  return pilot && sandboxActorAllowed(pilot.shopperId) && await issuerEffectiveDeadline(db, pilot, now) !== null ? pilot : null;
}

export async function bindShopperPilot(tx: Tx, scope: { shopperId: string; sellerId: string;
  variantId: string; quoteId: string; checkoutSessionId: string; reference: string; destinationId: string }) {
  const pilot = await readShopperPilot(tx, scope.shopperId);
  if (!pilot || pilot.sellerId !== scope.sellerId || pilot.variantId !== scope.variantId ||
      scope.destinationId !== canonicalDestination[0].id || pilot.quoteId || pilot.checkoutSessionId || pilot.reference) throw rejected();
  await tx.$queryRaw`SELECT "_id" FROM "User" WHERE "_id"=${pilot.issuedById}::uuid FOR SHARE`;
  const deadline = await issuerEffectiveDeadline(tx, pilot);
  const now = new Date();
  if (deadline === null || now.getTime() >= deadline) throw rejected();
  const bound = await tx.standardDeliveryPilotPermit.updateMany({ where: { id: pilot.id, revokedAt: null,
    expiresAt: { gt: now }, quoteId: null, checkoutSessionId: null, reference: null },
    data: { quoteId: scope.quoteId, checkoutSessionId: scope.checkoutSessionId, reference: scope.reference } });
  if (bound.count !== 1 || Date.now() >= deadline) throw rejected();
  return pilot.id;
}

type RecoveryDB = DB & Pick<Prisma.TransactionClient,
  'paymentAttempt' | 'paymentEvent' | 'standardDeliveryCheckoutQuote' | 'checkoutSession' |
  'paymentCaptureEvidence' | 'lateCaptureRecovery'>;
type RecoveryAttempt = { id: string; buyerId: string | null; checkoutSessionId: string | null;
  reference: string; paystackMerchantId: string | null; paystackEnvironment: string | null };
const exactNgn = (value: Parameters<typeof toExactMinorUnits>[0]): bigint | null => {
  try { return toExactMinorUnits(value, 'NGN'); } catch { return null; }
};
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

type BindingDB = Pick<Prisma.TransactionClient, 'standardDeliveryPilotPermit' | 'paymentEvent'>;
async function historicalBoundPermit(db: BindingDB, attempt: RecoveryAttempt) {
  const permit = await db.standardDeliveryPilotPermit.findUnique({ where: { reference: attempt.reference } });
  if (!permit || permit.reference !== attempt.reference || permit.shopperId !== attempt.buyerId || permit.merchant !== attempt.paystackMerchantId ||
      permit.checkoutSessionId !== attempt.checkoutSessionId || !permit.quoteId) return null;
  const events = await db.paymentEvent.findMany({ where: { paymentAttemptId: attempt.id, type: 'STANDARD_DELIVERY_PILOT_BOUND' },
    select: { source: true, processedAt: true, payload: true }, take: 2 });
  if (events.length !== 1) return null;
  const event=events[0], payload=object(event.payload);
  if (event.source !== 'standard-delivery-pilot' || !event.processedAt ||
      event.processedAt < permit.issuedAt || event.processedAt >= permit.expiresAt ||
      (permit.revokedAt && permit.revokedAt <= event.processedAt) ||
      payload.pilotPermitId !== permit.id || payload.reference !== permit.reference || payload.quoteId !== permit.quoteId) return null;
  return { permit, processedAt: event.processedAt };
}

/** Read-only replay of a persisted decision. The consumed quote may have been deleted by
 * successful placement; its immutable accepted snapshot is retained on the decision. */
export async function priorBoundPilotDecisionAllowed(db: BindingDB, attempt: RecoveryAttempt & {
  provider: string; providerMode: string; providerTransactionId: string | null;
  status: string; currency: string; amount: Parameters<typeof toExactMinorUnits>[0]; orderIds: string[];
}, decision: {
  paymentAttemptId: string; buyerId: string; reference: string; checkoutSessionId: string;
  providerTransactionId: string; originalQuoteId: string; proposalDigest: string; choice: string;
  originalOffer: unknown; originalWindows: unknown; currency: string;
  netMinor: bigint; feeMinor: bigint; grossMinor: bigint; acceptedAt: Date; expiresAt: Date;
}) {
  const merchant=activeMerchant();
  if (!merchant || !attempt.buyerId || !sandboxActorAllowed(attempt.buyerId) ||
      attempt.paystackEnvironment !== 'test' || attempt.paystackMerchantId !== merchant ||
      attempt.provider !== 'PAYSTACK' || attempt.providerMode !== 'test' || attempt.currency !== 'NGN' ||
      !attempt.providerTransactionId || !attempt.checkoutSessionId ||
      decision.paymentAttemptId !== attempt.id || decision.buyerId !== attempt.buyerId ||
      decision.reference !== attempt.reference || decision.checkoutSessionId !== attempt.checkoutSessionId ||
      decision.providerTransactionId !== attempt.providerTransactionId || decision.currency !== 'NGN' ||
      !/^[a-f0-9]{64}$/.test(decision.proposalDigest) ||
      !['ACCEPT_UPDATED_TERMS','REFUND_REVIEW'].includes(decision.choice) ||
      (decision.choice === 'ACCEPT_UPDATED_TERMS' && (attempt.status !== 'PAID' || attempt.orderIds.length !== 1)) ||
      (decision.choice === 'REFUND_REVIEW' && attempt.orderIds.length !== 0) ||
      decision.acceptedAt >= decision.expiresAt || exactNgn(attempt.amount) !== decision.netMinor ||
      decision.netMinor <= 0n || decision.feeMinor < 0n || decision.grossMinor !== decision.netMinor + decision.feeMinor) return false;
  const binding=await historicalBoundPermit(db, attempt);
  if (!binding || binding.permit.quoteId !== decision.originalQuoteId) return false;
  const original=decision.originalOffer as AcceptedStandardRecoveryV2 | undefined;
  const acceptedAt=new Date(original?.acceptedAt ?? '');
  if (!original || !Number.isFinite(acceptedAt.getTime()) || acceptedAt < binding.permit.issuedAt ||
      acceptedAt > binding.processedAt || acceptedAt > decision.acceptedAt) return false;
  const preserved=preserveAcceptedStandardRecovery(original,{buyerId:decision.buyerId,quoteId:decision.originalQuoteId,
    acceptedAt,terms:original.terms});
  const window=Array.isArray(decision.originalWindows) && decision.originalWindows.length===1 ? object(decision.originalWindows[0]) : {};
  return Boolean(preserved && preserved.terms.currency === 'NGN' &&
    preserved.terms.feePolicyVersion === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY &&
    BigInt(preserved.terms.netMinor) === decision.netMinor && BigInt(preserved.terms.feeMinor) === decision.feeMinor &&
    BigInt(preserved.terms.grossMinor) === decision.grossMinor &&
    preserved.terms.lines.length === 1 && preserved.terms.lines[0].sellerId === binding.permit.sellerId &&
    preserved.terms.lines[0].variantId === binding.permit.variantId && preserved.terms.lines[0].quantity === 1 &&
    window.sellerId === binding.permit.sellerId && window.destinationId === 'ng-la');
}

// A completed binding is immutable evidence for this exact already-created attempt, not
// permission to start or fund another purchase. This helper may only open the existing
// read-only provider verification of authenticated terminal capture evidence.
export async function boundPilotCaptureCandidate(db: RecoveryDB, attempt: RecoveryAttempt) {
  const merchant = activeMerchant();
  if (!merchant || !attempt.buyerId || !attempt.checkoutSessionId || attempt.paystackEnvironment !== 'test' ||
      attempt.paystackMerchantId !== merchant || !sandboxActorAllowed(attempt.buyerId) ||
      !/^TH-UC-[A-Za-z0-9-]{1,110}$/.test(attempt.reference)) return null;
  const current = await db.paymentAttempt.findUnique({ where: { id: attempt.id }, select: {
    id: true, buyerId: true, checkoutSessionId: true, reference: true, provider: true, providerMode: true,
    paystackMerchantId: true, paystackEnvironment: true, subjectType: true, status: true, currency: true,
    amount: true, holdReleasedAt: true, orderIds: true, customOrderId: true,
    providerTransactionId: true, requestSnapshot: true,
  } });
  if (!current || current.buyerId !== attempt.buyerId || current.checkoutSessionId !== attempt.checkoutSessionId ||
      current.reference !== attempt.reference || current.provider !== 'PAYSTACK' || current.providerMode !== 'test' ||
      current.paystackMerchantId !== merchant || current.paystackEnvironment !== 'test' ||
      current.subjectType !== 'UNIFIED_CHECKOUT' || current.status !== 'EXPIRED' || current.currency !== 'NGN' ||
      !current.holdReleasedAt || current.orderIds.length || current.customOrderId ||
      object(current.requestSnapshot).customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) return null;
  const binding = await historicalBoundPermit(db, attempt);
  if (!binding) return null;
  const { permit, processedAt } = binding;
  const [quote, session] = await Promise.all([
    db.standardDeliveryCheckoutQuote.findUnique({ where: { id: permit.quoteId } }),
    db.checkoutSession.findUnique({ where: { id: permit.checkoutSessionId }, select: {
      buyerId: true, summaryJson: true, status: true, failureReason: true,
      lines: { select: { lineType: true, brandId: true, quantity: true }, take: 2 },
    } }),
  ]);
  if (!quote || quote.buyerId !== permit.shopperId || quote.checkoutSessionId !== permit.checkoutSessionId ||
      !quote.acceptedAt || quote.acceptedAt < permit.issuedAt || quote.acceptedAt > processedAt ||
      quote.acceptedAt >= quote.expiresAt ||
      !session || session.buyerId !== permit.shopperId || session.status !== 'EXPIRED' ||
      session.failureReason !== 'ATTEMPT_EXPIRED' || object(session.summaryJson).standardDeliveryQuoteId !== permit.quoteId ||
      session.lines.length !== 1 || session.lines[0].lineType !== 'STANDARD_ITEM' ||
      session.lines[0].brandId !== permit.sellerId || session.lines[0].quantity !== 1) return null;
  const offer=object(quote.offer), terms=object(offer.terms), gross=terms.grossMinor, net=terms.netMinor, fee=terms.feeMinor;
  const lines=terms.lines;
  const window=Array.isArray(quote.windows) && quote.windows.length===1 ? object(quote.windows[0]) : {};
  if (offer.quoteId !== permit.quoteId || terms.version !== 2 || terms.buyerId !== permit.shopperId || terms.currency !== 'NGN' || terms.feePolicyVersion !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY ||
      typeof gross !== 'number' || !Number.isSafeInteger(gross) || gross <= 0 ||
      typeof net !== 'number' || !Number.isSafeInteger(net) || net <= 0 ||
      typeof fee !== 'number' || !Number.isSafeInteger(fee) || fee < 0 || gross !== net + fee ||
      exactNgn(current.amount) !== BigInt(net) || !Array.isArray(lines) || lines.length !== 1 ||
      object(lines[0]).sellerId !== permit.sellerId || object(lines[0]).variantId !== permit.variantId ||
      object(lines[0]).quantity !== 1 || window.sellerId !== permit.sellerId || window.destinationId !== 'ng-la') return null;
  return { permit, current, grossMinor: BigInt(gross) };
}

const capturedAdmissions = new WeakSet<object>();
type CapturedPilot = NonNullable<Awaited<ReturnType<typeof boundPilotCaptureCandidate>>>['permit'];
export type CapturedPilotAdmission = Readonly<{ permit: CapturedPilot; attemptId: string }>;
export function capturedPilotForQuote(admission: CapturedPilotAdmission | undefined, buyerId: string, quoteId: string): CapturedPilot | null {
  return admission && capturedAdmissions.has(admission) && admission.permit.shopperId === buyerId &&
    admission.permit.quoteId === quoteId ? admission.permit : null;
}

// Only a canonical captured liability may continue after the issuer lease expires or is
// reauthorized. The bound event alone is never sufficient to reconcile/fulfil.
export async function boundShopperPilot(db: RecoveryDB, attempt: RecoveryAttempt): Promise<CapturedPilotAdmission | null> {
  const bound = await boundPilotCaptureCandidate(db, attempt);
  if (!bound?.current.providerTransactionId) return null;
  const [captures, liability] = await Promise.all([
    db.paymentCaptureEvidence.findMany({ where: { paymentAttemptId: bound.current.id }, select: {
      provider: true, environment: true, paystackMerchantId: true, providerTransactionId: true,
      reference: true, currency: true, amountMinor: true, disposition: true,
    }, take: 2 }),
    db.lateCaptureRecovery.findUnique({ where: { paymentAttemptId: bound.current.id } }),
  ]);
  const capture=captures.length===1 ? captures[0] : null;
  if (!capture || capture.provider !== 'PAYSTACK' || capture.environment !== 'test' ||
      capture.paystackMerchantId !== bound.permit.merchant || capture.reference !== bound.current.reference ||
      capture.providerTransactionId !== bound.current.providerTransactionId || capture.currency !== 'NGN' ||
      capture.amountMinor !== bound.grossMinor || capture.disposition !== 'LATE_LIABILITY' ||
      !liability || liability.status !== 'DETECTED' || liability.buyerId !== bound.current.buyerId ||
      liability.paymentReference !== bound.current.reference || liability.provider !== 'PAYSTACK' ||
      liability.providerMode !== 'test' || liability.providerTransactionId !== capture.providerTransactionId ||
      liability.captureCurrency !== 'NGN' || exactNgn(liability.captureAmount) !== bound.grossMinor ||
      !liability.unappliedLedgerTxId || liability.providerRefundId || liability.settlementLedgerTxId ||
      liability.refundLeaseToken || liability.refundAttempts !== 0) return null;
  const admission=Object.freeze({ permit: Object.freeze(bound.permit), attemptId: bound.current.id });
  capturedAdmissions.add(admission);
  return admission;
}

export function assertPilotApprovalContext(actorId: string) {
  const ctx = getLiveSecurityContext();
  if (!ctx || ctx.operation.actor.id !== actorId || ctx.operation.actor.role !== 'SuperAdmin' ||
      ctx.operation.policy.sensitivity !== 'CRITICAL_CHANGE' || !ctx.operation.proof ||
      !requiresStrictStandardDeliveryPilotMfa(ctx.operation.method, ctx.operation.route) ||
      !Number.isSafeInteger(ctx.operation.actor.authVersion) || ctx.operation.actor.authVersion < 0) throw unavailable();
  return ctx.operation.actor;
}


/** The same terms guard is used by preview, options and final quote. Never alter seller policies. */
export function standardSellerTermsEligible(policy: { shippingRules: unknown; returnsAccepted: boolean;
  returnWindow: string | null; refundMethod: string | null } | null | undefined): boolean {
  if (!policy) return false;
  const asRecord = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return asRecord(asRecord(policy.shippingRules).orderSettings).orderCancellationWindow === 'none' &&
    (!policy.returnsAccepted || Boolean(policy.returnWindow && policy.refundMethod));
}

export async function previewStandardDeliveryPilot(tx: Tx, actorId: string, scope: PilotScope) {
  const merchant = activeMerchant();
  if (!merchant || !sandboxActorAllowed(scope.shopperId) || scope.destinationId !== canonicalDestination[0].id) throw unavailable();
  const [buyer, seller, variant, policy] = await Promise.all([
    tx.user.findUnique({ where: { id: scope.shopperId }, select: { id: true, username: true, type: true, role: true, status: true, isEmailVerified: true } }),
    tx.brand.findUnique({ where: { id: scope.sellerId }, select: { id: true, name: true, ownerId: true, verificationStatus: true, isStoreOpen: true } }),
    tx.productVariant.findUnique({ where: { id: scope.variantId }, select: { id: true, size: true, color: true, stock: true, product: { select: {
      id: true, name: true, brandId: true, isActive: true, deletedAt: true, publicationStatus: true, trackInventory: true,
      allowBackorders: true, standardCheckoutEnabled: true, sizingMode: true, customMeasurementKeys: true,
    } } } }),
    tx.storePolicy.findUnique({ where: { brandId: scope.sellerId }, select: {
      shippingRules: true, returnsAccepted: true, returnWindow: true, refundMethod: true,
    } }),
  ]);
  if (!buyer || buyer.type !== UserType.REGULAR || buyer.role === 'Admin' || buyer.role === 'SuperAdmin' || buyer.status !== 'ACTIVE' || !buyer.isEmailVerified ||
      !seller || seller.ownerId === buyer.id || actorId === buyer.id || actorId === seller.ownerId ||
      seller.verificationStatus !== 'APPROVED' || !seller.isStoreOpen || !variant || variant.stock < 1 ||
      variant.product.brandId !== seller.id || !variant.product.isActive || variant.product.deletedAt ||
      variant.product.publicationStatus !== 'PUBLISHED' || !variant.product.trackInventory ||
      variant.product.allowBackorders || !variant.product.standardCheckoutEnabled ||
      variant.product.customMeasurementKeys.length) throw rejected();
  if (!standardSellerTermsEligible(policy)) throw new ConflictException('Selected seller cancellation or return policy is unsupported by this exact standard delivery test pilot');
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
  const identity = { issuedById: actorId, issuedByAuthVersion: actor.authVersion };
  if (await issuerEffectiveDeadline(tx, identity) === null) throw unavailable();
  if (scope.approved !== true || !scope.reason.trim()) throw unavailable();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(24870, 1)`;
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  await tx.standardDeliveryPilotPermit.updateMany({ where: { revokedAt: null, expiresAt: { lte: clock.now } }, data: { revokedAt: clock.now } });
  if (await tx.standardDeliveryPilotPermit.findFirst({ where: { revokedAt: null }, select: { id: true } })) throw rejected();
  const eligible = await previewStandardDeliveryPilot(tx, actorId, scope);
  const deadline = await issuerEffectiveDeadline(tx, identity, new Date());
  const expiresAt = new Date(Math.min(clock.now.getTime() + TTL, deadline ?? 0));
  if (expiresAt.getTime() <= Date.now()) throw unavailable();
  const permit = await tx.standardDeliveryPilotPermit.create({ data: {
    id: randomUUID(), shopperId: eligible.shopperId, sellerId: eligible.sellerId, sellerOwnerId: eligible.sellerOwnerId,
    variantId: eligible.variantId, merchant: eligible.merchant, issuedById: actorId, issuedByAuthVersion: actor.authVersion,
    destinationCatalog: canonicalDestination as unknown as Prisma.InputJsonValue,
    issuedAt: clock.now, expiresAt,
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
