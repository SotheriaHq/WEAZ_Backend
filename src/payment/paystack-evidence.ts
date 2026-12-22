import { Prisma } from '@prisma/client';
import { provePaystackCustomerFee, PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY, type ProviderCustomerFeeProof } from './paystack-customer-fee';
import { toExactMinorUnits } from 'src/common/utils/money.util';

export type PaystackEvidenceOutcome =
  | 'CONFIRMED'
  | 'FAILED'
  | 'CANCELLED'
  | 'PENDING'
  | 'DISCREPANCY'
  | 'INCOMPLETE';

export type PaystackEvidenceReason =
  | 'MISSING_DATA'
  | 'MISSING_REFERENCE'
  | 'REFERENCE_MISMATCH'
  | 'MISSING_DOMAIN'
  | 'ENVIRONMENT_MISMATCH'
  | 'MISSING_STATUS'
  | 'MISSING_TRANSACTION_ID'
  | 'MISSING_CURRENCY'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_AMOUNT'
  | 'UNDERPAID'
  | 'OVERPAID'
  | 'CUSTOMER_FEE_UNVERIFIED'
  | 'MISSING_AUTHORIZATION_SIGNATURE'
  | 'CUSTOMER_MISMATCH';

export type PaystackEvidenceExpectation = {
  reference: string;
  currency: string;
  amount: Prisma.Decimal | number | string;
  environment: string | null | undefined;
  authorizationSignature?: string | null;
  customerEmail?: string | null;
  customerFeePolicy?: unknown;
};

export type PaystackEvidenceVerdict = {
  outcome: PaystackEvidenceOutcome;
  reasons: PaystackEvidenceReason[];
  rawStatus: string | null;
  reference: string | null;
  transactionId: string | null;
  currency: string | null;
  amountMinor: number | null;
  expectedMinor: number | null;
  requestedMinor?: number | null;
  providerFeeMinor?: number | null;
  customerFeeProof?: Extract<ProviderCustomerFeeProof, {outcome: 'PROVEN'}>;
};

const PENDING_STATUSES = new Set([
  'pending',
  'ongoing',
  'processing',
  'queued',
  'send_pin',
  'send_otp',
  'send_phone',
  'send_birthday',
  'send_address',
  'open_url',
  'pay_offline',
]);

const CONTRADICTION_REASONS = new Set<PaystackEvidenceReason>([
  'REFERENCE_MISMATCH',
  'ENVIRONMENT_MISMATCH',
  'CURRENCY_MISMATCH',
  'UNDERPAID',
  'OVERPAID',
  'CUSTOMER_FEE_UNVERIFIED',
  'CUSTOMER_MISMATCH',
]);

