import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AdminAuditAction, Prisma } from '@prisma/client';
import { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { providerMinorToMajorDecimal } from 'src/common/utils/money.util';
import { requirePaystackExecution } from 'src/common/utils/paystack-secret';
import { lockPaymentAttempt } from 'src/payment/payment-attempt-query';
import { PrismaService } from 'src/prisma/prisma.service';
import { LedgerService } from './ledger.service';
import {
  ProviderRefund,
  RefundCapture,
  RefundProviderClient,
  RefundProviderError,
  RefundTarget,
} from './refund-provider.client';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEASE_TTL_MS = 3 * 60 * 1000;
const MAX_BATCH = 20;

export const CAPTURE_REFUND_STATUS = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  SETTLED: 'SETTLED',
  FAILED: 'FAILED',
  NEEDS_ATTENTION: 'NEEDS_ATTENTION',
} as const;

type CaptureRefundRow = {
  id: string;
  captureEvidenceId: string;
  paymentAttemptId: string;
  provider: string;
  amount: Prisma.Decimal;
  currency: string;
  status: string;
  providerRefundId: string | null;
  attempts: number;
  leaseToken: string | null;
  lockedAt: Date | null;
  submittedAt: Date | null;
  reason: string;
  requestedById: string | null;
};

type EvidenceRow = {
  id: string;
  paymentAttemptId: string;
  provider: string;
  environment: string;
  paystackMerchantId: string | null;
  providerTransactionId: string;
  reference: string;
  currency: string;
  amountMinor: bigint;
  disposition: string;
};

type AttemptOrigin = {
  id: string;
  reference: string;
  providerMode: string | null;
  paystackMerchantId: string | null;
  paystackEnvironment: string | null;
};

type Claim = {
  refundId: string;
  evidenceId: string;
  paymentAttemptId: string;
  paymentReference: string;
  providerTransactionId: string;
  leaseToken: string;
  actorId: string | null;
  capture: RefundCapture;
  target: RefundTarget;
  submittedAt: Date | null;
  existingProviderRefundId: string | null;
};

export function captureRefundNote(refundId: string) {
  return `ARU additional capture refund ${refundId}`;
}

@Injectable()
export class ExcessCaptureRefundsService {
  private readonly logger = new Logger(ExcessCaptureRefundsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: LedgerService,
    @Optional()
    private readonly provider: RefundProviderClient = new RefundProviderClient(),
  ) {}

  async list(params?: { status?: string; take?: number }) {
    const take = Math.min(Math.max(Number(params?.take ?? 50) || 50, 1), 100);
    const status = String(params?.status ?? '').trim().toUpperCase();
    const refundFilter =
      status === 'OPEN'
        ? {
            OR: [
              { refund: { is: null } },
              {
                refund: {
                  is: { status: { not: CAPTURE_REFUND_STATUS.SETTLED } },
                },
              },
            ],
          }
        : status && status !== 'ALL'
          ? { refund: { is: { status } } }
          : {};
    return this.prisma.paymentCaptureEvidence.findMany({
      where: { disposition: 'EXCESS_REVIEW', ...refundFilter },
      orderBy: [{ createdAt: 'desc' }],
      take,
      include: {
        refund: true,
        paymentAttempt: {
          select: {
            id: true,
            reference: true,
            status: true,
            provider: true,
            providerMode: true,
            amount: true,
            currency: true,
          },
        },
      },
    });
  }

  async detail(evidenceId: string) {
    const id = this.assertUuid(evidenceId);
    const evidence = await this.prisma.paymentCaptureEvidence.findUnique({
      where: { id },
      include: { refund: true, paymentAttempt: true },
    });
    if (!evidence || evidence.disposition !== 'EXCESS_REVIEW') {
      throw new NotFoundException('Additional capture not found');
    }
    return evidence;
  }

