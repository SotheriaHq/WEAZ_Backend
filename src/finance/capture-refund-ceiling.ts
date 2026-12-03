import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { toExactMinorUnits } from 'src/common/utils/money.util';

type RefundAggregateClient = {
  aggregate?: (args: any) => Promise<{ _sum?: { amount?: unknown } }>;
};

type CaptureCeilingTx = {
  standardOrderRefund?: RefundAggregateClient;
  customOrderQueueRefund?: RefundAggregateClient;
  lateCaptureRecovery?: {
    aggregate?: (args: any) => Promise<{ _sum?: { refundAmount?: unknown; captureAmount?: unknown } }>;
  };
};

const INACTIVE_REFUND_STATUSES = ['FAILED', 'CANCELLED', 'REJECTED'];

function extractLostChargebackMinor(
  snapshot: unknown,
  captureAmount: Prisma.Decimal | number | string,
  captureCurrency: string,
  settlementAmount?: Prisma.Decimal | number | string | null,
  settlementCurrency?: string | null,
): bigint {
  if (!snapshot || typeof snapshot !== 'object') {
    return 0n;
  }
  const record = snapshot as Record<string, any>;
  if (record.hasActivePaystackDispute === true) {
    throw new ConflictException('CAPTURE_HAS_ACTIVE_PROVIDER_DISPUTE');
  }
  if (record.hasLostPaystackChargeback !== true) {
    return 0n;
  }

  const disputes =
    record.paystackDisputes && typeof record.paystackDisputes === 'object'
      ? Object.values(record.paystackDisputes as Record<string, any>)
      : [];
  const capDec = new Prisma.Decimal(captureAmount);
  const settleDec =
    settlementAmount != null ? new Prisma.Decimal(settlementAmount) : capDec;
  const normalizedCapCur = captureCurrency.trim().toUpperCase();
  const normalizedSettleCur = String(settlementCurrency ?? normalizedCapCur)
    .trim()
    .toUpperCase();

  let lostInCaptureMajor = new Prisma.Decimal(0);
  for (const dispute of disputes) {
    if (String(dispute?.outcome ?? '').trim().toUpperCase() !== 'LOST') {
      continue;
    }
    const raw = dispute?.refundAmount ?? dispute?.amount ?? null;
    if (raw == null) {
      return toExactMinorUnits(capDec, normalizedCapCur, { allowZero: true });
    }
    const amt = new Prisma.Decimal(String(raw));
    if (!amt.isFinite() || amt.lte(0)) continue;
    if (normalizedSettleCur === normalizedCapCur || settleDec.lte(0)) {
      lostInCaptureMajor = lostInCaptureMajor.plus(amt);
    } else {
      lostInCaptureMajor = lostInCaptureMajor.plus(
        amt.times(capDec).dividedBy(settleDec),
      );
    }
  }

  if (lostInCaptureMajor.lte(0)) {
    return toExactMinorUnits(capDec, normalizedCapCur, { allowZero: true });
  }
  const bounded = Prisma.Decimal.min(capDec, lostInCaptureMajor);
  return toExactMinorUnits(bounded, normalizedCapCur, {
    allowZero: true,
    allowExcessPrecisionRound: true,
  });
}

/**
 * Authoritative shared capture refund ceiling across BOTH StandardOrderRefund and
 * CustomOrderQueueRefund under the caller's locked PaymentAttempt row.
 */
export async function assertSharedCaptureRefundCeiling(
  tx: CaptureCeilingTx,
  params: {
    paymentAttemptId: string;
    captureAmount: Prisma.Decimal | number | string;
    captureCurrency: string;
    captureSettlementAmount?: Prisma.Decimal | number | string | null;
    captureSettlementCurrency?: string | null;
    captureSnapshot?: unknown;
    newRefundAmount: Prisma.Decimal | number | string;
    newRefundCurrency: string;
    errorCode?: string;
  },
): Promise<void> {
  const captureCurrency = String(params.captureCurrency || '')
    .trim()
    .toUpperCase();
  const newCurrency = String(params.newRefundCurrency || '')
    .trim()
    .toUpperCase();
  if (!captureCurrency || captureCurrency !== newCurrency) {
    throw new ConflictException(params.errorCode ?? 'ORDER_REFUND_CURRENCY_REQUIRES_REVIEW');
  }

  const captureMinor = toExactMinorUnits(params.captureAmount, captureCurrency, {
    allowZero: false,
  });
  const requestedMinor = toExactMinorUnits(params.newRefundAmount, captureCurrency, {
    allowZero: false,
  });

  const [standardAgg, customAgg, lateRecoveryAgg] = await Promise.all([
    tx.standardOrderRefund?.aggregate
      ? tx.standardOrderRefund.aggregate({
          where: {
            paymentAttemptId: params.paymentAttemptId,
            status: { notIn: INACTIVE_REFUND_STATUSES },
          },
          _sum: { amount: true },
        })
      : Promise.resolve({ _sum: { amount: 0 } }),
    tx.customOrderQueueRefund?.aggregate
      ? tx.customOrderQueueRefund.aggregate({
          where: {
            paymentAttemptId: params.paymentAttemptId,
            status: { notIn: INACTIVE_REFUND_STATUSES },
          },
          _sum: { amount: true },
        })
      : Promise.resolve({ _sum: { amount: 0 } }),
    tx.lateCaptureRecovery?.aggregate
      ? tx.lateCaptureRecovery.aggregate({
          where: {
            paymentAttemptId: params.paymentAttemptId,
            status: {
              in: [
                'REFUND_PENDING',
                'REFUND_PROCESSING',
                'REFUNDED',
                'REFUND_AMBIGUOUS',
              ],
            },
          },
          _sum: { refundAmount: true },
        })
      : Promise.resolve({ _sum: { refundAmount: 0 } }),
  ]);

  const standardReservedMinor = toExactMinorUnits(
    (standardAgg?._sum?.amount as any) ?? 0,
    captureCurrency,
    { allowZero: true },
  );
  const customReservedMinor = toExactMinorUnits(
    (customAgg?._sum?.amount as any) ?? 0,
    captureCurrency,
    { allowZero: true },
  );
  const lateRecoveryReservedMinor = toExactMinorUnits(
    (lateRecoveryAgg?._sum?.refundAmount as any) ?? 0,
    captureCurrency,
    { allowZero: true },
  );
  const lostChargebackMinor = extractLostChargebackMinor(
    params.captureSnapshot,
    params.captureAmount,
    captureCurrency,
    params.captureSettlementAmount,
    params.captureSettlementCurrency,
  );

  if (
    standardReservedMinor +
      customReservedMinor +
      lateRecoveryReservedMinor +
      lostChargebackMinor +
      requestedMinor >
    captureMinor
  ) {
    throw new ConflictException(
      params.errorCode ?? 'ORDER_REFUND_EXCEEDS_CAPTURE',
    );
  }
}
