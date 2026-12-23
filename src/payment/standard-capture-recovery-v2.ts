export type StandardRecoveryLineV2 = Readonly<{
  lineId: string; sellerId: string; itemId: string; itemName: string; variantId: string;
  size: string; color: string; quantity: number; unitMinor: number;
  inventoryPolicyVersion: string; fittingPolicyVersion: string;
}>;
export type StandardRecoveryDeliveryV2 = Readonly<{
  sellerId: string; methodId: string; rateMinor: number; addressSnapshotId: string;
  earliestDate: string; latestDate: string; termsVersion: string;
}>;
export type StandardRecoverySellerTermsV2 = Readonly<{
  sellerId: string; returnsPolicyVersion: string; cancellationPolicyVersion: string;
}>;
export type StandardRecoveryTermsV2 = Readonly<{
  version: 2; buyerId: string; currency: string; subtotalMinor: number; shippingMinor: number;
  discountMinor: number; netMinor: number; feeMinor: number; grossMinor: number;
  feePolicyVersion: string; checkoutTermsVersion: string;
  lines: readonly StandardRecoveryLineV2[];
  delivery: readonly StandardRecoveryDeliveryV2[];
  sellerTerms: readonly StandardRecoverySellerTermsV2[];
}>;
export type AcceptedStandardRecoveryV2 = Readonly<{
  quoteId: string; issuedAt: string; expiresAt: string; acceptedAt: string; terms: StandardRecoveryTermsV2;
}>;

type Change = 'ITEMS' | 'SELECTION' | 'ITEM_PRICE' | 'DELIVERY' | 'RETURNS_OR_CANCELLATION' | 'FEE_OR_TOTAL' | 'CHECKOUT_TERMS';
export type StandardRecoveryClassification =
  | { kind: 'MATCH' }
  | { kind: 'CONFIRM'; changes: readonly Change[] }
  | { kind: 'REVIEW'; reason: 'UNKNOWN_TERMS' | 'UNAVAILABLE' | 'CAPTURE_MISMATCH' };

function validMoney(n: number) { return Number.isSafeInteger(n) && n >= 0; }
function identifier(s: string) { return typeof s === 'string' && s.trim().length > 0; }
const dateOnly = (s: string) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
function unique(ids: readonly string[]) { return new Set(ids).size === ids.length; }
const ordered = <T>(values: readonly T[], id: (o: T) => string) => [...values].sort((a, b) => id(a).localeCompare(id(b)));
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function normalizedTerms(terms: StandardRecoveryTermsV2 | null | undefined) {
  if (!terms || terms.version !== 2 || !identifier(terms.buyerId) || typeof terms.currency !== 'string' ||
      !/^[A-Z]{3}$/.test(terms.currency) ||
      !identifier(terms.feePolicyVersion) || !identifier(terms.checkoutTermsVersion) ||
      !Array.isArray(terms.lines) || !terms.lines.length ||
      !Array.isArray(terms.delivery) || !Array.isArray(terms.sellerTerms) ||
      ![terms.subtotalMinor, terms.shippingMinor, terms.discountMinor, terms.netMinor, terms.feeMinor, terms.grossMinor].every(validMoney)) return null;
  if (terms.lines.some(l => !l || ![l.lineId, l.sellerId, l.itemId, l.itemName, l.variantId, l.inventoryPolicyVersion, l.fittingPolicyVersion].every(identifier) ||
      typeof l.size !== 'string' || typeof l.color !== 'string' ||
      !Number.isSafeInteger(l.quantity) || l.quantity < 1 || !validMoney(l.unitMinor) || !validMoney(l.quantity * l.unitMinor)) ||
      terms.delivery.some(d => !d || ![d.sellerId, d.methodId, d.addressSnapshotId, d.termsVersion].every(identifier) ||
        !validMoney(d.rateMinor) || !dateOnly(d.earliestDate) || !dateOnly(d.latestDate) || d.earliestDate > d.latestDate) ||
      terms.sellerTerms.some(t => !t || ![t.sellerId, t.returnsPolicyVersion, t.cancellationPolicyVersion].every(identifier))) return null;
  const sellerIds = [...new Set(terms.lines.map(l => l.sellerId))].sort();
  if (!unique(terms.lines.map(l => l.lineId)) ||
      !equal(sellerIds, terms.delivery.map(d => d.sellerId).sort()) ||
      !equal(sellerIds, terms.sellerTerms.map(t => t.sellerId).sort()) ||
      sum(terms.lines.map(l => l.quantity * l.unitMinor)) !== terms.subtotalMinor ||
      sum(terms.delivery.map(d => d.rateMinor)) !== terms.shippingMinor ||
      terms.subtotalMinor + terms.shippingMinor - terms.discountMinor !== terms.netMinor ||
      terms.netMinor + terms.feeMinor !== terms.grossMinor || terms.grossMinor <= 0) return null;
  return {
    version: 2 as const, buyerId: terms.buyerId, currency: terms.currency,
    subtotalMinor: terms.subtotalMinor, shippingMinor: terms.shippingMinor, discountMinor: terms.discountMinor,
    netMinor: terms.netMinor, feeMinor: terms.feeMinor, grossMinor: terms.grossMinor,
    feePolicyVersion: terms.feePolicyVersion, checkoutTermsVersion: terms.checkoutTermsVersion,
    lines: ordered(terms.lines, l => l.lineId).map(l => ({
      lineId: l.lineId, sellerId: l.sellerId, itemId: l.itemId, itemName: l.itemName, variantId: l.variantId,
      size: l.size, color: l.color, quantity: l.quantity, unitMinor: l.unitMinor,
      inventoryPolicyVersion: l.inventoryPolicyVersion, fittingPolicyVersion: l.fittingPolicyVersion,
    })),
    delivery: ordered(terms.delivery, d => d.sellerId).map(d => ({
      sellerId: d.sellerId, methodId: d.methodId, rateMinor: d.rateMinor, addressSnapshotId: d.addressSnapshotId,
      earliestDate: d.earliestDate, latestDate: d.latestDate, termsVersion: d.termsVersion,
    })),
    sellerTerms: ordered(terms.sellerTerms, t => t.sellerId).map(t => ({
      sellerId: t.sellerId, returnsPolicyVersion: t.returnsPolicyVersion, cancellationPolicyVersion: t.cancellationPolicyVersion,
    })),
  };
}

