import { Prisma } from '@prisma/client';
import { toExactMinorUnits } from 'src/common/utils/money.util';

export type CaptureDisposition =
  | 'APPLIED'
  | 'LATE_LIABILITY'
  | 'EXCESS_REVIEW'
  | 'UNRESOLVED_REVIEW';

export type CaptureEvidenceAttempt = {
  id: string;
  reference: string;
  provider: string | null;
  providerMode?: string | null;
  paystackEnvironment?: string | null;
  paystackMerchantId?: string | null;
  amount: Prisma.Decimal | number | string;
  currency: string;
};

export function captureMinorUnits(
  amount: Prisma.Decimal | number | string | null | undefined,
  currency: string,
): bigint | null {
  if (amount === null || amount === undefined || amount === '') return null;
  try {
    return toExactMinorUnits(amount, currency, { allowZero: true });
  } catch {
    return null;
  }
}

export function paystackFeesMinor(data: unknown): number | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const raw = (data as Record<string, unknown>).fees;
  if (raw === null || raw === undefined || raw === '') return null;
  const fees = Number(raw);
  return Number.isSafeInteger(fees) && fees >= 0 ? fees : null;
}

export function providerFeeToPost(input: {
  provider: string | null | undefined;
  feesMinor: unknown;
  captureAmount: Prisma.Decimal | number | string | null | undefined;
  captureCurrency: string | null | undefined;
}): { feeMinor: bigint; currency: string } | null {
  if (String(input.provider ?? '').toUpperCase() !== 'PAYSTACK') return null;
  const fee = Number(input.feesMinor);
  if (!Number.isSafeInteger(fee) || fee <= 0) return null;
  const currency = String(input.captureCurrency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  const captureMinor = captureMinorUnits(input.captureAmount, currency);
  if (captureMinor === null || BigInt(fee) >= captureMinor) return null;
  return { feeMinor: BigInt(fee), currency };
}

export function classifyAdditionalCapture(input: {
  attemptStatus: string;
  alreadyLateCaptured: boolean;
  settledTransactionId: string | null | undefined;
  incomingTransactionId: string | null | undefined;
}): CaptureDisposition {
  const incoming = String(input.incomingTransactionId ?? '').trim();
  const settled = String(input.settledTransactionId ?? '').trim();
  const settledAlready =
    input.attemptStatus === 'PAID' || input.alreadyLateCaptured;
  if (!settledAlready) return 'LATE_LIABILITY';
  if (!incoming) return 'UNRESOLVED_REVIEW';
  if (!settled) return 'UNRESOLVED_REVIEW';
  if (incoming === settled) {
    return input.attemptStatus === 'PAID' ? 'APPLIED' : 'LATE_LIABILITY';
  }
  return 'EXCESS_REVIEW';
}

export function captureEvidenceIdentity(
  attempt: Pick<CaptureEvidenceAttempt, 'provider' | 'providerMode' | 'paystackEnvironment'>,
  providerTransactionId: string | null | undefined,
): { provider: string; environment: string; providerTransactionId: string } | null {
  const transactionId = String(providerTransactionId ?? '').trim();
  if (!transactionId) return null;
  return {
    provider: String(attempt.provider || 'UNKNOWN').trim().toUpperCase().slice(0, 20),
    environment: String(
      attempt.paystackEnvironment || attempt.providerMode || 'unknown',
    ).slice(0, 10),
    providerTransactionId: transactionId.slice(0, 64),
  };
}

export async function registerCaptureEvidence(
  tx: Pick<Prisma.TransactionClient, 'paymentCaptureEvidence'>,
  input: {
    attempt: CaptureEvidenceAttempt;
    providerTransactionId: string | null | undefined;
    amount: Prisma.Decimal | number | string | null | undefined;
    currency: string | null | undefined;
    disposition: CaptureDisposition;
    source: string;
  },
): Promise<boolean> {
  const identity = captureEvidenceIdentity(input.attempt, input.providerTransactionId);
  if (!identity || !tx.paymentCaptureEvidence?.createMany) return false;
  const currency = String(input.currency || input.attempt.currency || '')
    .trim()
    .toUpperCase();
  const amountMinor =
    captureMinorUnits(input.amount, currency) ??
    captureMinorUnits(input.attempt.amount, currency);
  if (!currency || amountMinor === null) return false;
  const created = await tx.paymentCaptureEvidence.createMany({
    data: [
      {
        paymentAttemptId: input.attempt.id,
        provider: identity.provider,
        environment: identity.environment,
        paystackMerchantId: input.attempt.paystackMerchantId
          ? String(input.attempt.paystackMerchantId).slice(0, 64)
          : null,
        providerTransactionId: identity.providerTransactionId,
        reference: String(input.attempt.reference).slice(0, 120),
        currency: currency.slice(0, 3),
        amountMinor,
        disposition: input.disposition,
        discoverySource: String(input.source || 'unknown').slice(0, 40),
      },
    ],
    skipDuplicates: true,
  });
  return created.count > 0;
}
