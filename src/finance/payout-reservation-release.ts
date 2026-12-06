import {
  CustomOrderLedgerAllocationStatus,
  PayoutStatus,
  Prisma,
} from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { originatingPaystackSecret } from 'src/common/utils/paystack-secret';
import { minorUnitsEqual } from 'src/common/utils/money.util';
import type { LedgerService } from 'src/finance/ledger.service';

export const TERMINAL_FAILURE_PROVIDER_STATUSES = new Set([
  'FAILED',
  'FAILURE',
  'ABANDONED',
  'REJECTED',
  'BLOCKED',
]);

export const NON_RETRIABLE_PROVIDER_FAILURE_STATUSES = new Set([
  'ABANDONED',
  'REJECTED',
  'BLOCKED',
]);

export type PaystackTransferReleaseVerificationResult =
  | {
      outcome: 'NEVER_SUBMITTED';
      providerStatus: null;
      providerPayload: null;
    }
  | {
      outcome: 'CONFIRMED_FAILED';
      providerStatus: string;
      providerPayload: Record<string, any> | null;
    }
  | {
      outcome: 'CONFIRMED_SUCCESS';
      providerStatus: 'SUCCESS';
      providerPayload: Record<string, any>;
    }
  | {
      outcome: 'CONFIRMED_REVERSED';
      providerStatus: string;
      providerPayload: Record<string, any>;
    }
  | {
      outcome: 'MISMATCH';
      reason: string;
      providerStatus: string | null;
      providerPayload: Record<string, any>;
    }
  | {
      outcome: 'AMBIGUOUS';
      reason: string;
      providerStatus: string | null;
      providerPayload: null;
    };

function normalizeStatus(value: unknown): string | null {
  const normalized = String(value ?? '')
    .trim()
    .toUpperCase();
  return normalized || null;
}

function extractRef(payload: Record<string, any>): string | null {
  const v =
    payload?.reference ??
    payload?.transfer_reference ??
    payload?.data?.reference ??
    null;
  return v != null ? String(v).trim() || null : null;
}

function extractCode(payload: Record<string, any>): string | null {
  const v = payload?.transfer_code ?? payload?.data?.transfer_code ?? null;
  return v != null ? String(v).trim() || null : null;
}

function extractRecipientCode(payload: Record<string, any>): string | null {
  const v =
    payload?.recipient?.recipient_code ??
    payload?.recipient_code ??
    (typeof payload?.recipient === 'string' ? payload.recipient : null) ??
    null;
  return v != null ? String(v).trim() || null : null;
}

export function doesPaystackTransferPayloadMatchPayout(
  payout: {
    amount: Prisma.Decimal | number | string;
    currency: string;
    providerTransferReference?: string | null;
    providerTransferCode?: string | null;
    providerRecipientCode?: string | null;
  },
  payload: Record<string, any>,
): { matches: boolean; reason?: string } {
  const ref = extractRef(payload);
  const code = extractCode(payload);
  if (!ref && !code) {
    return { matches: false, reason: 'Missing provider transfer reference and code' };
  }
  if (
    ref &&
    payout.providerTransferReference &&
    ref !== payout.providerTransferReference
  ) {
    return { matches: false, reason: 'Provider transfer reference mismatch' };
  }
  if (
    code &&
    payout.providerTransferCode &&
    code !== payout.providerTransferCode
  ) {
    return { matches: false, reason: 'Provider transfer code mismatch' };
  }

  const expectedMinor = new Prisma.Decimal(payout.amount ?? 0).times(100);
  const returnedMinor = Number(payload?.amount);
  if (!Number.isSafeInteger(returnedMinor) || !expectedMinor.equals(returnedMinor)) {
    return { matches: false, reason: 'Provider transfer amount mismatch' };
  }

  const payoutCurrency = String(payout.currency ?? 'NGN')
    .trim()
    .toUpperCase();
  const payloadCurrency = String(payload?.currency ?? '')
    .trim()
    .toUpperCase();
  if (!payloadCurrency || payloadCurrency !== payoutCurrency) {
    return { matches: false, reason: 'Provider transfer currency mismatch' };
  }

  const recipientCode = extractRecipientCode(payload);
  if (
    recipientCode &&
    payout.providerRecipientCode &&
    recipientCode !== payout.providerRecipientCode
  ) {
    return { matches: false, reason: 'Provider transfer recipient mismatch' };
  }

  return { matches: true };
}

