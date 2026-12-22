import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AdminAuditAction,
  LateCaptureRecoveryStatus,
  LateCaptureResolutionType,
  Prisma,
} from '@prisma/client';
import { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { lockPaymentAttempt } from 'src/payment/payment-attempt-query';
import { buyerPaymentStatusNotice } from 'src/payment/payment-status-notice';
import { NotificationsService } from 'src/notifications/notifications.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { assertSharedCaptureRefundCeiling } from './capture-refund-ceiling';
import { LedgerService } from './ledger.service';
import {
  ProviderRefund,
  RefundCapture,
  RefundProviderClient,
  RefundProviderError,
  RefundTarget,
} from './refund-provider.client';

type RefundCaptureOrigin = {
  provider: string;
  paystackMerchantId: string | null;
  paystackEnvironment: string | null;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_CODE = /^[A-Z]{3}$/;
const LEASE_TTL_MS = 3 * 60 * 1000;
const MAX_BATCH = 20;

export type LateCaptureCustomerNotice = {
  gatewayResponse: string;
  failureMessage: string;
  requiresAction: boolean;
  recoveryState: string;
};

export function toSnapshotRecoveryState(
  status: LateCaptureRecoveryStatus | string | null | undefined,
): string {
  switch (String(status ?? '').toUpperCase()) {
    case 'DETECTED':
      return 'PENDING_RECOVERY_REVIEW';
    case 'REFUND_PENDING':
      return 'REFUND_PENDING';
    case 'REFUND_PROCESSING':
      return 'REFUND_PROCESSING';
    case 'REFUND_FAILED':
      return 'REFUND_FAILED';
    case 'REFUND_AMBIGUOUS':
      return 'REFUND_AMBIGUOUS';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'RECONCILED_PAID':
      return 'RECONCILED_PAID';
    default:
      return 'PENDING_RECOVERY_REVIEW';
  }
}

export function resolveLateCaptureCustomerNotice(
  snapshot: Record<string, any> | null | undefined,
  recoveryStatus?: LateCaptureRecoveryStatus | string | null,
  subjectLabel = 'checkout',
): LateCaptureCustomerNotice | null {
  const effectiveState = recoveryStatus
    ? toSnapshotRecoveryState(recoveryStatus)
    : String(snapshot?.lateCaptureRecoveryState ?? '').trim();
  const flagged = Boolean(
    snapshot?.requiresRefundOrManualReconciliation ||
      snapshot?.lateProviderCaptureDetectedAt ||
      effectiveState,
  );
  if (!flagged) {
    return null;
  }

  switch (effectiveState) {
    case 'REFUNDED':
      return {
        recoveryState: 'REFUNDED',
        requiresAction: false,
        gatewayResponse:
          `Late payment captured by the provider after this ${subjectLabel} closed has been refunded.`,
        failureMessage:
          'Late payment refunded by the payment provider; bank credit timing depends on your card issuer.',
      };
    case 'REFUND_PENDING':
    case 'REFUND_PROCESSING':
      return {
        recoveryState: effectiveState,
        requiresAction: true,
        gatewayResponse:
          `Late payment captured after this ${subjectLabel} closed is being refunded by the payment provider.`,
        failureMessage:
          'Refund submitted for late payment capture; bank credit timing depends on your card issuer.',
      };
    case 'RECONCILED_PAID':
      return {
        recoveryState: 'RECONCILED_PAID',
        requiresAction: false,
        gatewayResponse: 'Payment verified and reconciled successfully.',
        failureMessage: '',
      };
    default:
      return {
        recoveryState: effectiveState || 'PENDING_RECOVERY_REVIEW',
        requiresAction: true,
        gatewayResponse:
          `Payment was captured by the provider after this ${subjectLabel} closed. Fulfillment did not run; refund or reconciliation is queued.`,
        failureMessage:
          `Payment received after ${subjectLabel} closed; support recovery is queued.`,
      };
  }
}

type ClaimedRefundWork = {
  recoveryId: string;
  paymentAttemptId: string;
  paymentReference: string;
  leaseToken: string;
  actorId: string | null;
  reason: string;
  capture: RefundCapture;
  target: RefundTarget;
  existingProviderRefundId: string | null;
  isAmbiguousRetry: boolean;
};

@Injectable()
export class LateCaptureRecoveryService {
  private readonly logger = new Logger(LateCaptureRecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: LedgerService,
    @Optional()
    private readonly provider: RefundProviderClient = new RefundProviderClient(),
    @Optional()
    private readonly notifications?: NotificationsService,
  ) {}

  private asObject(value: unknown): Record<string, any> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, any>;
    }
    return {};
  }

  private isNonClobberableStatus(status: LateCaptureRecoveryStatus | string) {
    return [
      'REFUND_PENDING',
      'REFUND_PROCESSING',
      'REFUNDED',
      'REFUND_AMBIGUOUS',
      'RECONCILED_PAID',
    ].includes(String(status ?? '').toUpperCase());
  }

  private refundNote(recoveryId: string): string {
    return `ARU late-capture refund ${recoveryId}`;
  }

  async recordConfirmedLateCapture(
    tx: Prisma.TransactionClient,
    params: {
      attempt: {
        id: string;
        reference: string;
        buyerId: string | null;
        provider: string;
        providerMode: string;
        providerTransactionId: string | null;
        amount: Prisma.Decimal | number | string;
        currency: string;
      };
      payloadAmount: number | null;
      payloadCurrency: string | null;
      providerTransactionId: string | null;
      providerEventKey: string;
      disposition: string;
      discoverySource: string;
    },
  ) {
    const txAny = tx as any;
    if (!txAny.lateCaptureRecovery?.findUnique || !txAny.lateCaptureRecovery?.create) {
      return null;
    }

    const currency = String(
      params.payloadCurrency || params.attempt.currency || 'NGN',
    )
      .trim()
      .toUpperCase();
    const numericAmount = Number(
      params.payloadAmount ?? params.attempt.amount ?? 0,
    );
    const captureDecimal = new Prisma.Decimal(
      Number.isFinite(numericAmount) && numericAmount > 0
        ? numericAmount
        : Number(params.attempt.amount ?? 0),
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

    let recovery = await txAny.lateCaptureRecovery.findUnique({
      where: { paymentAttemptId: params.attempt.id },
    });

    if (!recovery) {
      recovery = await txAny.lateCaptureRecovery.create({
        data: {
          id: randomUUID(),
          paymentAttemptId: params.attempt.id,
          paymentReference: params.attempt.reference,
          buyerId: params.attempt.buyerId ?? null,
          provider: String(params.attempt.provider || 'PAYSTACK')
            .trim()
            .toUpperCase(),
          providerMode: String(params.attempt.providerMode || 'live')
            .trim()
            .toLowerCase(),
          providerTransactionId:
            params.providerTransactionId ??
            params.attempt.providerTransactionId ??
            null,
          providerEventKey: params.providerEventKey,
          captureAmount: captureDecimal,
          captureCurrency: currency,
          disposition: params.disposition,
          discoverySource: params.discoverySource,
          status: LateCaptureRecoveryStatus.DETECTED,
          detectedAt: new Date(),
        },
      });
    } else if (!this.isNonClobberableStatus(recovery.status)) {
      recovery = await txAny.lateCaptureRecovery.update({
        where: { id: recovery.id },
        data: {
          providerTransactionId:
            params.providerTransactionId ??
            recovery.providerTransactionId ??
            params.attempt.providerTransactionId,
          providerEventKey: recovery.providerEventKey ?? params.providerEventKey,
          disposition: params.disposition,
          discoverySource: recovery.discoverySource || params.discoverySource,
        },
      });
    }

    if (
      !recovery.unappliedLedgerTxId &&
      captureDecimal.greaterThan(0) &&
      CURRENCY_CODE.test(currency)
    ) {
      const ledgerTx = await this.ledgerService.postLateCaptureUnappliedReceived(
        tx,
        {
          recoveryId: recovery.id,
          paymentAttemptId: params.attempt.id,
          paymentReference: params.attempt.reference,
          totalAmount: captureDecimal,
          currency,
          metadata: {
            discoverySource: params.discoverySource,
            disposition: params.disposition,
            providerTransactionId:
              params.providerTransactionId ??
              params.attempt.providerTransactionId ??
              null,
          },
        },
      );
      if (ledgerTx?.id) {
        recovery = await txAny.lateCaptureRecovery.update({
          where: { id: recovery.id },
          data: { unappliedLedgerTxId: ledgerTx.id },
        });
      }
    }

    return recovery;
  }

  async listRecoveries(params?: {
    status?: string;
    gateway?: string;
    q?: string;
    take?: number;
  }) {
    const take = Math.min(Math.max(Number(params?.take ?? 50) || 50, 1), 100);
    const status = String(params?.status ?? '').trim().toUpperCase();
    const gateway = String(params?.gateway ?? '').trim().toUpperCase();
    const q = String(params?.q ?? '').trim();

    return (this.prisma as any).lateCaptureRecovery.findMany({
      where: {
        ...(status && status !== 'ALL' ? { status } : {}),
        ...(gateway && gateway !== 'ALL' ? { provider: gateway } : {}),
        ...(q
          ? {
              OR: [
                { paymentReference: { contains: q, mode: 'insensitive' } },
                { providerRefundId: { contains: q, mode: 'insensitive' } },
                { providerTransactionId: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }],
      take,
      include: {
        paymentAttempt: {
          select: {
            id: true,
            reference: true,
            status: true,
            subjectType: true,
            checkoutSessionId: true,
            checkoutIntentId: true,
            customOrderId: true,
            orderIds: true,
            buyerId: true,
            amount: true,
            currency: true,
            expiresAt: true,
          },
        },
      },
    });
  }

  async getRecovery(idOrReference: string) {
    const trimmed = String(idOrReference ?? '').trim();
    const isUuid = UUID_PATTERN.test(trimmed);
    const recovery = await (this.prisma as any).lateCaptureRecovery.findFirst({
      where: {
        OR: [
          ...(isUuid
            ? [{ id: trimmed }, { paymentAttemptId: trimmed }]
            : []),
          { paymentReference: trimmed },
        ],
      },
      include: {
        paymentAttempt: true,
      },
    });
    if (!recovery) {
      throw new NotFoundException('Late-capture recovery record not found');
    }
    return recovery;
  }

  async initiateRefund(
    idOrReference: string,
    actorId: string,
    req?: Request,
    dto?: { reason?: string; expectedReference?: string },
  ) {
    const reason = String(dto?.reason ?? '').trim().slice(0, 500) ||
      'Customer refund for late provider capture after terminal checkout';

    const claimed = await withSecurityTransaction(
      this.prisma,
      async (tx): Promise<ClaimedRefundWork> => {
        const { recovery, attempt } = await this.loadAndLockTarget(
          tx,
          idOrReference,
          dto?.expectedReference,
        );

        if (attempt.status === 'PAID') {
          throw new ConflictException('LATE_CAPTURE_ALREADY_APPLIED_AS_PAID');
        }
        if (
          recovery.status !== LateCaptureRecoveryStatus.DETECTED &&
          recovery.status !== LateCaptureRecoveryStatus.REFUND_FAILED
        ) {
          throw new ConflictException(
            `LATE_CAPTURE_REFUND_BLOCKED_IN_STATE_${recovery.status}`,
          );
        }

        const snapshot = this.asObject(attempt.responseSnapshot);
        if (snapshot.hasActivePaystackDispute === true) {
          throw new ConflictException('CAPTURE_HAS_ACTIVE_PROVIDER_DISPUTE');
        }
        if (snapshot.hasLostPaystackChargeback === true) {
          throw new ConflictException('CAPTURE_HAS_LOST_CHARGEBACK');
        }

        const ensured = await this.ensureUnappliedLedgerPostedInTx(
          tx,
          recovery,
          attempt,
        );

        const captureAmount = new Prisma.Decimal(ensured.captureAmount);
        const captureCurrency = String(
          ensured.captureCurrency || attempt.currency || 'NGN',
        )
          .trim()
          .toUpperCase();

        await assertSharedCaptureRefundCeiling(tx as any, {
          paymentAttemptId: attempt.id,
          captureAmount,
          captureCurrency,
          captureSettlementAmount: attempt.settlementAmount,
          captureSettlementCurrency: attempt.settlementCurrency,
          captureSnapshot: attempt.responseSnapshot,
          newRefundAmount: captureAmount,
          newRefundCurrency: captureCurrency,
          errorCode: 'LATE_CAPTURE_REFUND_EXCEEDS_CAPTURE',
        });

        const leaseToken = randomUUID();
        const now = new Date();
        await (tx as any).lateCaptureRecovery.update({
          where: { id: ensured.id },
          data: {
            status: LateCaptureRecoveryStatus.REFUND_PENDING,
            refundLeaseToken: leaseToken,
            refundLockedAt: now,
            refundAttempts: { increment: 1 },
            refundAmount: captureAmount,
            refundCurrency: captureCurrency,
            resolutionNote: reason,
            lastError: null,
          },
        });

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              lateCaptureRecoveryState: 'REFUND_PENDING',
              requiresRefundOrManualReconciliation: true,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'LATE_CAPTURE_REFUND_REQUESTED',
            source: 'admin-finance',
            correlationId: attempt.correlationId ?? `late-refund-${ensured.id}`,
            payload: {
              recoveryId: ensured.id,
              amount: captureAmount.toFixed(2),
              currency: captureCurrency,
              actorId,
              reason,
            } as Prisma.InputJsonValue,
          },
        });

        return {
          recoveryId: ensured.id,
          paymentAttemptId: attempt.id,
          paymentReference: attempt.reference,
          leaseToken,
          actorId,
          reason,
          capture: {
            reference: attempt.reference,
            provider: attempt.provider,
            paystackMerchantId: attempt.paystackMerchantId,
            paystackEnvironment: attempt.paystackEnvironment,
            providerMode: ensured.providerMode,
            sandboxSubjectId: attempt.buyerId ?? null,
            providerTransactionId:
              ensured.providerTransactionId ?? attempt.providerTransactionId,
            amount: captureAmount,
            currency: captureCurrency,
            settlementAmount: attempt.settlementAmount
              ? new Prisma.Decimal(attempt.settlementAmount)
              : null,
            settlementCurrency: attempt.settlementCurrency ?? null,
          },
          target: {
            amount: captureAmount,
            currency: captureCurrency,
          },
          existingProviderRefundId: null,
          isAmbiguousRetry: false,
        };
      },
    );

    await this.executeClaimedRefund(claimed, req);
    return this.getRecovery(claimed.recoveryId);
  }

  async pollRefund(
    idOrReference: string,
    actorId?: string | null,
    req?: Request,
  ) {
    const claimed = await withSecurityTransaction(
      this.prisma,
      async (tx): Promise<ClaimedRefundWork> => {
        const { recovery, attempt } = await this.loadAndLockTarget(
          tx,
          idOrReference,
        );

        if (
          recovery.status !== LateCaptureRecoveryStatus.REFUND_PROCESSING &&
          recovery.status !== LateCaptureRecoveryStatus.REFUND_AMBIGUOUS &&
          recovery.status !== LateCaptureRecoveryStatus.REFUND_PENDING
        ) {
          throw new ConflictException(
            `LATE_CAPTURE_POLL_NOT_APPLICABLE_IN_STATE_${recovery.status}`,
          );
        }

        if (
          recovery.status === LateCaptureRecoveryStatus.REFUND_PENDING &&
          recovery.refundLockedAt &&
          Date.now() - new Date(recovery.refundLockedAt).getTime() < LEASE_TTL_MS
        ) {
          throw new ConflictException(
            'LATE_CAPTURE_REFUND_SUBMISSION_IN_FLIGHT',
          );
        }

        const leaseToken = randomUUID();
        const now = new Date();
        await (tx as any).lateCaptureRecovery.update({
          where: { id: recovery.id },
          data: {
            refundLeaseToken: leaseToken,
            refundLockedAt: now,
          },
        });

        const captureAmount = new Prisma.Decimal(recovery.captureAmount);
        const captureCurrency = String(
          recovery.captureCurrency || attempt.currency || 'NGN',
        )
          .trim()
          .toUpperCase();

        return {
          recoveryId: recovery.id,
          paymentAttemptId: attempt.id,
          paymentReference: attempt.reference,
          leaseToken,
          actorId: actorId ?? null,
          reason:
            recovery.resolutionNote ??
            'Late payment refund status verification',
          capture: {
            reference: attempt.reference,
            provider: attempt.provider,
            paystackMerchantId: attempt.paystackMerchantId,
            paystackEnvironment: attempt.paystackEnvironment,
            providerMode: recovery.providerMode,
            sandboxSubjectId: attempt.buyerId ?? null,
            providerTransactionId:
              recovery.providerTransactionId ?? attempt.providerTransactionId,
            amount: captureAmount,
            currency: captureCurrency,
            settlementAmount: attempt.settlementAmount
              ? new Prisma.Decimal(attempt.settlementAmount)
              : null,
            settlementCurrency: attempt.settlementCurrency ?? null,
          },
          target: {
            amount: new Prisma.Decimal(recovery.refundAmount ?? captureAmount),
            currency: String(recovery.refundCurrency || captureCurrency),
          },
          existingProviderRefundId: recovery.providerRefundId ?? null,
          isAmbiguousRetry:
            recovery.status === LateCaptureRecoveryStatus.REFUND_AMBIGUOUS ||
            recovery.status === LateCaptureRecoveryStatus.REFUND_PENDING,
        };
      },
    );

    if (claimed.isAmbiguousRetry && !claimed.existingProviderRefundId) {
      await this.resolveAmbiguousRefundClaim(claimed, req);
    } else {
      await this.pollClaimedProviderRefund(claimed, req);
    }

    return this.getRecovery(claimed.recoveryId);
  }

  async processPendingRefunds(limit = MAX_BATCH): Promise<{
    scanned: number;
    settled: number;
    failed: number;
    ambiguous: number;
  }> {
    const txModel = (this.prisma as any).lateCaptureRecovery;
    if (!txModel?.findMany) {
      return { scanned: 0, settled: 0, failed: 0, ambiguous: 0 };
    }

    const take = Math.min(Math.max(Number(limit) || MAX_BATCH, 1), MAX_BATCH);
    const staleThreshold = new Date(Date.now() - LEASE_TTL_MS);

    const candidates = await txModel.findMany({
      where: {
        OR: [
          {
            status: LateCaptureRecoveryStatus.REFUND_PROCESSING,
            OR: [{ refundLockedAt: null }, { refundLockedAt: { lte: staleThreshold } }],
          },
          {
            status: LateCaptureRecoveryStatus.REFUND_PENDING,
            refundLockedAt: { lte: staleThreshold },
          },
        ],
      },
      orderBy: [{ updatedAt: 'asc' }],
      take,
      select: { id: true, status: true },
    });

    let settled = 0;
    let failed = 0;
    let ambiguous = 0;

    for (const row of candidates) {
      try {
        const updated = await this.pollRefund(row.id, null);
        if (updated.status === LateCaptureRecoveryStatus.REFUNDED) settled += 1;
        else if (updated.status === LateCaptureRecoveryStatus.REFUND_FAILED)
          failed += 1;
        else if (updated.status === LateCaptureRecoveryStatus.REFUND_AMBIGUOUS)
          ambiguous += 1;
      } catch (error) {
        this.logger.warn(
          `Late capture refund poll skipped for ${row.id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return {
      scanned: candidates.length,
      settled,
      failed,
      ambiguous,
    };
  }

  private async executeClaimedRefund(
    claimed: ClaimedRefundWork,
    req?: Request,
  ) {
    if (claimed.capture.providerMode.toLowerCase() === 'mock') {
      const simulationEnabled =
        ['development', 'test'].includes(process.env.NODE_ENV ?? '') &&
        (process.env.LATE_CAPTURE_REFUND_SIMULATION_ENABLED === 'true' ||
          process.env.STANDARD_ORDER_REFUND_SIMULATION_ENABLED === 'true');
      if (!simulationEnabled) {
        await this.markRefundFailedWithLease(
          claimed,
          'REFUND_SIMULATION_DISABLED',
          req,
        );
        throw new ConflictException('REFUND_SIMULATION_DISABLED');
      }
      await this.applyProviderRefundResult(
        claimed,
        {
          id: `mock-late-refund-${claimed.recoveryId}`,
          state: 'PROCESSED',
          rawStatus: 'processed',
          amount: claimed.target.amount,
          currency: claimed.target.currency,
          transactionReference: claimed.capture.reference,
          transactionId: claimed.capture.providerTransactionId ?? '',
          note: this.refundNote(claimed.recoveryId),
        },
        req,
      );
      return;
    }

    const note = this.refundNote(claimed.recoveryId);
    let refund: ProviderRefund;

    try {
      await this.provider.verifyCapture(claimed.capture);
      refund = await this.provider.submit(
        claimed.capture,
        claimed.target,
        note,
      );
      if (!this.provider.matches(claimed.capture, claimed.target, refund)) {
        throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_MISMATCH', false);
      }
    } catch (error) {
      if (
        error instanceof RefundProviderError &&
        error.definitelyNotSubmitted
      ) {
        await this.markRefundFailedWithLease(claimed, error.code, req);
        return;
      }
      await this.resolveAmbiguousRefundClaim(
        claimed,
        req,
        error instanceof RefundProviderError
          ? error.code
          : 'REFUND_GATEWAY_OUTCOME_UNKNOWN',
      );
      return;
    }

    await this.applyProviderRefundResult(claimed, refund, req);
  }

  private async pollClaimedProviderRefund(
    claimed: ClaimedRefundWork,
    req?: Request,
  ) {
    if (!claimed.existingProviderRefundId) {
      await this.resolveAmbiguousRefundClaim(
        claimed,
        req,
        'REFUND_PROVIDER_ID_MISSING',
      );
      return;
    }
    let refund: ProviderRefund;
    try {
      refund = await this.provider.fetch(
        claimed.capture,
        claimed.existingProviderRefundId,
      );
      if (!this.provider.matches(claimed.capture, claimed.target, refund)) {
        throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_MISMATCH', false);
      }
    } catch (error) {
      await this.markRefundAmbiguousWithLease(
        claimed,
        error instanceof RefundProviderError
          ? error.code
          : 'REFUND_STATUS_LOOKUP_UNAVAILABLE',
        req,
      );
      return;
    }

    await this.applyProviderRefundResult(claimed, refund, req);
  }

  private async resolveAmbiguousRefundClaim(
    claimed: ClaimedRefundWork,
    req?: Request,
    fallbackCode = 'REFUND_GATEWAY_OUTCOME_UNKNOWN',
  ) {
    const marker = this.refundNote(claimed.recoveryId);
    let matched: ProviderRefund | null = null;
    try {
      const matches = await this.provider.findByNote(
        claimed.capture,
        marker,
      );
      if (
        matches &&
        matches.length === 1 &&
        this.provider.matches(claimed.capture, claimed.target, matches[0])
      ) {
        matched = matches[0];
      } else {
        const code =
          matches && matches.length > 1
            ? 'REFUND_MULTIPLE_MATCHING_PROVIDER_REFUNDS'
            : fallbackCode;
        await this.markRefundAmbiguousWithLease(claimed, code, req);
        return;
      }
    } catch (lookupError) {
      await this.markRefundAmbiguousWithLease(
        claimed,
        lookupError instanceof RefundProviderError
          ? lookupError.code
          : fallbackCode,
        req,
      );
      return;
    }

    await this.applyProviderRefundResult(claimed, matched, req);
  }

  private async applyProviderRefundResult(
    claimed: ClaimedRefundWork,
    refund: ProviderRefund,
    req?: Request,
  ) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const recovery = await this.lockOwnedRecovery(
        tx,
        claimed.recoveryId,
        claimed.leaseToken,
      );
      if (!recovery) return;

      const attempt = await lockPaymentAttempt(tx, claimed.paymentReference);
      if (!attempt) return;
      const snapshot = this.asObject(attempt.responseSnapshot);

      await this.claimProviderRefundIdentityInTx(
        tx,
        recovery,
        refund.id,
        attempt,
      );

      if (refund.state === 'PROCESSED') {
        const ensured = await this.ensureUnappliedLedgerPostedInTx(
          tx,
          recovery,
          attempt,
        );
        const refundAmount = new Prisma.Decimal(
          ensured.refundAmount ?? ensured.captureAmount,
        );
        const refundCurrency = String(
          ensured.refundCurrency || ensured.captureCurrency || attempt.currency,
        )
          .trim()
          .toUpperCase();

        const ledgerTx = await this.ledgerService.postLateCaptureRefundSettled(
          tx,
          {
            recoveryId: ensured.id,
            paymentAttemptId: attempt.id,
            paymentReference: attempt.reference,
            totalAmount: refundAmount,
            currency: refundCurrency,
            providerRefundId: refund.id,
            createdById: claimed.actorId ?? null,
            metadata: {
              providerStatus: refund.rawStatus,
            },
          },
        );

        const now = new Date();
        await (tx as any).lateCaptureRecovery.update({
          where: { id: ensured.id },
          data: {
            status: LateCaptureRecoveryStatus.REFUNDED,
            resolutionType: LateCaptureResolutionType.REFUNDED,
            providerRefundId: refund.id,
            providerRefundStatus: refund.rawStatus,
            settlementLedgerTxId: ledgerTx?.id ?? ensured.settlementLedgerTxId,
            refundLeaseToken: null,
            refundLockedAt: null,
            lastError: null,
            resolvedById: claimed.actorId ?? ensured.resolvedById,
            resolvedAt: ensured.resolvedAt ?? now,
            refundSubmittedAt: ensured.refundSubmittedAt ?? now,
          },
        });

        await tx.paymentAttempt.update({
          where: { id: attempt.id },
          data: {
            responseSnapshot: {
              ...snapshot,
              lateCaptureRecoveryState: 'REFUNDED',
              lateCaptureProviderRefundId: refund.id,
              lateCaptureResolvedAt: now.toISOString(),
              requiresRefundOrManualReconciliation: false,
            } as Prisma.InputJsonValue,
          },
        });

        if (recovery.status !== LateCaptureRecoveryStatus.REFUNDED) {
          const notice = buyerPaymentStatusNotice(attempt, 'REFUNDED');
          if (notice) await this.notifications?.stagePaymentStatusEvents?.(tx, [notice]);
        }

        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: attempt.id,
            type: 'LATE_CAPTURE_REFUND_SETTLED',
            source: 'admin-finance',
            correlationId: attempt.correlationId ?? `late-refund-${ensured.id}`,
            payload: {
              recoveryId: ensured.id,
              providerRefundId: refund.id,
              providerStatus: refund.rawStatus,
              amount: refundAmount.toFixed(2),
              currency: refundCurrency,
              ledgerTransactionId: ledgerTx?.id ?? null,
              actorId: claimed.actorId ?? null,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.operationalAlert?.updateMany?.({
          where: {
            dedupeKey: {
              in: [
                `late-payment-terminal:${attempt.id}`,
                `late-capture-refund:${ensured.id}:attention`,
              ],
            },
            status: { in: ['OPEN', 'ACKNOWLEDGED'] },
          },
          data: { status: 'RESOLVED', resolvedAt: now },
        });

        await this.recordAuditInTx(tx, {
          actorId: claimed.actorId,
          action: AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_REFUND,
          targetId: ensured.id,
          previousState: { status: recovery.status },
          newState: {
            status: LateCaptureRecoveryStatus.REFUNDED,
            providerRefundId: refund.id,
            settlementLedgerTxId: ledgerTx?.id ?? null,
          },
          req,
        });
        return;
      }

      if (refund.state === 'FAILED') {
        await this.markRefundFailedInTx(
          tx,
          recovery,
          attempt,
          snapshot,
          `REFUND_PROVIDER_STATUS_${refund.rawStatus || 'FAILED'}`,
          claimed.actorId,
          refund.id,
          refund.rawStatus,
          req,
        );
        return;
      }

      if (refund.state === 'NEEDS_ATTENTION') {
        await this.markRefundAmbiguousInTx(
          tx,
          recovery,
          attempt,
          snapshot,
          'REFUND_NEEDS_ATTENTION',
          claimed.actorId,
          refund.id,
          refund.rawStatus,
          req,
        );
        return;
      }

      const now = new Date();
      await (tx as any).lateCaptureRecovery.update({
        where: { id: recovery.id },
        data: {
          status: LateCaptureRecoveryStatus.REFUND_PROCESSING,
          providerRefundId: refund.id,
          providerRefundStatus: refund.rawStatus,
          refundSubmittedAt: recovery.refundSubmittedAt ?? now,
          refundLeaseToken: null,
          refundLockedAt: null,
          lastError: null,
        },
      });

      await tx.paymentAttempt.update({
        where: { id: attempt.id },
        data: {
          responseSnapshot: {
            ...snapshot,
            lateCaptureRecoveryState: 'REFUND_PROCESSING',
            lateCaptureProviderRefundId: refund.id,
            requiresRefundOrManualReconciliation: true,
          } as Prisma.InputJsonValue,
        },
      });

      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'LATE_CAPTURE_REFUND_SUBMITTED',
          source: 'admin-finance',
          correlationId: attempt.correlationId ?? `late-refund-${recovery.id}`,
          payload: {
            recoveryId: recovery.id,
            providerRefundId: refund.id,
            providerStatus: refund.rawStatus,
            actorId: claimed.actorId ?? null,
          } as Prisma.InputJsonValue,
        },
      });

      await this.recordAuditInTx(tx, {
        actorId: claimed.actorId,
        action: AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_REFUND,
        targetId: recovery.id,
        previousState: { status: recovery.status },
        newState: {
          status: LateCaptureRecoveryStatus.REFUND_PROCESSING,
          providerRefundId: refund.id,
        },
        req,
      });
    });
  }

  private async claimProviderRefundIdentityInTx(
    tx: Prisma.TransactionClient,
    recovery: any,
    providerRefundId: string,
    attempt: RefundCaptureOrigin,
  ) {
    const model = tx.providerRefundIdentity;
    const provider = String(recovery.provider || '').trim().toUpperCase();
    if (provider !== attempt.provider.toUpperCase() ||
        (provider === 'PAYSTACK' && (!attempt.paystackMerchantId || attempt.paystackEnvironment !== 'test'))) {
      throw new ConflictException('REFUND_CAPTURE_ORIGIN_MISMATCH');
    }
    const origin = provider === 'PAYSTACK' ? `test:${attempt.paystackMerchantId}` : 'legacy';
    const existing = await model.findUnique({
      where: {
        provider_origin_providerRefundId: {
          origin,
          provider,
          providerRefundId,
        },
      },
    });
    if (existing) {
      if (
        existing.lateCaptureRecoveryId &&
        existing.lateCaptureRecoveryId !== recovery.id
      ) {
        throw new ConflictException('REFUND_PROVIDER_IDENTITY_CONFLICT');
      }
      if (
        existing.paymentAttemptId !== recovery.paymentAttemptId ||
        existing.standardRefundId ||
        existing.customRefundId
      ) {
        throw new ConflictException('REFUND_PROVIDER_IDENTITY_CONFLICT');
      }
      return;
    }
    await model.create({
      data: {
        origin,
        provider,
        providerRefundId,
        paymentAttemptId: recovery.paymentAttemptId,
        lateCaptureRecoveryId: recovery.id,
      },
    });
  }

  private async markRefundFailedWithLease(
    claimed: ClaimedRefundWork,
    code: string,
    req?: Request,
  ) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const recovery = await this.lockOwnedRecovery(
        tx,
        claimed.recoveryId,
        claimed.leaseToken,
      );
      if (!recovery) return;
      const attempt = await lockPaymentAttempt(tx, claimed.paymentReference);
      if (!attempt) return;
      await this.markRefundFailedInTx(
        tx,
        recovery,
        attempt,
        this.asObject(attempt.responseSnapshot),
        code,
        claimed.actorId,
        claimed.existingProviderRefundId,
        'failed',
        req,
      );
    });
  }

  private async markRefundFailedInTx(
    tx: Prisma.TransactionClient,
    recovery: any,
    attempt: any,
    snapshot: Record<string, any>,
    code: string,
    actorId: string | null,
    providerRefundId: string | null,
    providerStatus: string,
    req?: Request,
  ) {
    await (tx as any).lateCaptureRecovery.update({
      where: { id: recovery.id },
      data: {
        status: LateCaptureRecoveryStatus.REFUND_FAILED,
        ...(providerRefundId ? { providerRefundId } : {}),
        providerRefundStatus: providerStatus,
        refundLeaseToken: null,
        refundLockedAt: null,
        lastError: code,
      },
    });

    await tx.paymentAttempt.update({
      where: { id: attempt.id },
      data: {
        responseSnapshot: {
          ...snapshot,
          lateCaptureRecoveryState: 'REFUND_FAILED',
          requiresRefundOrManualReconciliation: true,
        } as Prisma.InputJsonValue,
      },
    });

    await tx.paymentEvent.create({
      data: {
        paymentAttemptId: attempt.id,
        type: 'LATE_CAPTURE_REFUND_FAILED',
        source: 'admin-finance',
        correlationId: attempt.correlationId ?? `late-refund-${recovery.id}`,
        payload: {
          recoveryId: recovery.id,
          code,
          providerRefundId,
          actorId,
        } as Prisma.InputJsonValue,
      },
    });

    await this.recordAuditInTx(tx, {
      actorId,
      action: AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_REFUND,
      targetId: recovery.id,
      previousState: { status: recovery.status },
      newState: { status: LateCaptureRecoveryStatus.REFUND_FAILED, error: code },
      req,
    });
  }

  private async markRefundAmbiguousWithLease(
    claimed: ClaimedRefundWork,
    code: string,
    req?: Request,
  ) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const recovery = await this.lockOwnedRecovery(
        tx,
        claimed.recoveryId,
        claimed.leaseToken,
      );
      if (!recovery) return;
      const attempt = await lockPaymentAttempt(tx, claimed.paymentReference);
      if (!attempt) return;
      await this.markRefundAmbiguousInTx(
        tx,
        recovery,
        attempt,
        this.asObject(attempt.responseSnapshot),
        code,
        claimed.actorId,
        claimed.existingProviderRefundId,
        'ambiguous',
        req,
      );
    });
  }

  private async markRefundAmbiguousInTx(
    tx: Prisma.TransactionClient,
    recovery: any,
    attempt: any,
    snapshot: Record<string, any>,
    code: string,
    actorId: string | null,
    providerRefundId: string | null,
    providerStatus: string,
    req?: Request,
  ) {
    const now = new Date();
    await (tx as any).lateCaptureRecovery.update({
      where: { id: recovery.id },
      data: {
        status: LateCaptureRecoveryStatus.REFUND_AMBIGUOUS,
        ...(providerRefundId ? { providerRefundId } : {}),
        providerRefundStatus: providerStatus,
        refundLeaseToken: null,
        refundLockedAt: null,
        lastError: code,
      },
    });

    await tx.paymentAttempt.update({
      where: { id: attempt.id },
      data: {
        responseSnapshot: {
          ...snapshot,
          lateCaptureRecoveryState: 'REFUND_AMBIGUOUS',
          requiresRefundOrManualReconciliation: true,
        } as Prisma.InputJsonValue,
      },
    });

    await tx.operationalAlert?.upsert?.({
      where: { dedupeKey: `late-capture-refund:${recovery.id}:attention` },
      create: {
        category: 'PAYMENT',
        severity: 'CRITICAL',
        event: 'LATE_CAPTURE_REFUND_AMBIGUOUS',
        title: `Ambiguous late-capture refund for ${attempt.reference}`,
        message: `Provider refund outcome for late capture ${attempt.reference} is ambiguous (${code}). Poll or inspect provider before taking action; do not blind-resubmit.`,
        userId: attempt.buyerId,
        entityType: 'LateCaptureRecovery',
        entityId: recovery.id,
        dedupeKey: `late-capture-refund:${recovery.id}:attention`,
        metadata: {
          paymentAttemptId: attempt.id,
          reference: attempt.reference,
          providerRefundId,
          code,
        } as Prisma.InputJsonValue,
      },
      update: {
        severity: 'CRITICAL',
        lastSeenAt: now,
        occurrenceCount: { increment: 1 },
        metadata: {
          paymentAttemptId: attempt.id,
          reference: attempt.reference,
          providerRefundId,
          code,
        } as Prisma.InputJsonValue,
      },
    });

    await tx.paymentEvent.create({
      data: {
        paymentAttemptId: attempt.id,
        type: 'LATE_CAPTURE_REFUND_AMBIGUOUS',
        source: 'admin-finance',
        correlationId: attempt.correlationId ?? `late-refund-${recovery.id}`,
        payload: {
          recoveryId: recovery.id,
          code,
          providerRefundId,
          actorId,
        } as Prisma.InputJsonValue,
      },
    });

    await this.recordAuditInTx(tx, {
      actorId,
      action: AdminAuditAction.ADMIN_FINANCE_LATE_PAYMENT_REFUND,
      targetId: recovery.id,
      previousState: { status: recovery.status },
      newState: {
        status: LateCaptureRecoveryStatus.REFUND_AMBIGUOUS,
        error: code,
      },
      req,
    });
  }

  private async lockOwnedRecovery(
    tx: Prisma.TransactionClient,
    recoveryId: string,
    leaseToken: string,
  ) {
    const recovery = await (tx as any).lateCaptureRecovery.findUnique({
      where: { id: recoveryId },
    });
    if (!recovery || recovery.refundLeaseToken !== leaseToken) {
      return null;
    }
    return recovery;
  }

  async loadAndLockTarget(
    tx: Prisma.TransactionClient,
    idOrReference: string,
    expectedReference?: string,
  ) {
    const trimmed = String(idOrReference ?? '').trim();
    const isUuid = UUID_PATTERN.test(trimmed);
    let recovery = await (tx as any).lateCaptureRecovery.findFirst({
      where: {
        OR: [
          ...(isUuid
            ? [{ id: trimmed }, { paymentAttemptId: trimmed }]
            : []),
          { paymentReference: trimmed },
        ],
      },
    });

    let attempt = recovery
      ? await lockPaymentAttempt(tx, recovery.paymentReference)
      : await tx.paymentAttempt.findFirst({
          where: {
            OR: [...(isUuid ? [{ id: trimmed }] : []), { reference: trimmed }],
          },
        });

    if (attempt && recovery) {
      recovery =
        (await (tx as any).lateCaptureRecovery.findUnique?.({
          where: { id: recovery.id },
        })) ?? recovery;
    } else if (attempt && !recovery) {
      attempt = await lockPaymentAttempt(tx, attempt.reference);
      const snap = this.asObject(attempt?.responseSnapshot);
      if (attempt && snap.lateProviderCaptureDetectedAt) {
        recovery = await this.recordConfirmedLateCapture(tx, {
          attempt: attempt as any,
          payloadAmount:
            snap.lateProviderCaptureAmount != null
              ? Number(snap.lateProviderCaptureAmount)
              : null,
          payloadCurrency:
            typeof snap.lateProviderCaptureCurrency === 'string'
              ? snap.lateProviderCaptureCurrency
              : attempt.currency,
          providerTransactionId:
            typeof snap.lateProviderTransactionId === 'string'
              ? snap.lateProviderTransactionId
              : attempt.providerTransactionId,
          providerEventKey:
            typeof snap.lateProviderEventKey === 'string'
              ? snap.lateProviderEventKey
              : `backfill:${attempt.reference}`,
          disposition:
            typeof snap.lateCaptureDisposition === 'string'
              ? snap.lateCaptureDisposition
              : snap.supersededAt
                ? 'SUPERSEDED_REFUND_OR_RECONCILE'
                : 'TERMINAL_REFUND_OR_RECONCILE',
          discoverySource: 'admin-backfill',
        });
      }
    }

    if (!recovery || !attempt) {
      throw new NotFoundException('Late-capture recovery record not found');
    }

    if (recovery.paymentAttemptId !== attempt.id ||
        recovery.provider.toUpperCase() !== attempt.provider.toUpperCase() ||
        recovery.providerMode !== attempt.providerMode) {
      throw new ConflictException('REFUND_CAPTURE_ORIGIN_MISMATCH');
    }
    const expectedRef = String(expectedReference ?? '').trim();
    if (
      expectedRef &&
      expectedRef !== attempt.reference &&
      expectedRef !== recovery.paymentReference
    ) {
      throw new ConflictException(
        'LATE_CAPTURE_TARGET_REFERENCE_MISMATCH',
      );
    }

    return { recovery, attempt };
  }

  async ensureUnappliedLedgerPostedInTx(
    tx: Prisma.TransactionClient,
    recovery: any,
    attempt: any,
  ) {
    if (recovery.unappliedLedgerTxId) {
      return recovery;
    }
    const captureAmount = new Prisma.Decimal(
      recovery.captureAmount ?? attempt.amount ?? 0,
    ).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    const currency = String(
      recovery.captureCurrency || attempt.currency || 'NGN',
    )
      .trim()
      .toUpperCase();
    if (captureAmount.lte(0) || !CURRENCY_CODE.test(currency)) {
      return recovery;
    }

    const ledgerTx = await this.ledgerService.postLateCaptureUnappliedReceived(
      tx,
      {
        recoveryId: recovery.id,
        paymentAttemptId: attempt.id,
        paymentReference: attempt.reference,
        totalAmount: captureAmount,
        currency,
        metadata: {
          discoverySource: recovery.discoverySource,
          disposition: recovery.disposition,
        },
      },
    );

    if (!ledgerTx?.id) {
      return recovery;
    }

    return (tx as any).lateCaptureRecovery.update({
      where: { id: recovery.id },
      data: { unappliedLedgerTxId: ledgerTx.id },
    });
  }

  private async recordAuditInTx(
    tx: Prisma.TransactionClient,
    params: {
      actorId?: string | null;
      action: AdminAuditAction;
      targetId: string;
      previousState?: Record<string, unknown>;
      newState?: Record<string, unknown>;
      req?: Request;
    },
  ) {
    if (!params.actorId || !(tx as any).adminAuditLog?.create) {
      return;
    }
    await (tx as any).adminAuditLog.create({
      data: {
        id: randomUUID(),
        actorUserId: params.actorId,
        action: params.action,
        targetType: 'LateCaptureRecovery',
        targetId: params.targetId,
        previousState: (params.previousState ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        newState: (params.newState ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        ipAddress: params.req?.socket?.remoteAddress ?? null,
        userAgent: params.req?.headers?.['user-agent'] ?? null,
      },
    });
  }
}
