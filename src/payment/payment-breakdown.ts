import { Prisma } from '@prisma/client';
import { toExactMinorUnits } from 'src/common/utils/money.util';
import { PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY } from './paystack-customer-fee';
import { isPaymentReviewActive } from './payment-review-state';

export interface PaymentBreakdown {
  scope: 'PAYMENT';
  currency: string;
  transactionNetMinor: number;
  processingFeeMinor: number | null;
  totalDebitedMinor: number | null;
  differenceMinor: number | null;
  evidence: 'VERIFIED' | 'REVIEW' | 'UNAVAILABLE';
}

export type PaymentBreakdownAttempt = {
  provider?: unknown;
  providerMode?: unknown;
  status?: unknown;
  amount?: unknown;
  currency?: unknown;
  reference?: unknown;
  providerTransactionId?: unknown;
  requestSnapshot?: unknown;
  responseSnapshot?: unknown;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function minor(value: unknown, currency: string): number | null {
  if (typeof value !== 'number' && typeof value !== 'string' && !(value instanceof Prisma.Decimal)) return null;
  try {
    return Number(toExactMinorUnits(value, currency));
  } catch {
    return null;
  }
}
function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function identity(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A disclosure for the entire original debit, never an order allocation or a refund calculation. */
export function presentPaymentBreakdown(attempt: PaymentBreakdownAttempt | null | undefined): PaymentBreakdown | undefined {
  // Paystack charge initialization currently accepts NGN only.
  if (!attempt || attempt.provider !== 'PAYSTACK' || attempt.currency !== 'NGN') return undefined;
  const currency = attempt.currency;
  const net = minor(attempt.amount, currency);
  if (net === null) return undefined;
  const request = record(attempt.requestSnapshot);
  const snapshot = record(attempt.responseSnapshot);
  const review = record(snapshot.providerEvidenceReview);
  const underReview = isPaymentReviewActive(snapshot);
  const result: PaymentBreakdown = {
    scope: 'PAYMENT', currency, transactionNetMinor: net, processingFeeMinor: null,
    totalDebitedMinor: null, differenceMinor: null,
    evidence: underReview ? 'REVIEW' : 'UNAVAILABLE',
  };
  if (attempt.providerMode === 'mock') return result;
  const paid = attempt.status === 'PAID';
  const settledId = identity(attempt.providerTransactionId);
  const verifiedId = identity(snapshot.providerVerificationTransactionId);
  const proof = record(snapshot.providerCustomerFeeBreakdown);
  if (paid && request.customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY &&
      (request.customerFeeAcceptedAt || request.customerFeeLegacyReconciled === true) &&
      proof.outcome === 'PROVEN' && proof.orderNetMinor === net &&
      positiveInteger(proof.feeMinor) && proof.feeMinor <= 200000 && positiveInteger(proof.grossMinor) &&
      snapshot.providerVerificationFeesMinor === proof.feeMinor &&
      proof.grossMinor === net + proof.feeMinor && settledId && verifiedId === settledId &&
      minor(snapshot.providerVerificationAmount, currency) === proof.grossMinor &&
      (snapshot.providerVerificationCurrency == null || snapshot.providerVerificationCurrency === currency)) {
    return { ...result, processingFeeMinor: proof.feeMinor, totalDebitedMinor: proof.grossMinor,
      differenceMinor: 0, evidence: underReview ? 'REVIEW' : 'VERIFIED' };
  }

  // Merely being PAID (or having an estimate or a provider merchant-cost fee)
  // cannot identify a debit. A successful authoritative verification must match
  // the settled identity, or a trusted successful webhook must match the currency.
  const verifiedPaid = paid && settledId && verifiedId === settledId &&
    snapshot.providerVerificationCurrency === currency &&
    (snapshot.providerVerificationStatus === 'PAID' ||
      (snapshot.providerWebhookVerified === true && snapshot.providerWebhookStatus === 'PAID'));
  const signedPaid = paid && settledId && (!verifiedId || verifiedId === settledId) && snapshot.providerWebhookEvent === 'charge.success' && snapshot.providerWebhookGateway === 'PAYSTACK' &&
    snapshot.providerWebhookVerified === true && snapshot.providerWebhookStatus === 'PAID' &&
    snapshot.providerWebhookCurrency === currency;
  const amountOnlyReasons = new Set(['OVERPAID', 'UNDERPAID', 'CUSTOMER_FEE_UNVERIFIED']);
  const reviewAmountVerified = underReview && review.requiresManualResolution !== true &&
    identity(review.transactionId) !== null && identity(review.transactionId) === verifiedId &&
    snapshot.providerVerificationCurrency === currency &&
    Array.isArray(review.reasons) && review.reasons.length > 0 &&
    review.reasons.every(reason => typeof reason === 'string' && amountOnlyReasons.has(reason));
  const debit = verifiedPaid || reviewAmountVerified
    ? minor(snapshot.providerVerificationAmount, currency)
    : signedPaid ? minor(snapshot.providerWebhookAmount, currency) : null;
  if (debit === null) return result;
  // Zero surcharge is proved by exact equality, irrespective of a merchant's retained provider fee.
  // A nonmatching debit by itself does not prove why it differs.
  const zeroFee = debit === net && request.customerFeePolicy !== PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY;
  return { ...result, totalDebitedMinor: debit,
    processingFeeMinor: zeroFee ? 0 : null,
    differenceMinor: zeroFee ? 0 : null,
    evidence: underReview || debit !== net || !zeroFee ? 'REVIEW' : 'VERIFIED' };
}

/** Subscription billing stores provider-confirmed captures separately from ordinary checkout attempts. */
export function presentSubscriptionPaymentBreakdown(
  invoice: { amount: unknown; currency: unknown; status?: unknown },
  capture?: { amount: unknown; currency: unknown; status: unknown; reference?: unknown; providerTransactionId?: unknown } | null,
): PaymentBreakdown | undefined {
  if (invoice.currency !== 'NGN') return undefined;
  const net = minor(invoice.amount, invoice.currency);
  if (net === null) return undefined;
  const gross = capture && capture.currency === invoice.currency && identity(capture.reference) && identity(capture.providerTransactionId)
    ? minor(capture.amount, invoice.currency) : null;
  const matched = gross !== null && gross === net;
  return {
    scope: 'PAYMENT', currency: invoice.currency, transactionNetMinor: net,
    totalDebitedMinor: gross, processingFeeMinor: matched ? 0 : null,
    differenceMinor: matched ? 0 : null,
    evidence: capture ? (matched && capture.status === 'APPLIED' ? 'VERIFIED' : 'REVIEW')
      : ['PAID_REVIEW','PAYMENT_REVIEW'].includes(String(invoice.status)) ? 'REVIEW' : 'UNAVAILABLE',
  };
}

/** One applied capture wins; a sole unapplied capture may still disclose its original debit.
 * Never aggregate duplicate debit amounts into an invoice transaction. */
export function chooseInvoiceCapture<T extends { status: unknown }>(captures: T[] | null | undefined): T | undefined {
  if (!Array.isArray(captures)) return undefined;
  const applied = captures.filter(capture => capture.status === 'APPLIED');
  return applied.length === 1 ? applied[0] : applied.length === 0 && captures.length === 1 ? captures[0] : undefined;
}