  async requestRefund(
    evidenceId: string,
    actorId: string,
    req?: Request,
    dto?: { reason?: string; expectedReference?: string },
  ) {
    const id = this.assertUuid(evidenceId);
    const reason =
      String(dto?.reason ?? '').trim().slice(0, 500) ||
      'Refund of an additional provider capture';
    const claim = await withSecurityTransaction(this.prisma, async (tx) => {
      const { evidence, attempt, refund } = await this.lockTarget(tx, id);
      const expected = String(dto?.expectedReference ?? '').trim();
      if (expected && expected !== attempt.reference) {
        throw new ConflictException(
          'ADDITIONAL_CAPTURE_TARGET_REFERENCE_MISMATCH',
        );
      }
      if (refund && refund.status !== CAPTURE_REFUND_STATUS.FAILED) {
        return null;
      }
      const snapshot = this.asObject(attempt.responseSnapshot);
      if (snapshot.hasActivePaystackDispute === true) {
        throw new ConflictException('CAPTURE_HAS_ACTIVE_PROVIDER_DISPUTE');
      }
      if (snapshot.hasLostPaystackChargeback === true) {
        throw new ConflictException('CAPTURE_HAS_LOST_CHARGEBACK');
      }
      const amount = this.evidenceAmount(evidence);
      await this.ensureLiabilityPosted(tx, evidence, attempt, amount);

      const leaseToken = randomUUID();
      const now = new Date();
      const row = refund
        ? await tx.paymentCaptureRefund.update({
            where: { id: refund.id },
            data: {
              status: CAPTURE_REFUND_STATUS.PENDING,
              leaseToken,
              lockedAt: now,
              submittedAt: null,
              attempts: { increment: 1 },
              lastError: null,
              reason,
              requestedById: actorId,
            },
          })
        : await tx.paymentCaptureRefund.create({
            data: {
              captureEvidenceId: evidence.id,
              paymentAttemptId: attempt.id,
              provider: 'PAYSTACK',
              amount,
              currency: evidence.currency,
              status: CAPTURE_REFUND_STATUS.PENDING,
              attempts: 1,
              leaseToken,
              lockedAt: now,
              reason,
              requestedById: actorId,
            },
          });
      await tx.paymentEvent.create({
        data: {
          paymentAttemptId: attempt.id,
          type: 'ADDITIONAL_CAPTURE_REFUND_REQUESTED',
          source: 'admin-finance',
          correlationId: `capture-refund-${row.id}`,
          payload: {
            captureEvidenceId: evidence.id,
            captureRefundId: row.id,
            providerTransactionId: evidence.providerTransactionId,
            amount: amount.toFixed(2),
            currency: evidence.currency,
            actorId,
            reason,
          } as Prisma.InputJsonValue,
        },
      });
      await this.audit(tx, {
        actorId,
        action: 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_REFUND',
        targetId: row.id,
        previousState: refund ? { status: refund.status } : undefined,
        newState: {
          status: CAPTURE_REFUND_STATUS.PENDING,
          captureEvidenceId: evidence.id,
          amount: amount.toFixed(2),
          currency: evidence.currency,
        },
        req,
      });
      return this.buildClaim(row, evidence, attempt, leaseToken, actorId);
    });
    if (claim) await this.execute(claim);
    return this.detail(id);
  }

  async pollRefund(evidenceId: string, actorId?: string | null) {
    const id = this.assertUuid(evidenceId);
    const work = await withSecurityTransaction(this.prisma, async (tx) => {
      const { evidence, attempt, refund } = await this.lockTarget(tx, id);
      if (!refund) {
        throw new ConflictException('ADDITIONAL_CAPTURE_REFUND_NOT_REQUESTED');
      }
      if (
        refund.status === CAPTURE_REFUND_STATUS.SETTLED ||
        refund.status === CAPTURE_REFUND_STATUS.FAILED
      ) {
        throw new ConflictException(
          `ADDITIONAL_CAPTURE_POLL_NOT_APPLICABLE_IN_STATE_${refund.status}`,
        );
      }
      if (
        refund.leaseToken &&
        refund.lockedAt &&
        Date.now() - new Date(refund.lockedAt).getTime() < LEASE_TTL_MS
      ) {
        throw new ConflictException('ADDITIONAL_CAPTURE_REFUND_IN_FLIGHT');
      }
      const leaseToken = randomUUID();
      const row = await tx.paymentCaptureRefund.update({
        where: { id: refund.id },
        data: { leaseToken, lockedAt: new Date() },
      });
      const mode =
        refund.status === CAPTURE_REFUND_STATUS.PENDING && !refund.submittedAt
          ? 'submit'
          : refund.providerRefundId
            ? 'fetch'
            : 'search';
      return {
        mode,
        claim: this.buildClaim(
          row,
          evidence,
          attempt,
          leaseToken,
          actorId ?? null,
        ),
      };
    });
    if (work.mode === 'submit') await this.execute(work.claim);
    else if (work.mode === 'fetch') await this.fetchAndApply(work.claim);
    else
      await this.resolveUnknown(work.claim, 'REFUND_GATEWAY_OUTCOME_UNKNOWN');
    return this.detail(id);
  }