export function preserveAcceptedStandardRecovery(
  quote: { quoteId: string; issuedAt: string; expiresAt: string; terms: StandardRecoveryTermsV2 },
  acceptance: { buyerId: string; quoteId: string; acceptedAt: Date; terms: StandardRecoveryTermsV2 },
): AcceptedStandardRecoveryV2 | null {
  const offered = normalizedTerms(quote.terms);
  const accepted = normalizedTerms(acceptance.terms);
  const time = acceptance.acceptedAt.getTime(), start = Date.parse(quote.issuedAt), end = Date.parse(quote.expiresAt);
  if (!offered || !accepted || !identifier(quote.quoteId) || acceptance.quoteId !== quote.quoteId ||
      accepted.buyerId !== acceptance.buyerId || !equal(offered, accepted) ||
      !Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(time) ||
      time < start || time >= end) return null;
  return { quoteId: quote.quoteId, issuedAt: new Date(start).toISOString(), expiresAt: new Date(end).toISOString(), acceptedAt: new Date(time).toISOString(), terms: offered };
}

export type VerifiedStandardCapture = Readonly<{
  buyerId: string; attemptId: string; providerNamespace: string; transactionId: string;
  currency: string; netMinor: number; feeMinor: number; grossMinor: number;
}>;

export function classifyStandardRecovery(
  accepted: AcceptedStandardRecoveryV2 | null,
  verified: VerifiedStandardCapture,
  current: StandardRecoveryTermsV2 | null,
  state: { sellerEligible: boolean; shopperEligible: boolean; exactStockAvailable: boolean },
  today: string,
): StandardRecoveryClassification {
  const original = normalizedTerms(accepted?.terms);
  if (!accepted || !original || !preserveAcceptedStandardRecovery(accepted, {
    buyerId: verified.buyerId, quoteId: accepted.quoteId, acceptedAt: new Date(accepted.acceptedAt), terms: original,
  }) || !dateOnly(today)) return { kind: 'REVIEW', reason: 'UNKNOWN_TERMS' };
  if (original.currency !== verified.currency || original.netMinor !== verified.netMinor ||
      original.feeMinor !== verified.feeMinor || original.grossMinor !== verified.grossMinor)
    return { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
  if (!state.sellerEligible || !state.shopperEligible || !state.exactStockAvailable)
    return { kind: 'REVIEW', reason: 'UNAVAILABLE' };
  const latest = normalizedTerms(current);
  if (!latest || latest.buyerId !== original.buyerId || latest.delivery.some(d => d.latestDate < today))
    return { kind: 'REVIEW', reason: 'UNKNOWN_TERMS' };
  if (latest.currency !== original.currency || latest.netMinor !== original.netMinor || latest.feeMinor !== original.feeMinor ||
      latest.grossMinor !== original.grossMinor || latest.feePolicyVersion !== original.feePolicyVersion)
    return { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
  const changes: Change[] = [];
  if (!equal(original.lines.map(l => [l.lineId,l.sellerId,l.itemId,l.itemName]), latest.lines.map(l => [l.lineId,l.sellerId,l.itemId,l.itemName]))) changes.push('ITEMS');
  if (!equal(original.lines.map(l => [l.variantId,l.size,l.color,l.quantity,l.inventoryPolicyVersion,l.fittingPolicyVersion]), latest.lines.map(l => [l.variantId,l.size,l.color,l.quantity,l.inventoryPolicyVersion,l.fittingPolicyVersion]))) changes.push('SELECTION');
  if (!equal(original.lines.map(l => l.unitMinor), latest.lines.map(l => l.unitMinor))) changes.push('ITEM_PRICE');
  if (!equal(original.delivery, latest.delivery)) changes.push('DELIVERY');
  if (!equal(original.sellerTerms, latest.sellerTerms)) changes.push('RETURNS_OR_CANCELLATION');
  if (original.subtotalMinor !== latest.subtotalMinor || original.shippingMinor !== latest.shippingMinor ||
      original.discountMinor !== latest.discountMinor) changes.push('FEE_OR_TOTAL');
  if (original.checkoutTermsVersion !== latest.checkoutTermsVersion) changes.push('CHECKOUT_TERMS');
  return changes.length ? { kind: 'CONFIRM', changes } : { kind: 'MATCH' };
}

export type AtomicStandardRecoveryOutcome =
  | { kind: 'ORDER'; orderId: string; alreadyPlaced: boolean }
  | Exclude<StandardRecoveryClassification, { kind: 'MATCH' }>;

export interface StandardRecoveryLockedAttempt {
  attemptId: string;
  buyerId: string;
  eligibleReleasedAttempt: boolean;
  terminalReviewOrRefund: boolean;
  original: AcceptedStandardRecoveryV2 | null;
  appliedCapture?: { providerNamespace: string; transactionId: string; orderId: string };
}
export interface StandardRecoveryTransaction {
  lockAttempt(attemptId: string): Promise<StandardRecoveryLockedAttempt | null>;
  lockAndReadCurrentTerms(original: AcceptedStandardRecoveryV2): Promise<{
    terms: StandardRecoveryTermsV2 | null;
    sellerEligible: boolean; shopperEligible: boolean; exactStockAvailable: boolean;
  }>;
  claimUniqueOriginalCapture(verified: VerifiedStandardCapture): Promise<boolean>;
  placeExactlyOneOrderAndPreserveEvidence(input: {
    original: AcceptedStandardRecoveryV2; verified: VerifiedStandardCapture;
  }): Promise<{ orderId: string; linkedAttemptId: string; linkedTransactionId: string }>;
}
export interface StandardRecoveryDatabase {
  serializable<T>(apply: (tx: StandardRecoveryTransaction) => Promise<T>): Promise<T>;
}

export async function recoverVerifiedStandardCapture(
  db: StandardRecoveryDatabase,
  verified: VerifiedStandardCapture,
  today: string,
): Promise<AtomicStandardRecoveryOutcome> {
  if (![verified.attemptId, verified.providerNamespace, verified.transactionId, verified.buyerId].every(identifier))
    return { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
  return db.serializable(async tx => {
    const locked = await tx.lockAttempt(verified.attemptId);
    if (!locked || locked.attemptId !== verified.attemptId || locked.buyerId !== verified.buyerId)
      return { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
    if (locked.appliedCapture) {
      const existing = locked.appliedCapture;
      return existing.providerNamespace === verified.providerNamespace && existing.transactionId === verified.transactionId &&
        identifier(existing.orderId)
        ? { kind: 'ORDER', orderId: existing.orderId, alreadyPlaced: true }
        : { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
    }
    if (!locked.eligibleReleasedAttempt || locked.terminalReviewOrRefund) return { kind: 'REVIEW', reason: 'UNAVAILABLE' };
    const original = locked.original;
    if (!original || !normalizedTerms(original.terms)) return { kind: 'REVIEW', reason: 'UNKNOWN_TERMS' };
    if (new Set(original.terms.lines.map(line => line.sellerId)).size !== 1)
      return { kind: 'REVIEW', reason: 'UNAVAILABLE' };
    const fresh = await tx.lockAndReadCurrentTerms(original);
    const comparison = classifyStandardRecovery(original, verified, fresh.terms, fresh, today);
    if (comparison.kind !== 'MATCH') return comparison;
    if (!await tx.claimUniqueOriginalCapture(verified)) return { kind: 'REVIEW', reason: 'CAPTURE_MISMATCH' };
    const placed = await tx.placeExactlyOneOrderAndPreserveEvidence({ original, verified });
    if (!identifier(placed.orderId) || placed.linkedAttemptId !== locked.attemptId || placed.linkedTransactionId !== verified.transactionId)
      throw new Error('Order and original capture were not linked atomically');
    return { kind: 'ORDER', orderId: placed.orderId, alreadyPlaced: false };
  });
}
