/**
 * Staged provider-managed fee contract. Call only with the immutable initialized
 * NGN order amount and a buyer-fee policy snapshot attached to that attempt.
 * The caller must first independently validate the successful Paystack
 * transaction's reference, environment, currency and identity.
 */
export const PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY = 'PAYSTACK_NG_LOCAL_AUTO_PASS_V1' as const;
const CAP_MINOR = 200_000;
const FIXED_MINOR = 10_000;
const THRESHOLD_MINOR = 250_000;
const RATE_BPS = 150;
const BASIS = 10_000;

function positiveMinor(value: unknown): number | null {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function ceilRatio(numerator: bigint, denominator: bigint): number {
  return Number((numerator + denominator - 1n) / denominator);
}

export function estimatePaystackLocalCustomerFee(orderNetMinor: number) {
  if (!positiveMinor(orderNetMinor) || orderNetMinor > Number.MAX_SAFE_INTEGER - CAP_MINOR) {
    throw new Error('Invalid NGN net amount');
  }
  const net = BigInt(orderNetMinor);
  const lowGross = ceilRatio(net * BigInt(BASIS), BigInt(BASIS - RATE_BPS));
  const gross = lowGross < THRESHOLD_MINOR
    ? lowGross
    : ceilRatio((net + BigInt(FIXED_MINOR)) * BigInt(BASIS), BigInt(BASIS - RATE_BPS));
  const feeMinor = Math.min(CAP_MINOR, gross - orderNetMinor);
  return { orderNetMinor, feeMinor, grossMinor: orderNetMinor + feeMinor };
}

export type ProviderCustomerFeeProof =
  | { outcome: 'PROVEN'; orderNetMinor: number; grossMinor: number; feeMinor: number }
  | { outcome: 'REVIEW'; reason: 'UNSUPPORTED_POLICY' | 'UNSUPPORTED_CHANNEL' | 'INVALID_PROVIDER_AMOUNT' | 'REQUESTED_AMOUNT_MISMATCH' | 'MISSING_OR_INVALID_FEE' | 'NET_AMOUNT_MISMATCH' | 'FEE_OUTSIDE_POLICY' };

export function provePaystackCustomerFee(input: {
  policy: unknown;
  currency: unknown;
  expectedNetMinor: number;
  // Trusted server-side verify response, not a browser or client callback.
  evidence: Record<string, unknown>;
}): ProviderCustomerFeeProof {
  const { policy, currency, expectedNetMinor, evidence } = input;
  if (policy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY || currency !== 'NGN') {
    return { outcome: 'REVIEW', reason: 'UNSUPPORTED_POLICY' };
  }
  if (String(evidence.status || '').toLowerCase() !== 'success' || evidence.currency !== currency) {
    return { outcome: 'REVIEW', reason: 'INVALID_PROVIDER_AMOUNT' };
  }
  const authorization = evidence.authorization as { country_code?: unknown } | null | undefined;
  const channel = String(evidence.channel || '').toLowerCase();
  if (channel !== 'bank_transfer' && !(channel === 'card' && authorization?.country_code === 'NG')) {
    return { outcome: 'REVIEW', reason: 'UNSUPPORTED_CHANNEL' };
  }
  const grossMinor = positiveMinor(evidence.amount);
  const requestedMinor = positiveMinor(evidence.requested_amount);
  const feeMinor = positiveMinor(evidence.fees);
  if (!grossMinor || !positiveMinor(expectedNetMinor)) return { outcome: 'REVIEW', reason: 'INVALID_PROVIDER_AMOUNT' };
  if (requestedMinor !== expectedNetMinor) return { outcome: 'REVIEW', reason: 'REQUESTED_AMOUNT_MISMATCH' };
  if (feeMinor === null) return { outcome: 'REVIEW', reason: 'MISSING_OR_INVALID_FEE' };
  if (grossMinor - feeMinor !== expectedNetMinor) return { outcome: 'REVIEW', reason: 'NET_AMOUNT_MISMATCH' };
  // The provider controls final rounding. Accept only the exact observed gross/net
  // split with a provider fee within one minor unit of the published local rate.
  // Never use this tolerance on the net or gross identity.
  const fixed = grossMinor >= THRESHOLD_MINOR ? FIXED_MINOR : 0;
  const expectedFeeMinor = Math.min(CAP_MINOR, ceilRatio(BigInt(grossMinor) * BigInt(RATE_BPS), BigInt(BASIS)) + fixed);
  if (feeMinor > CAP_MINOR || Math.abs(feeMinor - expectedFeeMinor) > 1) {
    return { outcome: 'REVIEW', reason: 'FEE_OUTSIDE_POLICY' };
  }
  return { outcome: 'PROVEN', orderNetMinor: expectedNetMinor, grossMinor, feeMinor };
}

/** Buyer-only checkout-wide disclosure; never an order-specific refund deduction. */
export function buyerRefundFeeDisclosure(attempt: {
  status?: unknown;
  currency?: unknown;
  amount?: unknown;
  requestSnapshot?: unknown;
  responseSnapshot?: unknown;
} | null | undefined, buyerAuthorized: boolean) {
  if (!buyerAuthorized || !attempt || attempt.status !== 'PAID' || attempt.currency !== 'NGN') return undefined;
  const request = attempt.requestSnapshot as {customerFeePolicy?:unknown} | null;
  const breakdown = (attempt.responseSnapshot as {providerCustomerFeeBreakdown?: Record<string,unknown>} | null)?.providerCustomerFeeBreakdown;
  if (request?.customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY || breakdown?.outcome !== 'PROVEN') return undefined;
  const net = positiveMinor(breakdown.orderNetMinor), gross = positiveMinor(breakdown.grossMinor), fee = positiveMinor(breakdown.feeMinor);
  if (!net || !gross || !fee || gross - fee !== net || net !== Math.round(Number(attempt.amount) * 100)) return undefined;
  return {scope:'CHECKOUT' as const, currency:'NGN', feeMinor:fee, quoteIncludesFee:false};
}

export function assessBuyerFeeClearing(input: {
  policy: unknown; netMinor: unknown; grossMinor: unknown; feeMinor: unknown;
  expectedNetMinor: number; currency: string;
  collected: Array<{currency:string;totalAmount:unknown;metadata?:unknown}>;
  retained: Array<{currency:string;totalAmount:unknown;metadata?:unknown}>;
}): 'NOT_APPLICABLE' | 'MATCHED' | 'PROOF_MISMATCH' | 'CLEARING_MISMATCH' {
  if (input.policy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) return 'NOT_APPLICABLE';
  const net = positiveMinor(input.netMinor), gross = positiveMinor(input.grossMinor), fee = positiveMinor(input.feeMinor);
  if (input.currency !== 'NGN' || !net || !gross || !fee || fee > CAP_MINOR ||
      net !== input.expectedNetMinor || gross !== net + fee) return 'PROOF_MISMATCH';
  const matches = (rows: typeof input.collected) => rows.length === 1 && rows.every(row =>
    row.currency === input.currency && Math.round(Number(row.totalAmount)*100) === fee &&
    (row.metadata as {buyerFunded?:unknown} | null)?.buyerFunded === true);
  return matches(input.collected) && matches(input.retained) ? 'MATCHED' : 'CLEARING_MISMATCH';
}