  async reconcile(
    evidenceId: string,
    providerRefundId: string,
    actorId: string,
    req?: Request,
  ) {
    const id = this.assertUuid(evidenceId);
    const refundRef = String(providerRefundId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(refundRef)) {
      throw new ConflictException(
        'ADDITIONAL_CAPTURE_PROVIDER_REFUND_ID_INVALID',
      );
    }
    const claim = await withSecurityTransaction(this.prisma, async (tx) => {
      const { evidence, attempt, refund } = await this.lockTarget(tx, id);
      if (!refund) {
        throw new ConflictException('ADDITIONAL_CAPTURE_REFUND_NOT_REQUESTED');
      }
      const reconcilable =
        refund.status === CAPTURE_REFUND_STATUS.NEEDS_ATTENTION ||
        (refund.status === CAPTURE_REFUND_STATUS.PENDING &&
          Boolean(refund.submittedAt));
      if (!reconcilable) {
        throw new ConflictException(
          `ADDITIONAL_CAPTURE_RECONCILE_NOT_APPLICABLE_IN_STATE_${refund.status}`,
        );
      }
      if (refund.providerRefundId && refund.providerRefundId !== refundRef) {
        throw new ConflictException(
          'ADDITIONAL_CAPTURE_PROVIDER_REFUND_ID_MISMATCH',
        );
      }
      const leaseToken = randomUUID();
      const row = await tx.paymentCaptureRefund.update({
        where: { id: refund.id },
        data: { leaseToken, lockedAt: new Date() },
      });
      await this.audit(tx, {
        actorId,
        action: 'ADMIN_FINANCE_ADDITIONAL_CAPTURE_RECONCILE',
        targetId: refund.id,
        previousState: {
          status: refund.status,
          providerRefundId: refund.providerRefundId,
        },
        newState: { providerRefundId: refundRef },
        req,
      });
      return {
        ...this.buildClaim(row, evidence, attempt, leaseToken, actorId),
        existingProviderRefundId: refundRef,
      };
    });
    await this.fetchAndApply(claim);
    return this.detail(id);
  }