function text(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function safeMinor(value: unknown, allowZero = false): number | null {
  if (typeof value === 'string' && !/^\d+$/.test(value)) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && (allowZero ? parsed >= 0 : parsed > 0) ? parsed : null;
}

function expectedMinorUnits(expected: PaystackEvidenceExpectation): number | null {
  try {
    return Number(toExactMinorUnits(expected.amount, expected.currency));
  } catch {
    return null;
  }
}

export function classifyPaystackTransaction(
  data: unknown,
  expected: PaystackEvidenceExpectation,
): PaystackEvidenceVerdict {
  const body = record(data);
  const expectedMinor = expectedMinorUnits(expected);
  if (!body) {
    return {
      outcome: 'INCOMPLETE',
      reasons: ['MISSING_DATA'],
      rawStatus: null,
      reference: null,
      transactionId: null,
      currency: null,
      amountMinor: null,
      expectedMinor,
    };
  }

  const rawStatus = text(body.status)?.toLowerCase() ?? null;
  const reference = text(body.reference);
  const transactionId = text(body.id);
  const currency = text(body.currency)?.toUpperCase() ?? null;
  const numericAmount =
    typeof body.amount === 'number' || typeof body.amount === 'string'
      ? Number(body.amount)
      : Number.NaN;
  const amountMinor =
    Number.isSafeInteger(numericAmount) && numericAmount > 0 ? numericAmount : null;
  const fields = { rawStatus, reference, transactionId, currency, amountMinor, expectedMinor, requestedMinor: safeMinor(body.requested_amount), providerFeeMinor: safeMinor(body.fees, true) };
  const reasons: PaystackEvidenceReason[] = [];
  let customerFeeProof: PaystackEvidenceVerdict['customerFeeProof'];

  if (!reference) reasons.push('MISSING_REFERENCE');
  else if (reference !== expected.reference) reasons.push('REFERENCE_MISMATCH');

  const domain = text(body.domain)?.toLowerCase() ?? null;
  const environment = text(expected.environment)?.toLowerCase() ?? null;
  if (!domain) reasons.push('MISSING_DOMAIN');
  else if (!environment || domain !== environment) reasons.push('ENVIRONMENT_MISMATCH');

  if (!rawStatus) reasons.push('MISSING_STATUS');

  if (rawStatus === 'success') {
    if (!transactionId) reasons.push('MISSING_TRANSACTION_ID');
    const expectedCurrency = text(expected.currency)?.toUpperCase() ?? null;
    if (!currency) reasons.push('MISSING_CURRENCY');
    else if (currency !== expectedCurrency) reasons.push('CURRENCY_MISMATCH');
    if (amountMinor === null || expectedMinor === null) reasons.push('INVALID_AMOUNT');
    else if (currency === expectedCurrency && amountMinor < expectedMinor) reasons.push('UNDERPAID');
    else if (currency === expectedCurrency && expected.customerFeePolicy === PAYSTACK_LOCAL_CUSTOMER_FEE_POLICY) {
      const proof = provePaystackCustomerFee({ policy: expected.customerFeePolicy, currency: expectedCurrency, expectedNetMinor: expectedMinor, evidence: body });
      if (proof.outcome === 'PROVEN') customerFeeProof = proof;
      else {
        if (amountMinor > expectedMinor) reasons.push('OVERPAID');
        reasons.push('CUSTOMER_FEE_UNVERIFIED');
      }
    } else if (currency === expectedCurrency && amountMinor > expectedMinor) reasons.push('OVERPAID');

    const expectedSignature = text(expected.authorizationSignature);
    if (expectedSignature) {
      const signature = text(record(body.authorization)?.signature);
      if (!signature) reasons.push('MISSING_AUTHORIZATION_SIGNATURE');
      else if (signature !== expectedSignature) reasons.push('CUSTOMER_MISMATCH');
    }
    const expectedEmail = text(expected.customerEmail)?.toLowerCase();
    const customerEmail = text(record(body.customer)?.email)?.toLowerCase();
    if (
      expectedEmail &&
      customerEmail &&
      expectedEmail !== customerEmail &&
      !reasons.includes('CUSTOMER_MISMATCH')
    ) {
      reasons.push('CUSTOMER_MISMATCH');
    }
  }

  if (reasons.some((reason) => CONTRADICTION_REASONS.has(reason))) {
    return { outcome: 'DISCREPANCY', reasons, ...fields };
  }
  if (reasons.length > 0) return { outcome: 'INCOMPLETE', reasons, ...fields };
  if (rawStatus === 'success') return { outcome: 'CONFIRMED', reasons, ...fields, ...(customerFeeProof ? { customerFeeProof } : {}) };
  if (rawStatus === 'failed' || rawStatus === 'reversed') {
    return { outcome: 'FAILED', reasons, ...fields };
  }
  if (rawStatus === 'abandoned') return { outcome: 'CANCELLED', reasons, ...fields };
  return { outcome: 'PENDING', reasons, ...fields };
}

export function isKnownPendingPaystackStatus(status: string | null): boolean {
  return Boolean(status && PENDING_STATUSES.has(status));
}

export function evidenceAttemptStatus(
  outcome: PaystackEvidenceOutcome,
): 'PAID' | 'FAILED' | 'CANCELLED' | 'PROCESSING' {
  if (outcome === 'CONFIRMED') return 'PAID';
  if (outcome === 'FAILED') return 'FAILED';
  if (outcome === 'CANCELLED') return 'CANCELLED';
  return 'PROCESSING';
}

export function evidenceNeedsReview(outcome: PaystackEvidenceOutcome): boolean {
  return outcome === 'DISCREPANCY' || outcome === 'INCOMPLETE';
}
