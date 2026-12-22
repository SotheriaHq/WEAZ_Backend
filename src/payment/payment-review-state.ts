type Snapshot = Record<string, unknown>;
function asObject(value: unknown): Snapshot {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Snapshot : {};
}
function asId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
function asReasons(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((reason): reason is string => typeof reason === 'string') : [];
}
const REVIEW_MESSAGE = 'We are confirming this payment with the provider. Do not pay again; we will update this order once the review is complete.';

export function isPaymentReviewActive(snapshot: Snapshot): boolean {
  return snapshot.recoveryAction === 'PAYMENT_UNDER_REVIEW' || typeof asObject(snapshot.providerEvidenceReview).outcome === 'string';
}

export function mergeProviderReviewEvidence(current: Snapshot, incoming: Snapshot): Snapshot {
  const old = asObject(current.providerEvidenceReview);
  const oldId = asId(old.transactionId) ?? asId(current.providerVerificationTransactionId);
  const newId = asId(incoming.transactionId);
  const reasons = Array.from(new Set([...asReasons(old.reasons), ...asReasons(incoming.reasons)]));
  return {
    ...incoming,
    transactionId: newId ?? oldId,
    reasons,
    requiresManualResolution: old.requiresManualResolution === true || incoming.requiresManualResolution === true ||
      reasons.includes('ADDITIONAL_CAPTURE') || Boolean(oldId && newId && oldId !== newId),
  };
}

export function mergePaymentReviewSnapshot(
  current: Snapshot, patch: Snapshot,
  transition: { nextStatus: string; source: string; providerTransactionId?: string | null },
): Snapshot {
  const merged = { ...current, ...patch };
  if (!isPaymentReviewActive(current)) return merged;
  const old = asObject(current.providerEvidenceReview);
  const incoming = asObject(patch.providerEvidenceReview);
  const oldId = asId(old.transactionId) ?? asId(current.providerVerificationTransactionId);
  const verifiedId = asId(transition.providerTransactionId);
  const provenMatchingCapture = transition.nextStatus === 'PAID' &&
    ['verify', 'webhook', 'reconcile'].includes(transition.source) && Boolean(verifiedId) &&
    old.requiresManualResolution !== true && !asReasons(old.reasons).includes('ADDITIONAL_CAPTURE') &&
    (oldId ? oldId === verifiedId : old.outcome === 'INCOMPLETE');
  if (provenMatchingCapture && typeof incoming.outcome !== 'string') {
    return { ...merged, providerEvidenceReview: null, recoveryAction: null, recoveryMessage: null, buyerPaymentReviewNoticeActive: false };
  }
  return {
    ...merged,
    providerEvidenceReview: typeof incoming.outcome === 'string' ? mergeProviderReviewEvidence(current, incoming) : current.providerEvidenceReview,
    recoveryAction: 'PAYMENT_UNDER_REVIEW',
    recoveryMessage: REVIEW_MESSAGE,
  };
}