  async processPending(limit = MAX_BATCH) {
    const take = Math.min(Math.max(Number(limit) || MAX_BATCH, 1), MAX_BATCH);
    const stale = new Date(Date.now() - LEASE_TTL_MS);
    const rows = await this.prisma.paymentCaptureRefund.findMany({
      where: {
        status: {
          in: [CAPTURE_REFUND_STATUS.PENDING, CAPTURE_REFUND_STATUS.PROCESSING],
        },
        OR: [{ lockedAt: null }, { lockedAt: { lte: stale } }],
      },
      orderBy: [{ updatedAt: 'asc' }],
      take,
      select: { captureEvidenceId: true },
    });
    let settled = 0;
    for (const row of rows) {
      try {
        const updated = await this.pollRefund(row.captureEvidenceId, null);
        if (updated.refund?.status === CAPTURE_REFUND_STATUS.SETTLED) {
          settled += 1;
        }
      } catch (error) {
        this.logger.warn(
          `Additional capture refund poll skipped for ${row.captureEvidenceId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    return { scanned: rows.length, settled };
  }

  private async execute(claim: Claim) {
    try {
      requirePaystackExecution('REFUND');
    } catch {
      await this.releaseLease(claim, 'REFUND_EXECUTION_SUSPENDED');
      return;
    }
    try {
      await this.provider.verifyCapture(claim.capture);
    } catch (error) {
      await this.markFailed(
        claim,
        error instanceof RefundProviderError
          ? error.code
          : 'REFUND_CAPTURE_VERIFICATION_UNAVAILABLE',
      );
      return;
    }
    const submittedAt = await this.markSubmitted(claim);
    if (!submittedAt) return;
    claim.submittedAt = submittedAt;
    let refund: ProviderRefund;
    try {
      refund = await this.provider.submit(
        claim.capture,
        claim.target,
        captureRefundNote(claim.refundId),
      );
      if (!this.provider.matches(claim.capture, claim.target, refund)) {
        throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_MISMATCH', false);
      }
    } catch (error) {
      if (error instanceof RefundProviderError && error.definitelyNotSubmitted) {
        await this.markFailed(claim, error.code);
        return;
      }
      await this.resolveUnknown(
        claim,
        error instanceof RefundProviderError
          ? error.code
          : 'REFUND_GATEWAY_OUTCOME_UNKNOWN',
      );
      return;
    }
    await this.apply(claim, refund);
  }

  private async fetchAndApply(claim: Claim) {
    if (!claim.existingProviderRefundId) {
      await this.resolveUnknown(claim, 'REFUND_PROVIDER_ID_MISSING');
      return;
    }
    let refund: ProviderRefund;
    try {
      refund = await this.provider.fetch(
        claim.capture,
        claim.existingProviderRefundId,
      );
      if (!this.provider.matches(claim.capture, claim.target, refund)) {
        throw new RefundProviderError('REFUND_GATEWAY_RESPONSE_MISMATCH', false);
      }
    } catch (error) {
      await this.markNeedsAttention(
        claim,
        error instanceof RefundProviderError
          ? error.code
          : 'REFUND_STATUS_LOOKUP_UNAVAILABLE',
      );
      return;
    }
    await this.apply(claim, refund);
  }

  private async resolveUnknown(claim: Claim, fallbackCode: string) {
    let matches: ProviderRefund[] | null = null;
    try {
      matches = await this.provider.findByNote(
        claim.capture,
        captureRefundNote(claim.refundId),
        claim.submittedAt ?? undefined,
      );
    } catch (error) {
      await this.markNeedsAttention(
        claim,
        error instanceof RefundProviderError ? error.code : fallbackCode,
      );
      return;
    }
    if (
      matches &&
      matches.length === 1 &&
      this.provider.matches(claim.capture, claim.target, matches[0])
    ) {
      await this.apply(claim, matches[0]);
      return;
    }
    await this.markNeedsAttention(
      claim,
      matches && matches.length > 1
        ? 'REFUND_MULTIPLE_MATCHING_PROVIDER_REFUNDS'
        : fallbackCode,
    );
  }

  private async apply(claim: Claim, refund: ProviderRefund) {
    try {
      await withSecurityTransaction(this.prisma, async (tx) => {
        const attempt = await lockPaymentAttempt(tx, claim.paymentReference);
        if (!attempt) return;
        const row = await this.lockRefundRow(tx, claim.evidenceId);
        if (!row || row.leaseToken !== claim.leaseToken) return;
        if (row.providerRefundId && row.providerRefundId !== refund.id) {
          await this.updateNeedsAttention(
            tx,
            row.id,
            'REFUND_PROVIDER_ID_MISMATCH',
          );
          return;
        }
        const base = {
          providerRefundId: refund.id,
          providerRefundStatus: refund.rawStatus.slice(0, 32) || null,
          leaseToken: null,
        };
        if (refund.state === 'PROCESSED') {
          const ledgerTx =
            await this.ledgerService.postExcessCaptureRefundSettled(tx, {
              captureEvidenceId: claim.evidenceId,
              captureRefundId: row.id,
              paymentAttemptId: claim.paymentAttemptId,
              paymentReference: claim.paymentReference,
              providerTransactionId: claim.providerTransactionId,
              providerRefundId: refund.id,
              totalAmount: claim.target.amount,
              currency: claim.target.currency,
              createdById: claim.actorId,
            });
          await tx.paymentCaptureRefund.update({
            where: { id: row.id },
            data: {
              ...base,
              lockedAt: null,
              status: CAPTURE_REFUND_STATUS.SETTLED,
              settlementLedgerTxId: ledgerTx.id,
              settledAt: new Date(),
              lastError: null,
            },
          });
        } else if (refund.state === 'PENDING') {
          await tx.paymentCaptureRefund.update({
            where: { id: row.id },
            data: {
              ...base,
              lockedAt: new Date(),
              status: CAPTURE_REFUND_STATUS.PROCESSING,
              lastError: null,
            },
          });
        } else {
          await tx.paymentCaptureRefund.update({
            where: { id: row.id },
            data: {
              ...base,
              lockedAt: null,
              status: CAPTURE_REFUND_STATUS.NEEDS_ATTENTION,
              lastError:
                refund.state === 'FAILED'
                  ? 'REFUND_PROVIDER_FAILED'
                  : 'REFUND_PROVIDER_NEEDS_ATTENTION',
            },
          });
        }
        await tx.paymentEvent.create({
          data: {
            paymentAttemptId: claim.paymentAttemptId,
            type: `ADDITIONAL_CAPTURE_REFUND_${refund.state}`,
            source: 'admin-finance',
            correlationId: `capture-refund-${row.id}`,
            payload: {
              captureEvidenceId: claim.evidenceId,
              captureRefundId: row.id,
              providerRefundId: refund.id,
              providerStatus: refund.rawStatus,
            } as Prisma.InputJsonValue,
          },
        });
      });
    } catch (error) {
      if (
        !String((error as Error)?.message ?? '').includes(
          'REFUND_PROVIDER_ID_ALREADY_LINKED',
        )
      ) {
        throw error;
      }
      await this.markNeedsAttention(claim, 'REFUND_PROVIDER_ID_ALREADY_LINKED');
    }
  }

  private async markSubmitted(claim: Claim): Promise<Date | null> {
    return withSecurityTransaction(this.prisma, async (tx) => {
      const row = await this.lockRefundRow(tx, claim.evidenceId);
      if (!row || row.leaseToken !== claim.leaseToken) return null;
      const now = new Date();
      await tx.paymentCaptureRefund.update({
        where: { id: row.id },
        data: { submittedAt: now, lockedAt: now },
      });
      return now;
    });
  }

  private async releaseLease(claim: Claim, code: string) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const row = await this.lockRefundRow(tx, claim.evidenceId);
      if (!row || row.leaseToken !== claim.leaseToken) return;
      await tx.paymentCaptureRefund.update({
        where: { id: row.id },
        data: { leaseToken: null, lockedAt: null, lastError: code },
      });
    });
  }

  private async markFailed(claim: Claim, code: string) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const row = await this.lockRefundRow(tx, claim.evidenceId);
      if (!row || row.leaseToken !== claim.leaseToken) return;
      await tx.paymentCaptureRefund.update({
        where: { id: row.id },
        data: {
          status: CAPTURE_REFUND_STATUS.FAILED,
          submittedAt: null,
          leaseToken: null,
          lockedAt: null,
          lastError: code.slice(0, 120),
        },
      });
    });
  }

  private async markNeedsAttention(claim: Claim, code: string) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      const row = await this.lockRefundRow(tx, claim.evidenceId);
      if (!row || row.leaseToken !== claim.leaseToken) return;
      await this.updateNeedsAttention(tx, row.id, code);
    });
  }

  private async updateNeedsAttention(
    tx: Prisma.TransactionClient,
    refundId: string,
    code: string,
  ) {
    await tx.paymentCaptureRefund.update({
      where: { id: refundId },
      data: {
        status: CAPTURE_REFUND_STATUS.NEEDS_ATTENTION,
        leaseToken: null,
        lockedAt: null,
        lastError: code.slice(0, 120),
      },
    });
  }

  private async lockTarget(tx: Prisma.TransactionClient, evidenceId: string) {
    const found = await tx.paymentCaptureEvidence.findUnique({
      where: { id: evidenceId },
      select: {
        disposition: true,
        paymentAttempt: { select: { reference: true } },
      },
    });
    if (!found || found.disposition !== 'EXCESS_REVIEW') {
      throw new NotFoundException('Additional capture not found');
    }
    const attempt = await lockPaymentAttempt(
      tx,
      found.paymentAttempt.reference,
    );
    if (!attempt) throw new NotFoundException('Payment attempt not found');
    const evidenceRows = await tx.$queryRaw<EvidenceRow[]>`
      SELECT id, "paymentAttemptId", provider, environment, "paystackMerchantId",
        "providerTransactionId", reference, currency, "amountMinor", disposition
      FROM "PaymentCaptureEvidence" WHERE id = ${evidenceId}::uuid FOR UPDATE
    `;
    const evidence = evidenceRows[0];
    if (!evidence || evidence.paymentAttemptId !== attempt.id) {
      throw new ConflictException('REFUND_CAPTURE_ORIGIN_MISMATCH');
    }
    if (
      String(evidence.provider).toUpperCase() !== 'PAYSTACK' ||
      String(attempt.provider ?? '').toUpperCase() !== 'PAYSTACK'
    ) {
      throw new ConflictException('ADDITIONAL_CAPTURE_PROVIDER_UNSUPPORTED');
    }
    const mode = String(attempt.providerMode ?? '').toLowerCase();
    if (mode !== 'test' && mode !== 'live') {
      throw new ConflictException(
        'ADDITIONAL_CAPTURE_PROVIDER_MODE_UNSUPPORTED',
      );
    }
    if (
      evidence.paystackMerchantId &&
      attempt.paystackMerchantId &&
      evidence.paystackMerchantId !== attempt.paystackMerchantId
    ) {
      throw new ConflictException('REFUND_CAPTURE_ORIGIN_MISMATCH');
    }
    const refund = await this.lockRefundRow(tx, evidenceId);
    return { evidence, attempt, refund };
  }

  private async lockRefundRow(
    tx: Prisma.TransactionClient,
    evidenceId: string,
  ): Promise<CaptureRefundRow | null> {
    const rows = await tx.$queryRaw<CaptureRefundRow[]>`
      SELECT id, "captureEvidenceId", "paymentAttemptId", provider, amount, currency,
        status, "providerRefundId", attempts, "leaseToken", "lockedAt", "submittedAt",
        reason, "requestedById"
      FROM "PaymentCaptureRefund" WHERE "captureEvidenceId" = ${evidenceId}::uuid FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  private evidenceAmount(evidence: EvidenceRow) {
    const minor = BigInt(evidence.amountMinor);
    if (minor <= 0n || minor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ConflictException('ADDITIONAL_CAPTURE_AMOUNT_INVALID');
    }
    return providerMinorToMajorDecimal(minor.toString(), evidence.currency);
  }

  private async ensureLiabilityPosted(
    tx: Prisma.TransactionClient,
    evidence: EvidenceRow,
    attempt: { id: string; reference: string },
    amount: Prisma.Decimal,
  ) {
    const existing = await tx.ledgerTransaction.findUnique({
      where: {
        idempotencyKey: `ledger:excess-capture:${evidence.id}:unapplied_received`,
      },
      select: { id: true, totalAmount: true, currency: true },
    });
    if (existing) {
      if (
        !new Prisma.Decimal(existing.totalAmount).equals(amount) ||
        existing.currency !== evidence.currency
      ) {
        throw new ConflictException('ADDITIONAL_CAPTURE_LIABILITY_MISMATCH');
      }
      return;
    }
    await this.ledgerService.postExcessCaptureUnappliedReceived(tx, {
      captureEvidenceId: evidence.id,
      paymentAttemptId: attempt.id,
      paymentReference: attempt.reference,
      providerTransactionId: evidence.providerTransactionId,
      totalAmount: amount,
      currency: evidence.currency,
    });
  }

  private buildClaim(
    row: {
      id: string;
      amount: Prisma.Decimal;
      currency: string;
      submittedAt: Date | null;
      providerRefundId: string | null;
    },
    evidence: EvidenceRow,
    attempt: AttemptOrigin,
    leaseToken: string,
    actorId: string | null,
  ): Claim {
    const amount = new Prisma.Decimal(row.amount);
    const currency = String(row.currency).toUpperCase();
    return {
      refundId: row.id,
      evidenceId: evidence.id,
      paymentAttemptId: attempt.id,
      paymentReference: attempt.reference,
      providerTransactionId: evidence.providerTransactionId,
      leaseToken,
      actorId,
      submittedAt: row.submittedAt ?? null,
      existingProviderRefundId: row.providerRefundId ?? null,
      target: { amount, currency },
      capture: {
        reference: evidence.reference,
        provider: 'PAYSTACK',
        providerMode: String(attempt.providerMode ?? ''),
        paystackMerchantId:
          evidence.paystackMerchantId ?? attempt.paystackMerchantId,
        paystackEnvironment: attempt.paystackEnvironment,
        providerTransactionId: evidence.providerTransactionId,
        amount,
        currency,
        settlementAmount: null,
        settlementCurrency: null,
        refundByTransactionId: true,
      },
    };
  }

  private async audit(
    tx: Prisma.TransactionClient,
    params: {
      actorId?: string | null;
      action: string;
      targetId: string;
      previousState?: Record<string, unknown>;
      newState?: Record<string, unknown>;
      req?: Request;
    },
  ) {
    if (!params.actorId) return;
    await tx.adminAuditLog.create({
      data: {
        id: randomUUID(),
        actorUserId: params.actorId,
        action: params.action as AdminAuditAction,
        targetType: 'PaymentCaptureRefund',
        targetId: params.targetId,
        previousState: (params.previousState ??
          Prisma.JsonNull) as Prisma.InputJsonValue,
        newState: (params.newState ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        ipAddress: params.req?.socket?.remoteAddress ?? null,
        userAgent: (params.req?.headers?.['user-agent'] as string) ?? null,
      },
    });
  }

  private assertUuid(value: string) {
    const trimmed = String(value ?? '').trim();
    if (!UUID_PATTERN.test(trimmed)) {
      throw new NotFoundException('Additional capture not found');
    }
    return trimmed;
  }

  private asObject(value: unknown): Record<string, any> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  }
}