/**
 * Authoritatively verifies Paystack transfer status via GET /transfer/* BEFORE
 * releasing reserved brand earnings. Must be invoked outside any DB transaction.
 */
export async function verifyPaystackTransferForRelease(payout: {
  amount: Prisma.Decimal | number | string;
  currency: string;
  providerTransferInitiatedAt?: Date | string | null;
  providerTransferCode?: string | null;
  providerTransferReference?: string | null;
  providerRecipientCode?: string | null;
  providerTransferStatus?: string | null;
  paystackMerchantId?: string | null;
  paystackEnvironment?: string | null;
}): Promise<PaystackTransferReleaseVerificationResult> {
  const code = String(payout.providerTransferCode ?? '').trim();
  const reference = String(payout.providerTransferReference ?? '').trim();
  const initiated = Boolean(payout.providerTransferInitiatedAt);

  if (!initiated && !code && !reference) {
    return {
      outcome: 'NEVER_SUBMITTED',
      providerStatus: null,
      providerPayload: null,
    };
  }

  // Only the merchant that sent the transfer can say it never existed. Another
  // merchant's "not found" must never release the reservation (double payout).
  let secret: string;
  try {
    secret = originatingPaystackSecret(payout.paystackMerchantId, payout.paystackEnvironment);
  } catch {
    secret = '';
  }
  if (!secret) {
    return {
      outcome: 'AMBIGUOUS',
      reason: 'Transfer origin requires reconciliation before its reservation can be released',
      providerStatus: null,
      providerPayload: null,
    };
  }

  const path = code
    ? `/transfer/${encodeURIComponent(code)}`
    : reference
      ? `/transfer/verify/${encodeURIComponent(reference)}`
      : null;

  if (!path) {
    return {
      outcome: 'AMBIGUOUS',
      reason: 'Payout lacks a transfer code or reference to query Paystack',
      providerStatus: null,
      providerPayload: null,
    };
  }

  let response: Response;
  try {
    response = await fetch(`https://api.paystack.co${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: 'application/json',
      },
    });
  } catch (error) {
    return {
      outcome: 'AMBIGUOUS',
      reason: `Paystack verification request failed: ${error instanceof Error ? error.message : String(error)}`,
      providerStatus: null,
      providerPayload: null,
    };
  }

  let body: Record<string, any> | null = null;
  try {
    body = (await response.json()) as Record<string, any>;
  } catch {
    body = null;
  }

  const localStatus = normalizeStatus(payout.providerTransferStatus);
  const notFound =
    response.status === 404 ||
    (body?.status === false &&
      String(body?.message ?? '')
        .toLowerCase()
        .includes('not found'));
  if (
    notFound &&
    !code &&
    localStatus &&
    TERMINAL_FAILURE_PROVIDER_STATUSES.has(localStatus)
  ) {
    return {
      outcome: 'CONFIRMED_FAILED',
      providerStatus: localStatus,
      providerPayload: null,
    };
  }

  const data = body?.data && typeof body.data === 'object' ? body.data : null;
  if (!response.ok || body?.status === false || !data) {
    return {
      outcome: 'AMBIGUOUS',
      reason: String(
        body?.message ||
          `Paystack returned HTTP ${response.status} during transfer verification`,
      ),
      providerStatus: null,
      providerPayload: null,
    };
  }

  const parity = doesPaystackTransferPayloadMatchPayout(payout, data);
  const remoteStatus = normalizeStatus(data.status);
  if (!parity.matches) {
    return {
      outcome: 'MISMATCH',
      reason: parity.reason || 'Provider transfer details do not match payout',
      providerStatus: remoteStatus,
      providerPayload: data,
    };
  }

  if (remoteStatus === 'SUCCESS') {
    return {
      outcome: 'CONFIRMED_SUCCESS',
      providerStatus: 'SUCCESS',
      providerPayload: data,
    };
  }

  if (remoteStatus && TERMINAL_FAILURE_PROVIDER_STATUSES.has(remoteStatus)) {
    return {
      outcome: 'CONFIRMED_FAILED',
      providerStatus: remoteStatus,
      providerPayload: data,
    };
  }

  if (remoteStatus === 'REVERSED' || remoteStatus === 'REVERSAL') {
    return {
      outcome: 'CONFIRMED_REVERSED',
      providerStatus: remoteStatus,
      providerPayload: data,
    };
  }

  return {
    outcome: 'AMBIGUOUS',
    reason: `Provider transfer status "${remoteStatus ?? 'UNKNOWN'}" is not a confirmed terminal failure`,
    providerStatus: remoteStatus,
    providerPayload: null,
  };
}

export async function sumReservedPayoutSourceAmount(
  tx: any,
  payoutId: string,
): Promise<{
  totalAmount: number;
  customCount: number;
  standardCount: number;
}> {
  const [customAgg, standardAgg] = await Promise.all([
    tx.customOrderLedgerAllocation?.aggregate
      ? tx.customOrderLedgerAllocation.aggregate({
          where: {
            payoutId,
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
            paidOutAt: null,
          },
          _sum: { netBrandAmount: true },
          _count: { id: true },
        })
      : Promise.resolve({ _sum: { netBrandAmount: 0 }, _count: { id: 0 } }),
    tx.payoutLedgerSourceAllocation?.aggregate
      ? tx.payoutLedgerSourceAllocation.aggregate({
          where: { payoutId },
          _sum: { amount: true },
          _count: { id: true },
        })
      : Promise.resolve({ _sum: { amount: 0 }, _count: { id: 0 } }),
  ]);

  const totalDecimal = new Prisma.Decimal(
    customAgg?._sum?.netBrandAmount ?? 0,
  ).plus(new Prisma.Decimal(standardAgg?._sum?.amount ?? 0));

  return {
    totalAmount: totalDecimal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
    customCount: Number(customAgg?._count?.id ?? 0),
    standardCount: Number(standardAgg?._count?.id ?? 0),
  };
}

/**
 * Unlock un-disbursed custom-order and standard-order source allocations
 * reserved on a payout row when that payout transitions to REJECTED.
 */
export async function releasePayoutSourceReservations(
  tx: any,
  payoutId: string,
): Promise<void> {
  await tx.customOrderLedgerAllocation?.updateMany?.({
    where: {
      payoutId,
      status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
      paidOutAt: null,
    },
    data: {
      payoutId: null,
    },
  });

  // PayoutLedgerSourceAllocation.payoutId is non-nullable (String @db.Uuid), so
  // releasing a REJECTED payout deletes those reservation rows rather than setting null.
  await tx.payoutLedgerSourceAllocation?.deleteMany?.({
    where: {
      payoutId,
    },
  });
}

/**
 * Reconcile a confirmed external Paystack transfer success when the internal
 * payout row was already REJECTED (or lacked intact backing reservations).
 * Moves the payout into RECONCILIATION_REVIEW (subtracted by loadBrandPosition)
 * and idempotently records the balanced PAYOUT_DISBURSED ledger entry + CRITICAL alert.
 */
export async function reconcileLateSuccessAfterReleaseInTx(
  tx: any,
  params: {
    payout: any;
    providerPayload: Record<string, any>;
    source: string;
    providerEventType?: string | null;
    correlationId?: string | null;
    ledgerService?: Pick<LedgerService, 'postPayoutDisbursed'> | null;
    onAlert?: (details: Record<string, unknown>) => void;
  },
) {
  const { payout, providerPayload } = params;
  const now = new Date();
  const correlationId = params.correlationId ?? `payout-reconcile-${payout.id}`;

  const existingLateEvent = await tx.payoutEvent?.findFirst?.({
    where: {
      payoutId: payout.id,
      type: 'LATE_SUCCESS_AFTER_REJECTION',
    },
    select: { id: true },
  });

  if (
    payout.status === PayoutStatus.RECONCILIATION_REVIEW &&
    existingLateEvent
  ) {
    await tx.payoutEvent?.create?.({
      data: {
        id: uuidv4(),
        payoutId: payout.id,
        type: 'STALE_TRANSFER_RESPONSE',
        source: params.source,
        correlationId,
        providerEventType: params.providerEventType ?? 'transfer.success',
        processedAt: now,
        payload: {
          reason: 'DUPLICATE_LATE_SUCCESS_ALREADY_RECONCILED',
          transferStatus: providerPayload?.status ?? 'success',
        },
      },
    });
    return payout;
  }

  const updated = await tx.payout.update({
    where: { id: payout.id },
    data: {
      status: PayoutStatus.RECONCILIATION_REVIEW,
      statusReason:
        'Delayed Paystack transfer.success detected after reservation release. Held in reconciliation review.',
      failureReason: null,
      provider: 'PAYSTACK',
      providerTransferCode:
        extractCode(providerPayload) ?? payout.providerTransferCode ?? null,
      providerTransferReference:
        extractRef(providerPayload) ?? payout.providerTransferReference ?? null,
      providerRecipientCode:
        extractRecipientCode(providerPayload) ??
        payout.providerRecipientCode ??
        null,
      providerTransferStatus: 'SUCCESS',
      providerTransferPayload: providerPayload,
      providerTransferInitiatedAt: payout.providerTransferInitiatedAt ?? now,
      providerTransferFinalizedAt: payout.providerTransferFinalizedAt ?? now,
      transferLeaseToken: null,
      transferLockedAt: null,
      paidAt: null,
    },
  });

  const payoutCurrency = String(updated.currency || 'NGN')
    .trim()
    .toUpperCase();
  const payoutAmount = new Prisma.Decimal(updated.amount ?? 0);
  if (
    params.ledgerService?.postPayoutDisbursed &&
    minorUnitsEqual(payoutAmount, updated.amount ?? 0, payoutCurrency)
  ) {
    await params.ledgerService.postPayoutDisbursed(tx, {
      id: updated.id,
      brandId: updated.brandId,
      amount: payoutAmount,
      currency: payoutCurrency,
    });
  }

  await tx.payoutEvent?.create?.({
    data: {
      id: uuidv4(),
      payoutId: updated.id,
      type: 'LATE_SUCCESS_AFTER_REJECTION',
      source: params.source,
      correlationId,
      providerEventType: params.providerEventType ?? 'transfer.success',
      providerEventReceivedAt: params.source === 'provider-webhook' ? now : null,
      processedAt: now,
      payload: {
        previousStatus: payout.status,
        resultingStatus: PayoutStatus.RECONCILIATION_REVIEW,
        amount: payoutAmount.toFixed(2),
        currency: payoutCurrency,
        providerTransferReference: updated.providerTransferReference ?? null,
        providerTransferCode: updated.providerTransferCode ?? null,
        providerPayload,
      },
    },
  });

  await tx.operationalAlert?.upsert?.({
    where: { dedupeKey: `late-payout-success:${updated.id}` },
    create: {
      category: 'PAYMENT',
      severity: 'CRITICAL',
      event: 'LATE_SUCCESS_AFTER_REJECTION',
      title: `Delayed Paystack transfer success after rejection (${updated.id})`,
      message: `Paystack confirmed transfer.success (${payoutCurrency} ${payoutAmount.toFixed(2)}) for previously rejected payout ${updated.id}. Payout moved to RECONCILIATION_REVIEW and ledger recovery recorded.`,
      entityType: 'Payout',
      entityId: updated.id,
      correlationId,
      dedupeKey: `late-payout-success:${updated.id}`,
      metadata: {
        brandId: updated.brandId,
        previousStatus: payout.status,
        amount: payoutAmount.toFixed(2),
        currency: payoutCurrency,
        providerTransferReference: updated.providerTransferReference ?? null,
        providerTransferCode: updated.providerTransferCode ?? null,
      },
    },
    update: {
      severity: 'CRITICAL',
      lastSeenAt: now,
      occurrenceCount: { increment: 1 },
      correlationId,
    },
  });

  params.onAlert?.({
    payoutId: updated.id,
    brandId: updated.brandId,
    previousStatus: payout.status,
    amount: payoutAmount.toFixed(2),
    currency: payoutCurrency,
    correlationId,
  });

  return updated;
}
