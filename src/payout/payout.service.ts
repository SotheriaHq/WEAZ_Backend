import { withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  AdminAuditAction,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  EmailPriority,
  LoginCodePurpose,
  PayoutStatus,
  Prisma,
} from '@prisma/client';
import { randomInt } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { PasswordService } from 'src/auth/helper/password.service';
import {
  burnSpentEmailCode,
  reserveEmailCodeAttempt,
} from 'src/auth/helper/email-code-attempts';
import { EmailService } from 'src/email/email.service';
import * as emailTemplates from 'src/email/email.templates';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import {
  BRAND_SETTLEMENT_CURRENCY,
  disputeFrozenAllocationSql,
  loadBrandPosition,
  loadOtherCurrencyEarnings,
} from 'src/finance/brand-position-query';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { assertBrandPayoutSafe } from 'src/finance/brand-financial-safety';
import { assertDestinationEligible } from 'src/payout/destination-ownership/destination-ownership.store';
import {
  reconcileLateSuccessAfterReleaseInTx,
  releasePayoutSourceReservations,
  sumReservedPayoutSourceAmount,
  verifyPaystackTransferForRelease,
} from 'src/finance/payout-reservation-release';
import { LedgerService } from 'src/finance/ledger.service';
import { lockPayoutSource } from 'src/admin/payouts/payout-transfer-query';
import { PrismaService } from '../prisma/prisma.service';
import { loadByIds } from '../common/bulk-read.util';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import {
  canonicalUserProfileSelect,
  resolveRequiredProfileField,
} from 'src/common/user-profile-source.helper';

import { refundAdjustedPayoutSources } from './refund-source-attribution';

const PAYOUT_CODE_TTL_MS = 10 * 60 * 1000;
const REFUND_REVERSAL_REFERENCE_TYPES = [
  'CustomOrderQueueRefund',
  'StandardOrderRefund',
  'CustomOrder',
  'Order',
] as const;
const PAYOUT_CODE_MAX_ATTEMPTS = 5;
const PAYOUT_CODE_RESEND_COOLDOWN_MS = 60 * 1000;

const PAYOUT_CODE_REJECTED_MESSAGE =
  'That code is not valid or has expired. Request a new payout code.';

export type PayoutChallengeResult = {
  challengeRequired: true;
  amount: number;
  expiresInSeconds: number;
  maxAttempts: number;
  resendAfterSeconds: number;
  emailHint: string;
  message: string;
};

@Injectable()
export class PayoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly standardOrderEscrowService: StandardOrderEscrowService,
    private readonly standardOrderFinanceSyncService: StandardOrderFinanceSyncService,
    private readonly customOrderFinanceSyncService: CustomOrderFinanceSyncService,
    private readonly passwordService: PasswordService,
    private readonly emailService: EmailService,
    private readonly brandBalanceService: BrandBalanceService,
    @Optional()
    private readonly adminAuditService?: AdminAuditService,
    @Optional()
    private readonly ledgerService?: LedgerService,
  ) {}

  private buyerName(buyer: any): string {
    return [
      resolveRequiredProfileField(buyer ?? {}, 'firstName'),
      resolveRequiredProfileField(buyer ?? {}, 'lastName'),
    ]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join(' ');
  }

  async findAll(brandId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;

    const [total, payouts] = await Promise.all([
      this.prisma.payout.count({ where: { brandId } }),
      this.prisma.payout.findMany({
        where: { brandId },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      items: payouts,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  async requestPayout(
    brandId: string,
    amount: number,
    actorUserId?: string | null,
  ): Promise<PayoutChallengeResult> {
    const userId = String(actorUserId ?? '').trim();
    if (!userId) {
      throw new BadRequestException(
        'Sign in again before requesting a payout.',
      );
    }

    if (amount < 5000) {
      throw new BadRequestException('Minimum payout amount is 5000');
    }

    await this.assertBrandExists(brandId);
    await this.assertPayoutAccountReadyForRequest(brandId);
    const destination = await assertDestinationEligible(this.prisma, brandId, null);
    await this.syncFinanceSources(brandId);
    const balance = await this.calculateAvailableBalance(brandId);

    if (amount > balance) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${balance}`,
      );
    }

    return this.issuePayoutChallenge(brandId, amount, userId, destination.revision);
  }

  async confirmPayoutRequest(
    brandId: string,
    submittedCode: string,
    actorUserId?: string | null,
  ) {
    const userId = String(actorUserId ?? '').trim();
    if (!userId) {
      throw new BadRequestException('Sign in again before requesting a payout.');
    }

    const now = new Date();
    const activeCode = await this.prisma.emailLoginCode.findFirst({
      where: {
        userId,
        purpose: LoginCodePurpose.PAYOUT_REQUEST,
        usedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (
      !activeCode ||
      !activeCode.pendingValue ||
      !(await reserveEmailCodeAttempt(
        this.prisma,
        activeCode.id,
        PAYOUT_CODE_MAX_ATTEMPTS,
        now,
      ))
    ) {
      throw new BadRequestException(PAYOUT_CODE_REJECTED_MESSAGE);
    }

    const valid = await this.passwordService
      .verifyPassword(activeCode.codeHash, String(submittedCode ?? '').trim())
      .catch(() => false);

    if (!valid) {
      const spent = await burnSpentEmailCode(
        this.prisma,
        activeCode.id,
        PAYOUT_CODE_MAX_ATTEMPTS,
        now,
      );
      throw new BadRequestException(
        spent
          ? 'Too many incorrect codes. Request a new payout code to try again.'
          : PAYOUT_CODE_REJECTED_MESSAGE,
      );
    }

    const authorised = this.parsePayoutChallengeValue(activeCode.pendingValue);
    if (!authorised || authorised.brandId !== brandId) {
      throw new BadRequestException(PAYOUT_CODE_REJECTED_MESSAGE);
    }

    const amount = authorised.amount;

    await this.assertPayoutAccountReadyForRequest(brandId);
    await this.syncFinanceSources(brandId);
    const balance = await this.calculateAvailableBalance(brandId);
    if (amount > balance) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${balance}`,
      );
    }

    return this.createPayoutRecord(
      brandId,
      amount,
      userId,
      activeCode.id,
      authorised.destinationRevision,
    );
  }

  private async createPayoutRecord(
    brandId: string,
    amount: number,
    actorUserId: string,
    challengeCodeId: string,
    destinationRevision: number | null,
  ) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      const claimed = await tx.emailLoginCode.updateMany({
        where: {
          id: challengeCodeId,
          usedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException(PAYOUT_CODE_REJECTED_MESSAGE);
      }

      return this.writePayoutRow(tx, brandId, amount, actorUserId, destinationRevision);
    });
  }

  private async writePayoutRow(
    tx: Prisma.TransactionClient,
    brandId: string,
    amount: number,
    actorUserId?: string | null,
    authorisedRevision: number | null = null,
  ) {
    await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${brandId}::uuid FOR UPDATE`;
    const destination = await assertDestinationEligible(tx, brandId, authorisedRevision);
    const refreshedBalance = await this.calculateAvailableBalance(brandId, tx);
    if (amount > refreshedBalance) {
      throw new BadRequestException(
        `Insufficient balance. Available: ${refreshedBalance}`,
      );
    }

    const payoutId = uuidv4();
    const payout = await tx.payout.create({
      data: {
        id: payoutId,
        brandId,
        amount,
        currency: 'NGN',
        status: PayoutStatus.PENDING_APPROVAL,
        destinationRevision: destination.revision,
        destinationOwnershipId: destination.ownershipId,
      },
    });

    await this.reserveLedgerSources(
      tx,
      brandId,
      payoutId,
      amount,
      payout.currency,
    );
    if (actorUserId) {
      await this.adminAuditService?.safeLogInTransaction(tx, {
        actorUserId,
        action: 'BRAND_PAYOUT_REQUEST' as AdminAuditAction,
        targetType: 'Payout',
        targetId: payout.id,
        metadata: {
          brandId,
          currency: payout.currency,
          status: payout.status,
          authorisedBy: 'EMAIL_OTP',
        },
        newState: {
          amount: payout.amount,
          currency: payout.currency,
          status: payout.status,
        },
      });
    }
    return payout;
  }

  private async issuePayoutChallenge(
    brandId: string,
    amount: number,
    userId: string,
    destinationRevision: number,
  ): Promise<PayoutChallengeResult> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, isEmailVerified: true },
    });

    if (!user?.email) {
      throw new BadRequestException('Sign in again before requesting a payout.');
    }

    if (!user.isEmailVerified) {
      throw new BadRequestException({
        code: 'PAYOUT_EMAIL_NOT_VERIFIED',
        message:
          'Verify your email address before requesting a payout. ARU sends the payout confirmation code there.',
      });
    }

    const now = new Date();

    const recent = await this.prisma.emailLoginCode.findFirst({
      where: {
        userId,
        purpose: LoginCodePurpose.PAYOUT_REQUEST,
        usedAt: null,
        expiresAt: { gt: now },
        createdAt: { gt: new Date(now.getTime() - PAYOUT_CODE_RESEND_COOLDOWN_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });

    if (recent) {
      const waitSeconds = Math.max(
        1,
        Math.ceil(
          (recent.createdAt.getTime() + PAYOUT_CODE_RESEND_COOLDOWN_MS - now.getTime()) / 1000,
        ),
      );
      throw new BadRequestException({
        code: 'PAYOUT_CODE_COOLDOWN',
        message: `A payout code was just sent to your email. Ask for another in ${waitSeconds}s.`,
      });
    }

    const code = this.generatePayoutCode();
    const codeHash = await this.passwordService.hashPassword(code);
    const expiresAt = new Date(now.getTime() + PAYOUT_CODE_TTL_MS);

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.emailLoginCode.updateMany({
        where: {
          userId,
          purpose: LoginCodePurpose.PAYOUT_REQUEST,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      await tx.emailLoginCode.create({
        data: {
          id: uuidv4(),
          userId,
          purpose: LoginCodePurpose.PAYOUT_REQUEST,
          codeHash,
          pendingValue: this.buildPayoutChallengeValue(brandId, amount, destinationRevision),
          expiresAt,
        },
      });
    });

    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { name: true },
    });

    const emailContent = emailTemplates.payoutRequestCodeEmail(
      code,
      this.formatPayoutAmount(amount),
      brand?.name || 'your brand',
      this.emailService.getAppName(),
    );

    await this.emailService.send(
      user.email,
      emailContent.subject,
      emailContent.html,
      emailContent.text,
      {
        recipientUserId: user.id,
        priority: EmailPriority.P0_SECURITY,
        dispatchImmediately: true,
      },
    );

    return {
      challengeRequired: true,
      amount,
      expiresInSeconds: Math.floor(PAYOUT_CODE_TTL_MS / 1000),
      maxAttempts: PAYOUT_CODE_MAX_ATTEMPTS,
      resendAfterSeconds: Math.floor(PAYOUT_CODE_RESEND_COOLDOWN_MS / 1000),
      emailHint: this.maskEmailForHint(user.email),
      message: 'Enter the 6-digit code we emailed you to release this payout.',
    };
  }

  private generatePayoutCode(): string {
    return randomInt(0, 1_000_000).toString().padStart(6, '0');
  }

  private buildPayoutChallengeValue(
    brandId: string,
    amount: number,
    destinationRevision: number,
  ): string {
    return `${brandId}|${amount.toFixed(2)}|r${destinationRevision}`;
  }

  private parsePayoutChallengeValue(
    value: string,
  ): { brandId: string; amount: number; destinationRevision: number | null } | null {
    const [brandId, rawAmount, rawRevision, extra] = String(value ?? '').split('|');
    const amount = Number(rawAmount);
    if (!brandId || !Number.isFinite(amount) || amount <= 0 || extra !== undefined) return null;
    if (rawRevision === undefined) return { brandId, amount, destinationRevision: null };
    const match = /^r([1-9][0-9]{0,8})$/.exec(rawRevision);
    if (!match) return null;
    return { brandId, amount, destinationRevision: Number(match[1]) };
  }

  private formatPayoutAmount(amount: number): string {
    return `₦${amount.toLocaleString('en-NG', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }

  private maskEmailForHint(email: string): string {
    const [local, domain] = String(email).split('@');
    if (!domain) return '';
    const head = local.slice(0, local.length <= 2 ? 1 : 2);
    return `${head}${'*'.repeat(3)}@${domain}`;
  }

  async getOverview(brandId: string) {
    await this.assertBrandExists(brandId);
    await this.syncFinanceSources(brandId);
    const {
      availableBalance,
      releasedBalance,
      reservedPayoutBalance,
      paidOutBalance,
      frozenForDispute,
      ledgerBalance,
    } = await this.calculateBalanceSnapshot(brandId);

    const [
      orderStats,
      customOrderStats,
      activeEscrowHolds,
      queuedCustomAllocations,
      debt,
      queuedCaptures,
      pendingRefunds,
      otherCurrencyEarnings,
    ] = await Promise.all([
      this.prisma.order.aggregate({
        where: { brandId, paymentStatus: 'PAID' },
        _count: { id: true },
      }),
      (this.prisma as any).customOrder.aggregate({
        where: { brandId, paymentStatus: 'PAID' },
        _count: { id: true },
      }),
      this.prisma.escrowHold.count({
        where: {
          brandId,
          status: { in: ['HELD', 'PARTIALLY_RELEASED', 'FROZEN'] as any },
        },
      }),
      this.prisma.customOrderLedgerAllocation.count({
        where: {
          customOrder: { brandId },
          status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          paidOutAt: null,
          payoutId: null,
        },
      }),
      this.brandBalanceService.getDebtSnapshot(brandId),
      this.prisma.customOrderLedgerAllocation.aggregate({ where: { customOrder: { brandId, lane: { in: ['PENDING', 'UP_NEXT'] } }, allocationType: 'PLACEMENT_CAPTURE', status: 'HELD' }, _sum: { amount: true }, _count: true }),
      this.prisma.customOrderQueueRefund.aggregate({ where: { customOrder: { brandId }, status: { not: 'SETTLED' } }, _sum: { amount: true } }),
      loadOtherCurrencyEarnings(this.prisma, brandId, BRAND_SETTLEMENT_CURRENCY),
    ]);

    return {
      currency: BRAND_SETTLEMENT_CURRENCY,
      otherCurrencyEarnings: otherCurrencyEarnings.map((row) => ({
        currency: row.currency,
        amount: new Prisma.Decimal(row.amount).toNumber(),
      })),
      availableBalance,
      releasedBalance,
      reservedPayoutBalance,
      paidOutBalance,
      frozenForDispute,
      incomingCredits: releasedBalance,
      totalOrders:
        (orderStats._count?.id ?? 0) + (customOrderStats._count?.id ?? 0),
      activeEscrowHolds,
      queuedCustomAllocations,
      queuedCustomHeldAmount: Number(queuedCaptures._sum.amount ?? 0),
      queuedCustomOrderCount: queuedCaptures._count,
      pendingRefundAmount: Number(pendingRefunds._sum.amount ?? 0),
      // Money frozen for a dispute is still the brand's: only a negative
      // ledger position is a real debt.
      negativeBalance: ledgerBalance < 0,
      outstandingDebt: debt.outstanding,
      inDebt: debt.inDebt,
      debtCount: debt.count,
      debtOldestAt: debt.oldestAt,
    };
  }

  async listIncomingTransactions(brandId: string, page = 1, limit = 20) {
    await this.assertBrandExists(brandId);
    await this.syncFinanceSources(brandId);
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const skip = (safePage - 1) * safeLimit;
    const ledgerFetchLimit = Math.min(100, skip + safeLimit);
    // Credits are the money released to the brand. A refund that takes back
    // money already released posts a REVERSAL debit on the same wallet; list
    // it too, so the rows add up to the Released total.
    const incomingEntryWhere = {
      account: {
        entityType: 'BRAND',
        entityId: brandId,
        subType: 'BRAND_AVAILABLE',
      },
      OR: [
        { direction: 'CREDIT' },
        {
          direction: 'DEBIT',
          amount: { gt: 0 },
          transaction: {
            type: 'REVERSAL',
            referenceType: { in: [...REFUND_REVERSAL_REFERENCE_TYPES] },
          },
        },
      ],
    };

    const [entries, entryTotal, fallbackCustomAllocations] =
      await Promise.all([
        (this.prisma as any).ledgerEntry.findMany({
          where: incomingEntryWhere,
          orderBy: { createdAt: 'desc' },
          take: ledgerFetchLimit,
          include: {
            account: {
              select: {
                code: true,
                name: true,
              },
            },
            transaction: {
              select: {
                id: true,
                type: true,
                description: true,
                referenceType: true,
                referenceId: true,
                totalAmount: true,
                currency: true,
                createdAt: true,
                metadata: true,
                entries: {
                  select: {
                    direction: true,
                    amount: true,
                    account: {
                      select: {
                        subType: true,
                        entityId: true,
                      },
                    },
                  },
                },
              },
            },
          },
        }),
        (this.prisma as any).ledgerEntry.count({
          where: incomingEntryWhere,
        }),
        this.prisma.customOrderLedgerAllocation.findMany({
          where: {
            customOrder: { brandId },
            status: {
              in: [
                CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                CustomOrderLedgerAllocationStatus.PAID_OUT,
              ],
            },
          },
          orderBy: [{ eligibleAt: 'desc' }, { createdAt: 'desc' }],
          take: 40,
          select: {
            id: true,
            allocationType: true,
            amount: true,
            commissionAmount: true,
            netBrandAmount: true,
            currency: true,
            eligibleAt: true,
            paidOutAt: true,
            createdAt: true,
            customOrderId: true,
            customOrder: {
              select: {
                id: true,
                sourceTitleSnapshot: true,
                buyer: {
                  select: {
                    userProfile: { select: canonicalUserProfileSelect },
                    username: true,
                  },
                },
              },
            },
          },
        }),
      ]);

    const reversalOrderRefs =
      await this.resolveRefundReversalOrderRefs(entries);
    const orderRefFor = (
      entry: any,
    ): { referenceType: string | null; referenceId: string | null } => {
      const transaction = entry.transaction;
      if (entry.direction === 'DEBIT') {
        const ref = reversalOrderRefs.get(String(transaction?.id ?? ''));
        if (ref) return ref;
      }
      return {
        referenceType: transaction?.referenceType ?? null,
        referenceId: transaction?.referenceId ?? null,
      };
    };

    const orderIds: string[] = [
      ...new Set<string>(
        entries
          .map(orderRefFor)
          .filter((ref) => ref.referenceType === 'Order' && ref.referenceId)
          .map((ref) => String(ref.referenceId)),
      ),
    ];
    const customOrderIds: string[] = [
      ...new Set<string>(
        entries
          .map(orderRefFor)
          .filter(
            (ref) => ref.referenceType === 'CustomOrder' && ref.referenceId,
          )
          .map((ref) => String(ref.referenceId)),
      ),
    ];

    const [orders, customOrders] = await Promise.all([
      orderIds.length > 0
        ? this.prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              customerName: true,
              orderItems: {
                take: 1,
                select: {
                  nameAtPurchase: true,
                },
              },
            },
          })
        : Promise.resolve([]),
      customOrderIds.length > 0
        ? this.prisma.customOrder.findMany({
            where: { id: { in: customOrderIds } },
            select: {
              id: true,
              sourceTitleSnapshot: true,
              buyer: {
                select: {
                  userProfile: { select: canonicalUserProfileSelect },
                  username: true,
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const orderById = new Map<
      string,
      { title: string; counterparty: string | null }
    >(
      orders.map((order) => {
        const firstItem = order.orderItems[0];
        return [
          order.id,
          {
            title:
              (typeof firstItem?.nameAtPurchase === 'string' &&
                firstItem.nameAtPurchase.trim()) ||
              `Order #${order.id.slice(0, 8).toUpperCase()}`,
            counterparty: order.customerName,
          },
        ] as const;
      }),
    );

    const customOrderById = new Map<
      string,
      { title: string; counterparty: string | null }
    >(
      customOrders.map((order: any) => {
        const buyerName = this.buyerName(order?.buyer);

        return [
          String(order.id),
          {
            title:
              (typeof order?.sourceTitleSnapshot === 'string' &&
                order.sourceTitleSnapshot.trim()) ||
              `Custom Order #${String(order.id).slice(0, 8).toUpperCase()}`,
            counterparty:
              buyerName || String(order?.buyer?.username || 'Buyer'),
          },
        ] as const;
      }),
    );

    const ledgerCustomReleaseKeys = new Set<string>();
    for (const entry of entries) {
      const transaction = entry.transaction;
      if (
        entry.direction === 'DEBIT' ||
        String(transaction?.referenceType || '') !== 'CustomOrder' ||
        !transaction?.referenceId
      ) {
        continue;
      }

      const stage = this.resolveReleaseStage(transaction?.description);
      ledgerCustomReleaseKeys.add(
        `${String(transaction.referenceId)}:${stage}`,
      );
    }

    const ledgerItems = entries.map((entry: any) => {
      const transaction = entry.transaction;
      if (entry.direction === 'DEBIT') {
        const ref = orderRefFor(entry);
        const meta =
          ref.referenceType === 'Order'
            ? orderById.get(String(ref.referenceId))
            : ref.referenceType === 'CustomOrder'
              ? customOrderById.get(String(ref.referenceId))
              : null;
        return this.buildRefundReversalRow({
          id: entry.id,
          netAmount: Number(entry.amount ?? 0),
          commissionAmount: Array.isArray(transaction?.entries)
            ? transaction.entries
                .filter(
                  (line: any) =>
                    line.direction === 'DEBIT' &&
                    line.account?.subType === 'PLATFORM_COMMISSION',
                )
                .reduce(
                  (sum: number, line: any) => sum + Number(line.amount ?? 0),
                  0,
                )
            : 0,
          balanceAfter: Number(entry.balanceAfter ?? 0),
          currency: transaction?.currency ?? 'NGN',
          createdAt: entry.createdAt,
          transactionId: transaction?.id ?? null,
          referenceType: ref.referenceType,
          referenceId: ref.referenceId,
          title: meta?.title ?? null,
          counterparty: meta?.counterparty ?? null,
          metadata: transaction?.metadata ?? Prisma.JsonNull,
        });
      }
      const referenceType = String(transaction?.referenceType || '');
      const referenceId = String(transaction?.referenceId || '');
      const orderMeta =
        referenceType === 'Order'
          ? orderById.get(referenceId)
          : referenceType === 'CustomOrder'
            ? customOrderById.get(referenceId)
            : null;

      return {
        id: entry.id,
        amount: Number(entry.amount ?? 0),
        grossAmount: this.roundMoney(
          Number(transaction?.totalAmount ?? entry.amount ?? 0),
        ),
        commissionAmount: this.roundMoney(
          Array.isArray(transaction?.entries)
            ? transaction.entries
                .filter(
                  (line: any) =>
                    line.direction === 'CREDIT' &&
                    line.account?.subType === 'PLATFORM_COMMISSION',
                )
                .reduce(
                  (sum: number, line: any) => sum + Number(line.amount ?? 0),
                  0,
                )
            : 0,
        ),
        netAmount: this.roundMoney(Number(entry.amount ?? 0)),
        balanceAfter: Number(entry.balanceAfter ?? 0),
        currency: transaction?.currency ?? 'NGN',
        createdAt: entry.createdAt,
        transactionId: transaction?.id ?? null,
        transactionType: transaction?.type ?? null,
        description: transaction?.description ?? null,
        referenceType: transaction?.referenceType ?? null,
        referenceId: transaction?.referenceId ?? null,
        title:
          orderMeta?.title ??
          transaction?.description ??
          'Incoming transaction',
        counterparty: orderMeta?.counterparty ?? null,
        stage:
          String(transaction?.type || '').toUpperCase() === 'ESCROW_RELEASE'
            ? this.resolveReleaseStage(transaction?.description)
            : 'PAYMENT',
        metadata: transaction?.metadata ?? Prisma.JsonNull,
        direction: 'CREDIT' as const,
      };
    });

    const customFallbackItems = fallbackCustomAllocations
      .filter((allocation) => {
        const stage = this.mapCustomAllocationStage(allocation.allocationType);
        return !ledgerCustomReleaseKeys.has(
          `${allocation.customOrderId}:${stage}`,
        );
      })
      .map((allocation) => {
        const buyerName = [
          resolveRequiredProfileField(
            allocation.customOrder?.buyer ?? {},
            'firstName',
          ),
          resolveRequiredProfileField(
            allocation.customOrder?.buyer ?? {},
            'lastName',
          ),
        ]
          .map((value) => String(value || '').trim())
          .filter(Boolean)
          .join(' ');

        const stage = this.mapCustomAllocationStage(allocation.allocationType);
        return {
          id: allocation.id,
          amount: this.roundMoney(Number(allocation.netBrandAmount ?? 0)),
          grossAmount: this.roundMoney(Number(allocation.amount ?? 0)),
          commissionAmount: this.roundMoney(
            Number(allocation.commissionAmount ?? 0),
          ),
          netAmount: this.roundMoney(Number(allocation.netBrandAmount ?? 0)),
          balanceAfter: 0,
          currency: allocation.currency || 'NGN',
          createdAt:
            allocation.eligibleAt ??
            allocation.paidOutAt ??
            allocation.createdAt,
          transactionId: null,
          transactionType: 'ESCROW_RELEASE',
          description:
            stage === 'ACCEPTED_RELEASE'
              ? `Immediate custom-order release for ${allocation.customOrderId.slice(0, 8).toUpperCase()}`
              : `Final custom-order release for ${allocation.customOrderId.slice(0, 8).toUpperCase()}`,
          referenceType: 'CustomOrder',
          referenceId: allocation.customOrderId,
          title:
            allocation.customOrder?.sourceTitleSnapshot ||
            `Custom Order #${allocation.customOrderId.slice(0, 8).toUpperCase()}`,
          counterparty:
            buyerName ||
            String(allocation.customOrder?.buyer?.username || 'Buyer'),
          stage,
          metadata: null,
          direction: 'CREDIT' as const,
        };
      });

    const derivedReversalItems = await this.buildDerivedAllocationReversalRows(
      brandId,
      ledgerCustomReleaseKeys,
      customOrderById,
    );

    const allItems = [
      ...ledgerItems,
      ...customFallbackItems,
      ...derivedReversalItems,
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const total = Math.max(
      Number(entryTotal || 0) +
        customFallbackItems.length +
        derivedReversalItems.length,
      allItems.length,
    );

    return {
      items: allItems.slice(skip, skip + safeLimit),
      total,
      page: safePage,
      totalPages: Math.ceil(total / safeLimit) || 1,
    };
  }

  async listHeldFunds(brandId: string, page = 1, limit = 20) {
    await this.assertBrandExists(brandId);
    await this.syncFinanceSources(brandId);
    const safePage = Math.max(1, Number(page) || 1);
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
    const skip = (safePage - 1) * safeLimit;

    const [standardHolds, customHeldAllocations, customAcceptanceAllocations, queueCaptures] =
      await Promise.all([
        this.prisma.escrowHold.findMany({
          where: {
            brandId,
            status: { in: ['HELD', 'PARTIALLY_RELEASED', 'FROZEN'] as any },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            orderId: true,
            totalAmount: true,
            commissionAmount: true,
            netBrandAmount: true,
            currency: true,
            status: true,
            firstReleaseAmount: true,
            firstReleaseNetAmount: true,
            secondReleaseAmount: true,
            secondReleaseNetAmount: true,
            firstReleasedAt: true,
            secondReleaseEligibleAt: true,
            secondReleaseCondition: true,
            frozenReason: true,
            createdAt: true,
            order: {
              select: {
                id: true,
                customerName: true,
              },
            },
          },
        }),
        this.prisma.customOrderLedgerAllocation.findMany({
          where: {
            customOrder: { brandId },
            allocationType:
              CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            status: CustomOrderLedgerAllocationStatus.HELD,
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            customOrderId: true,
            amount: true,
            commissionAmount: true,
            netBrandAmount: true,
            currency: true,
            createdAt: true,
            customOrder: {
              select: {
                sourceTitleSnapshot: true,
                buyer: {
                  select: {
                    userProfile: { select: canonicalUserProfileSelect },
                    username: true,
                  },
                },
              },
            },
          },
        }),
        this.prisma.customOrderLedgerAllocation.findMany({
          where: {
            customOrder: { brandId },
            allocationType:
              CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
            status: {
              in: [
                CustomOrderLedgerAllocationStatus.HELD,
                CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
                CustomOrderLedgerAllocationStatus.PAID_OUT,
              ],
            },
          },
          orderBy: [{ customOrderId: 'asc' }, { createdAt: 'asc' }],
          select: {
            customOrderId: true,
            amount: true,
            commissionAmount: true,
            netBrandAmount: true,
            status: true,
          },
        }),
        this.prisma.customOrderLedgerAllocation.findMany({ where: { customOrder: { brandId, lane: { in: ['PENDING', 'UP_NEXT'] } }, allocationType: 'PLACEMENT_CAPTURE', status: 'HELD' }, orderBy: { createdAt: 'desc' }, take: Math.min(1000, skip + safeLimit), include: { customOrder: { select: { lane: true, jumpFeeAmount: true, sourceTitleSnapshot: true, buyer: { select: { userProfile: { select: canonicalUserProfileSelect }, username: true } } } } } }),
      ]);

    const acceptanceAllocationByCustomOrderId = new Map<
      string,
      (typeof customAcceptanceAllocations)[number]
    >();
    for (const allocation of customAcceptanceAllocations) {
      if (!acceptanceAllocationByCustomOrderId.has(allocation.customOrderId)) {
        acceptanceAllocationByCustomOrderId.set(
          allocation.customOrderId,
          allocation,
        );
      }
    }

    const items = [
      ...queueCaptures.map(allocation => ({
        id: allocation.id, holdType: 'CUSTOM_ORDER', referenceId: allocation.customOrderId,
        title: allocation.customOrder.sourceTitleSnapshot || 'Custom order',
        counterparty: allocation.customOrder.buyer.username || 'Buyer', currency: allocation.currency,
        grossAmount: Number(allocation.amount), commissionAmount: 0, netBrandAmount: 0,
        releasedGrossAmount: 0, releasedNetAmount: 0, heldGrossAmount: Number(allocation.amount), heldNetAmount: 0,
        status: 'HELD', nextReleaseAt: null, releaseCondition: 'QUEUE_ACTIVATION', frozenReason: null,
        canRequestManualRelease: false, createdAt: allocation.createdAt,
        queueLane: allocation.customOrder.lane, queueJumpHeldAmount: Number(allocation.customOrder.jumpFeeAmount),
      })),
      ...standardHolds.map((hold) => ({
        id: hold.id,
        holdType: 'STANDARD_ORDER',
        referenceId: hold.orderId,
        title: hold.order?.id
          ? `Order #${hold.order.id.slice(0, 8).toUpperCase()}`
          : 'Standard order hold',
        counterparty: hold.order?.customerName ?? 'Buyer',
        currency: hold.currency,
        grossAmount: this.roundMoney(Number(hold.totalAmount ?? 0)),
        commissionAmount: this.roundMoney(Number(hold.commissionAmount ?? 0)),
        netBrandAmount: this.roundMoney(Number(hold.netBrandAmount ?? 0)),
        releasedGrossAmount: this.roundMoney(
          hold.firstReleasedAt ? Number(hold.firstReleaseAmount ?? 0) : 0,
        ),
        releasedNetAmount: this.roundMoney(
          hold.firstReleasedAt ? Number(hold.firstReleaseNetAmount ?? 0) : 0,
        ),
        heldGrossAmount: this.roundMoney(Number(hold.secondReleaseAmount ?? 0)),
        heldNetAmount: this.roundMoney(
          Number(hold.secondReleaseNetAmount ?? 0),
        ),
        status: hold.status,
        nextReleaseAt: hold.secondReleaseEligibleAt,
        releaseCondition: hold.secondReleaseCondition,
        frozenReason: hold.frozenReason ?? null,
        canRequestManualRelease:
          hold.status !== 'FROZEN' &&
          hold.status !== 'RELEASED' &&
          Boolean(hold.orderId),
        createdAt: hold.createdAt,
      })),
      ...customHeldAllocations.map((allocation) => {
        const buyerName = [
          resolveRequiredProfileField(
            allocation.customOrder?.buyer ?? {},
            'firstName',
          ),
          resolveRequiredProfileField(
            allocation.customOrder?.buyer ?? {},
            'lastName',
          ),
        ]
          .map((value) => String(value || '').trim())
          .filter(Boolean)
          .join(' ');

        const acceptanceAllocation =
          acceptanceAllocationByCustomOrderId.get(allocation.customOrderId) ??
          null;
        const acceptanceStatus = acceptanceAllocation?.status ?? null;
        const acceptanceGrossAmount = Number(acceptanceAllocation?.amount ?? 0);
        const acceptanceCommissionAmount = Number(
          acceptanceAllocation?.commissionAmount ?? 0,
        );
        const acceptanceNetAmount = Number(
          acceptanceAllocation?.netBrandAmount ?? 0,
        );
        const acceptanceIsReleased =
          acceptanceStatus ===
            CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE ||
          acceptanceStatus === CustomOrderLedgerAllocationStatus.PAID_OUT;
        const acceptanceIsHeld =
          acceptanceStatus === CustomOrderLedgerAllocationStatus.HELD;
        const finalGrossAmount = Number(allocation.amount ?? 0);
        const finalCommissionAmount = Number(allocation.commissionAmount ?? 0);
        const finalNetAmount = Number(allocation.netBrandAmount ?? 0);

        const releasedGrossAmount = acceptanceIsReleased
          ? acceptanceGrossAmount
          : 0;
        const releasedNetAmount = acceptanceIsReleased
          ? acceptanceNetAmount
          : 0;
        const heldGrossAmount =
          finalGrossAmount + (acceptanceIsHeld ? acceptanceGrossAmount : 0);
        const heldNetAmount =
          finalNetAmount + (acceptanceIsHeld ? acceptanceNetAmount : 0);
        const grossAmount = acceptanceGrossAmount + finalGrossAmount;
        const commissionAmount =
          acceptanceCommissionAmount + finalCommissionAmount;
        const netBrandAmount = this.roundMoney(
          releasedNetAmount + heldNetAmount,
        );

        return {
          id: allocation.id,
          holdType: 'CUSTOM_ORDER',
          referenceId: allocation.customOrderId,
          title:
            allocation.customOrder?.sourceTitleSnapshot ||
            `Custom Order #${allocation.customOrderId.slice(0, 8).toUpperCase()}`,
          counterparty:
            buyerName ||
            String(allocation.customOrder?.buyer?.username || 'Buyer'),
          currency: allocation.currency || 'NGN',
          grossAmount: this.roundMoney(grossAmount),
          commissionAmount: this.roundMoney(commissionAmount),
          netBrandAmount,
          releasedGrossAmount: this.roundMoney(releasedGrossAmount),
          releasedNetAmount: this.roundMoney(releasedNetAmount),
          heldGrossAmount: this.roundMoney(heldGrossAmount),
          heldNetAmount: this.roundMoney(heldNetAmount),
          status: 'HELD',
          nextReleaseAt: null,
          releaseCondition: 'BUYER_DELIVERY_CONFIRMED',
          frozenReason: null,
          canRequestManualRelease: false,
          createdAt: allocation.createdAt,
        };
      }),
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    return {
      items: items.slice(skip, skip + safeLimit),
      total: items.length,
      page: safePage,
      totalPages: Math.ceil(items.length / safeLimit),
    };
  }

  private async calculateAvailableBalance(
    brandId: string,
    client: Pick<Prisma.TransactionClient, '$queryRaw' | 'order'> = this.prisma,
  ): Promise<number> {
    const snapshot = await this.calculateBalanceSnapshot(brandId, client);
    return snapshot.availableBalance;
  }

  private async calculateBalanceSnapshot(
    brandId: string,
    client: Pick<Prisma.TransactionClient, '$queryRaw' | 'order'> = this.prisma,
  ) {
    const position = await loadBrandPosition(client, brandId, BRAND_SETTLEMENT_CURRENCY);

    return {
      availableBalance: position.position.toNumber(),
      releasedBalance: position.released.toNumber(),
      reservedPayoutBalance: position.reserved.toNumber(),
      paidOutBalance: position.paidOut.toNumber(),
      frozenForDispute: position.frozenForDispute.toNumber(),
      ledgerBalance: position.ledgerPosition.toNumber(),
    };
  }

  private async syncFinanceSources(brandId: string) {
    await Promise.all([
      this.repairStandardOrdersMissingHolds(brandId),
      this.customOrderFinanceSyncService.ensureSettlementsForBrand(brandId, 25),
    ]);
  }

  private async repairStandardOrdersMissingHolds(brandId: string) {
    const missingHolds = await this.prisma.order.findMany({
      where: {
        brandId,
        paymentStatus: 'PAID',
        paymentReference: { not: null },
        escrowHold: { is: null },
      },
      select: { id: true },
      take: 50,
    });

    if (missingHolds.length === 0) {
      return;
    }

    await this.standardOrderFinanceSyncService.syncPaidOrdersByOrderIds(
      missingHolds.map((order) => order.id),
    );
  }

  private async reserveLedgerSources(
    tx: Prisma.TransactionClient,
    brandId: string,
    payoutId: string,
    requestedAmount: number,
    currency: string,
  ) {
    const reservedStatuses = [
      ...this.getReservedPayoutStatuses(),
      PayoutStatus.PAID,
    ];
    const creditEntries = await (tx as any).ledgerEntry.findMany({
      where: {
        direction: 'CREDIT',
        account: {
          entityType: 'BRAND',
          entityId: brandId,
          subType: 'BRAND_AVAILABLE',
        },
        transaction: {
          currency,
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        amount: true,
        balanceAfter: true,
        createdAt: true,
        account: { select: { code: true, currency: true, type: true } },
        transaction: {
          select: {
            id: true,
            idempotencyKey: true,
            type: true,
            referenceType: true,
            referenceId: true,
            description: true,
          },
        },
        payoutSourceAllocations: {
          where: {
            payout: {
              status: { in: reservedStatuses },
            },
          },
          select: {
            amount: true,
          },
        },
      },
    });

    // Credits from a custom order whose released money is frozen for an open
    // dispute cannot fund a payout.
    const frozenRows = await tx.$queryRaw<Array<{ customOrderId: string }>>(
      Prisma.sql`
        SELECT DISTINCT a."customOrderId"
        FROM "CustomOrderLedgerAllocation" a
        JOIN "CustomOrder" c ON c.id = a."customOrderId"
        WHERE c."brandId" = ${brandId}::uuid AND a.currency = ${currency}
          AND ${disputeFrozenAllocationSql('a')}
      `,
    );
    const frozenOrderIds = new Set(
      (Array.isArray(frozenRows) ? frozenRows : [])
        .map((row) => String(row?.customOrderId ?? ''))
        .filter(Boolean),
    );

    const refundAdjusted = await refundAdjustedPayoutSources(
      tx, brandId, currency, payoutId, creditEntries, frozenOrderIds, requestedAmount,
    );

    let remaining = this.roundMoney(requestedAmount);
    const selectedEntries: Array<{ entry: (typeof creditEntries)[number]; amount: number }> = [];
    const rows: Array<{
      payoutId: string;
      ledgerEntryId: string;
      amount: Prisma.Decimal;
      currency: string;
      escrowHoldId?: string | null;
      releaseStage?: 'SHIPMENT_PORTION' | 'FINAL_PORTION';
    }> = [];

    for (const entry of creditEntries) {
      if (
        frozenOrderIds.size > 0 &&
        String(entry.transaction?.referenceType ?? '') === 'CustomOrder' &&
        frozenOrderIds.has(String(entry.transaction?.referenceId ?? ''))
      ) {
        continue;
      }
      const alreadyReserved = this.roundMoney(
        (entry.payoutSourceAllocations ?? []).reduce(
          (sum: number, allocation: { amount: Prisma.Decimal }) =>
            sum + Number(allocation.amount ?? 0),
          0,
        ),
      );
      const available = this.roundMoney(
        refundAdjusted ? Number(refundAdjusted.get(entry.id)?.available ?? 0) : Number(entry.amount ?? 0) - alreadyReserved,
      );
      if (available <= 0) {
        continue;
      }

      const toReserve = this.roundMoney(Math.min(available, remaining));
      if (toReserve <= 0) {
        continue;
      }

      selectedEntries.push({ entry, amount: toReserve });

      remaining = this.roundMoney(remaining - toReserve);
      if (remaining <= 0) {
        break;
      }
    }

    if (remaining > 0) {
      throw new BadRequestException(
        `Exact payout source reservation failed. Reservable balance is ${this.roundMoney(
          requestedAmount - remaining,
        )}.`,
      );
    }

    const orderIds = selectedEntries
      .filter(({ entry }) => String(entry.transaction?.referenceType ?? '').trim().toUpperCase() === 'ORDER')
      .map(({ entry }) => String(entry.transaction?.referenceId ?? '').trim())
      .filter(Boolean);
    const holdsByOrderId = await loadByIds(orderIds, async (ids) => {
      const holds = await tx.escrowHold.findMany({
        where: { orderId: { in: ids } },
        select: { id: true, orderId: true, firstReleasedAt: true },
      });
      return holds.map((hold) => ({ ...hold, id: hold.orderId, escrowHoldId: hold.id }));
    });
    for (const { entry, amount } of selectedEntries) {
      const metadata = refundAdjusted ? refundAdjusted.get(entry.id) : this.resolveEscrowSourceForLedgerEntry({
        referenceType: entry.transaction?.referenceType,
        referenceId: entry.transaction?.referenceId,
        description: entry.transaction?.description,
      }, holdsByOrderId);
      if (!metadata) throw new BadRequestException('Payout source attribution requires reconciliation. No payout was reserved.');
      rows.push({ payoutId, ledgerEntryId: entry.id, amount: new Prisma.Decimal(amount.toFixed(2)),
        currency, escrowHoldId: metadata.escrowHoldId, releaseStage: metadata.releaseStage });
    }

    if (rows.length === 0) {
      throw new BadRequestException(
        'No payout source allocations were available to reserve',
      );
    }

    await (tx as any).payoutLedgerSourceAllocation.createMany({
      data: rows.map((row) => ({
        payoutId: row.payoutId,
        ledgerEntryId: row.ledgerEntryId,
        amount: row.amount,
        currency: row.currency,
        escrowHoldId: row.escrowHoldId ?? null,
        releaseStage: row.releaseStage ?? null,
      })),
    });
  }

  private resolveEscrowSourceForLedgerEntry(
    params: {
      referenceType?: string | null;
      referenceId?: string | null;
      description?: string | null;
    },
    holdsByOrderId: ReadonlyMap<string, { escrowHoldId: string; firstReleasedAt: Date | null }>,
  ): {
    escrowHoldId: string | null;
    releaseStage: 'SHIPMENT_PORTION' | 'FINAL_PORTION' | null;
  } {
    if (
      String(params?.referenceType ?? '')
        .trim()
        .toUpperCase() !== 'ORDER'
    ) {
      return { escrowHoldId: null, releaseStage: null };
    }

    const orderId = String(params?.referenceId ?? '').trim();
    if (!orderId) {
      return { escrowHoldId: null, releaseStage: null };
    }

    const hold = holdsByOrderId.get(orderId);

    if (!hold) {
      return { escrowHoldId: null, releaseStage: null };
    }

    const description = String(params?.description ?? '').toLowerCase();
    if (description.includes('shipment')) {
      return { escrowHoldId: hold.escrowHoldId, releaseStage: 'SHIPMENT_PORTION' };
    }
    if (description.includes('final')) {
      return { escrowHoldId: hold.escrowHoldId, releaseStage: 'FINAL_PORTION' };
    }
    if (hold.firstReleasedAt) {
      return { escrowHoldId: hold.escrowHoldId, releaseStage: 'SHIPMENT_PORTION' };
    }

    return { escrowHoldId: hold.escrowHoldId, releaseStage: null };
  }

  async assertBrandOwnership(brandId: string, ownerId: string): Promise<void> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (!brand) throw new NotFoundException('Brand not found');
    if (brand.ownerId !== ownerId) {
      throw new BadRequestException('Not authorized for this brand');
    }
  }

  private async assertBrandExists(brandId: string): Promise<void> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: { id: true },
    });
    if (!brand) throw new NotFoundException('Brand not found');
  }

  private async assertPayoutAccountReadyForRequest(
    brandId: string,
  ): Promise<void> {
    await assertBrandPayoutSafe(this.prisma, brandId);
    const paymentAccount = await (
      this.prisma as any
    ).storePaymentAccount.findUnique({
      where: { brandId },
      select: {
        status: true,
        transferRecipientCode: true,
        transferRecipientActive: true,
      },
    });

    if (!paymentAccount) {
      throw new BadRequestException({
        code: 'PAYOUT_ACCOUNT_MISSING',
        message:
          'Add the bank account ARU should pay you into before requesting a payout.',
      });
    }

    if (String(paymentAccount.status || '').toUpperCase() !== 'ACTIVE') {
      throw new BadRequestException({
        code: 'PAYOUT_ACCOUNT_INACTIVE',
        message:
          'Your payout account is not active yet. Open your payout settings and confirm your bank details.',
      });
    }

    if (
      !paymentAccount.transferRecipientCode ||
      !paymentAccount.transferRecipientActive
    ) {
      throw new BadRequestException({
        code: 'PAYOUT_RECIPIENT_INACTIVE',
        message:
          'Your bank account still needs to be verified before ARU can pay into it. Open your payout settings to finish.',
      });
    }
  }

  /**
   * Maps each refund REVERSAL transaction in the list to the order it took
   * money back from, so its row shows the same title as the release it undoes.
   */
  private async resolveRefundReversalOrderRefs(entries: any[]) {
    const refs = new Map<
      string,
      { referenceType: 'Order' | 'CustomOrder'; referenceId: string }
    >();
    const debits = entries.filter(
      (entry: any) => entry.direction === 'DEBIT' && entry.transaction?.id,
    );
    if (debits.length === 0) return refs;
    const idsOf = (type: string) => [
      ...new Set<string>(
        debits
          .filter(
            (entry: any) =>
              entry.transaction?.referenceType === type &&
              entry.transaction?.referenceId,
          )
          .map((entry: any) => String(entry.transaction.referenceId)),
      ),
    ];
    const queueRefundIds = idsOf('CustomOrderQueueRefund');
    const standardRefundIds = idsOf('StandardOrderRefund');
    const [queueRefunds, standardRefunds] = await Promise.all([
      queueRefundIds.length > 0
        ? (this.prisma as any).customOrderQueueRefund.findMany({
            where: { id: { in: queueRefundIds } },
            select: { id: true, customOrderId: true },
          })
        : Promise.resolve([]),
      standardRefundIds.length > 0
        ? (this.prisma as any).standardOrderRefund.findMany({
            where: { id: { in: standardRefundIds } },
            select: { id: true, orderId: true },
          })
        : Promise.resolve([]),
    ]);
    const customOrderByQueueRefund = new Map<string, string>(
      queueRefunds.map((row: any) => [
        String(row.id),
        String(row.customOrderId),
      ]),
    );
    const orderByStandardRefund = new Map<string, string>(
      standardRefunds.map((row: any) => [String(row.id), String(row.orderId)]),
    );
    for (const entry of debits) {
      const transaction = entry.transaction;
      const referenceId = String(transaction.referenceId ?? '');
      let ref: {
        referenceType: 'Order' | 'CustomOrder';
        referenceId: string;
      } | null = null;
      if (transaction.referenceType === 'CustomOrder' && referenceId) {
        ref = { referenceType: 'CustomOrder', referenceId };
      } else if (transaction.referenceType === 'Order' && referenceId) {
        ref = { referenceType: 'Order', referenceId };
      } else if (transaction.referenceType === 'CustomOrderQueueRefund') {
        const customOrderId = customOrderByQueueRefund.get(referenceId);
        if (customOrderId) {
          ref = { referenceType: 'CustomOrder', referenceId: customOrderId };
        }
      } else if (transaction.referenceType === 'StandardOrderRefund') {
        const orderId = orderByStandardRefund.get(referenceId);
        if (orderId) ref = { referenceType: 'Order', referenceId: orderId };
      }
      if (ref) refs.set(String(transaction.id), ref);
    }
    return refs;
  }

  private buildRefundReversalRow(input: {
    id: string;
    netAmount: number;
    commissionAmount: number;
    balanceAfter: number;
    currency: string;
    createdAt: Date;
    transactionId: string | null;
    referenceType: string | null;
    referenceId: string | null;
    title: string | null;
    counterparty: string | null;
    metadata: unknown;
  }) {
    const net = this.roundMoney(Math.abs(input.netAmount));
    const commission = this.roundMoney(Math.abs(input.commissionAmount));
    const code = input.referenceId
      ? input.referenceId.slice(0, 8).toUpperCase()
      : null;
    return {
      id: input.id,
      amount: -net,
      grossAmount: -this.roundMoney(net + commission),
      commissionAmount: -commission,
      netAmount: -net,
      balanceAfter: input.balanceAfter,
      currency: input.currency,
      createdAt: input.createdAt,
      transactionId: input.transactionId,
      transactionType: 'REVERSAL',
      description: code ? `Refund reversal for ${code}` : 'Refund reversal',
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      title: input.title ?? 'Refund reversal',
      counterparty: input.counterparty,
      stage: 'REFUND_REVERSAL',
      metadata: input.metadata,
      direction: 'DEBIT' as const,
    };
  }

  /**
   * Some refund paths take a released custom-order allocation back by marking
   * it REVERSED without posting a wallet debit. Released already leaves it
   * out; derive the matching minus row from the allocation itself, once,
   * when its release credit is in the list and no wallet debit covers it.
   */
  private async buildDerivedAllocationReversalRows(
    brandId: string,
    listedReleaseKeys: Set<string>,
    customOrderById: Map<
      string,
      { title: string; counterparty: string | null }
    >,
  ) {
    if (listedReleaseKeys.size === 0) return [];
    const reversed = await this.prisma.customOrderLedgerAllocation.findMany({
      where: {
        customOrder: { brandId },
        status: CustomOrderLedgerAllocationStatus.REVERSED,
        eligibleAt: { not: null },
        allocationType: {
          not: CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE,
        },
        netBrandAmount: { gt: 0 },
      },
      orderBy: [{ updatedAt: 'desc' }],
      take: 40,
      select: {
        id: true,
        allocationType: true,
        commissionAmount: true,
        netBrandAmount: true,
        currency: true,
        reversedAt: true,
        updatedAt: true,
        customOrderId: true,
        customOrder: { select: { sourceTitleSnapshot: true } },
      },
    });
    const candidates = (reversed ?? []).filter((allocation: any) =>
      listedReleaseKeys.has(
        `${allocation.customOrderId}:${this.mapCustomAllocationStage(allocation.allocationType)}`,
      ),
    );
    if (candidates.length === 0) return [];

    const candidateOrderIds = [
      ...new Set<string>(
        candidates.map((row: any) => String(row.customOrderId)),
      ),
    ];
    const queueRefunds = await (
      this.prisma as any
    ).customOrderQueueRefund.findMany({
      where: { customOrderId: { in: candidateOrderIds } },
      select: { id: true, customOrderId: true },
    });
    const customOrderByQueueRefund = new Map<string, string>(
      (queueRefunds ?? []).map((row: any) => [
        String(row.id),
        String(row.customOrderId),
      ]),
    );
    const debits = await (this.prisma as any).ledgerEntry.findMany({
      where: {
        account: {
          entityType: 'BRAND',
          entityId: brandId,
          subType: 'BRAND_AVAILABLE',
        },
        direction: 'DEBIT',
        amount: { gt: 0 },
        transaction: {
          type: 'REVERSAL',
          OR: [
            {
              referenceType: 'CustomOrder',
              referenceId: { in: candidateOrderIds },
            },
            {
              referenceType: 'CustomOrderQueueRefund',
              referenceId: { in: [...customOrderByQueueRefund.keys()] },
            },
          ],
        },
      },
      select: {
        transaction: { select: { referenceType: true, referenceId: true } },
      },
    });
    const covered = new Set<string>();
    for (const debit of debits ?? []) {
      const referenceId = String(debit.transaction?.referenceId ?? '');
      if (debit.transaction?.referenceType === 'CustomOrder') {
        covered.add(referenceId);
      } else {
        const customOrderId = customOrderByQueueRefund.get(referenceId);
        if (customOrderId) covered.add(customOrderId);
      }
    }

    return candidates
      .filter(
        (allocation: any) => !covered.has(String(allocation.customOrderId)),
      )
      .map((allocation: any) => {
        const customOrderId = String(allocation.customOrderId);
        const meta = customOrderById.get(customOrderId);
        return this.buildRefundReversalRow({
          id: `reversal:${allocation.id}`,
          netAmount: Number(allocation.netBrandAmount ?? 0),
          commissionAmount: Number(allocation.commissionAmount ?? 0),
          balanceAfter: 0,
          currency: allocation.currency || 'NGN',
          createdAt: allocation.reversedAt ?? allocation.updatedAt,
          transactionId: null,
          referenceType: 'CustomOrder',
          referenceId: customOrderId,
          title:
            meta?.title ??
            (allocation.customOrder?.sourceTitleSnapshot ||
              `Custom Order #${customOrderId.slice(0, 8).toUpperCase()}`),
          counterparty: meta?.counterparty ?? null,
          metadata: null,
        });
      });
  }

  private resolveReleaseStage(description?: string | null) {
    const haystack = String(description || '').toLowerCase();
    if (haystack.includes('shipment')) return 'SHIPPED_RELEASE';
    if (haystack.includes('final')) return 'DELIVERED_RELEASE';
    if (haystack.includes('immediate')) return 'ACCEPTED_RELEASE';
    return 'RELEASE';
  }

  private mapCustomAllocationStage(type: CustomOrderLedgerAllocationType) {
    return type === CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION
      ? 'ACCEPTED_RELEASE'
      : 'DELIVERED_RELEASE';
  }

  private getReservedPayoutStatuses() {
    return new Set<PayoutStatus>([
      PayoutStatus.PENDING_APPROVAL,
      PayoutStatus.APPROVED,
      PayoutStatus.PROCESSING,
      PayoutStatus.ON_HOLD,
      PayoutStatus.RECONCILIATION_REVIEW,
      PayoutStatus.FAILED,
    ]);
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  async cancelFailedPayout(
    brandId: string,
    payoutId: string,
    actorId: string,
    req?: Request,
  ) {
    await this.assertBrandOwnership(brandId, actorId);
    const actor = await this.prisma.user?.findUnique?.({
      where: { id: actorId },
      select: { id: true, status: true, isEmailVerified: true },
    });
    if (!actor || actor.status !== 'ACTIVE' || !actor.isEmailVerified) {
      throw new ForbiddenException(
        'A verified active brand owner account is required to cancel a failed payout.',
      );
    }

    const candidate = await this.prisma.payout.findUnique({
      where: { id: payoutId },
    });
    if (!candidate || candidate.brandId !== brandId) {
      throw new NotFoundException('Payout not found');
    }
    if (candidate.status !== PayoutStatus.FAILED) {
      throw new ConflictException(
        `Only FAILED payouts can be cancelled here (current status: ${candidate.status})`,
      );
    }
    if (candidate.transferLeaseToken) {
      throw new ConflictException(
        'A payout transfer attempt is currently in progress. Please wait for verification.',
      );
    }

    const correlationHeader = req?.headers?.['x-correlation-id'];
    const correlationId =
      (Array.isArray(correlationHeader)
        ? correlationHeader[0]
        : correlationHeader) || `cancel-failed-${payoutId}`;

    const verification = await verifyPaystackTransferForRelease(candidate);

    if (verification.outcome === 'CONFIRMED_SUCCESS') {
      await withSecurityTransaction(this.prisma, async (tx) => {
        await lockPayoutSource(tx, payoutId);
        const current = await tx.payout.findUnique({ where: { id: payoutId } });
        if (!current || current.brandId !== brandId) return;
        if (current.status === PayoutStatus.REJECTED) {
          await reconcileLateSuccessAfterReleaseInTx(tx, {
            payout: current,
            providerPayload: verification.providerPayload,
            source: 'brand-cancel-verify',
            providerEventType: 'transfer.verify',
            correlationId: String(correlationId),
            ledgerService: this.ledgerService,
          });
          return;
        }
        if (current.status === PayoutStatus.FAILED && !current.transferLeaseToken) {
          await tx.payout.update({
            where: { id: payoutId },
            data: {
              status: PayoutStatus.RECONCILIATION_REVIEW,
              statusReason:
                'Paystack confirmed transfer succeeded during cancellation verification; held for reconciliation.',
              providerTransferStatus: 'SUCCESS',
              providerTransferPayload: verification.providerPayload,
            },
          });
          await (tx as any).payoutEvent?.create?.({
            data: {
              id: uuidv4(),
              payoutId,
              type: 'UNEXPECTED_PROVIDER_SUCCESS_ON_CANCEL',
              source: 'brand-self-service',
              correlationId: String(correlationId),
              processedAt: new Date(),
              payload: verification.providerPayload,
            },
          });
          await (tx as any).operationalAlert?.upsert?.({
            where: { dedupeKey: `unexpected-payout-success:${payoutId}` },
            create: {
              category: 'PAYMENT',
              severity: 'CRITICAL',
              event: 'UNEXPECTED_PROVIDER_SUCCESS_ON_CANCEL',
              title: `Paystack transfer already succeeded (${payoutId})`,
              message: `Brand cancellation check discovered Paystack transfer succeeded for FAILED payout ${payoutId}. Reservations remain held for reconciliation.`,
              userId: actorId,
              entityType: 'Payout',
              entityId: payoutId,
              correlationId: String(correlationId),
              dedupeKey: `unexpected-payout-success:${payoutId}`,
              metadata: { brandId, payoutId },
            },
            update: {
              severity: 'CRITICAL',
              lastSeenAt: new Date(),
              occurrenceCount: { increment: 1 },
              correlationId: String(correlationId),
            },
          });
        }
      });
      throw new ConflictException(
        'Provider confirmed this payout transfer succeeded; funds remain reserved for reconciliation.',
      );
    }

    if (
      verification.outcome !== 'NEVER_SUBMITTED' &&
      verification.outcome !== 'CONFIRMED_FAILED'
    ) {
      throw new ConflictException(
        'Provider transfer outcome is not confirmed failed yet. Admin verification is required before releasing funds.',
      );
    }

    return withSecurityTransaction(this.prisma, async (tx) => {
      await lockPayoutSource(tx, payoutId);
      const current = await tx.payout.findUnique({
        where: { id: payoutId },
      });
      if (!current || current.brandId !== brandId) {
        throw new NotFoundException('Payout not found');
      }
      if (current.status !== PayoutStatus.FAILED) {
        throw new ConflictException(
          `Only FAILED payouts can be cancelled here (current status: ${current.status})`,
        );
      }
      if (current.transferLeaseToken) {
        throw new ConflictException(
          'A payout transfer attempt is currently in progress. Please wait for verification.',
        );
      }
      if (
        Boolean(current.providerTransferInitiatedAt) !==
          Boolean(candidate.providerTransferInitiatedAt) ||
        (current.providerTransferCode ?? null) !==
          (candidate.providerTransferCode ?? null) ||
        (current.providerTransferReference ?? null) !==
          (candidate.providerTransferReference ?? null)
      ) {
        throw new ConflictException(
          'Payout transfer state changed during provider verification. Retry cancellation.',
        );
      }

      const reservations = await sumReservedPayoutSourceAmount(tx, payoutId);
      const releasedReservationAmount =
        reservations.customCount > 0 || reservations.standardCount > 0
          ? reservations.totalAmount
          : Number(current.amount ?? 0);

      const now = new Date();
      const reason =
        current.failureReason ||
        'Cancelled by brand after confirmed payout failure';
      const guard = await tx.payout.updateMany({
        where: {
          id: payoutId,
          brandId,
          status: PayoutStatus.FAILED,
          transferLeaseToken: null,
        },
        data: {
          status: PayoutStatus.REJECTED,
          statusReason: reason,
        },
      });
      if ((guard?.count ?? 0) !== 1) {
        throw new ConflictException(
          'Payout status changed before cancellation completed',
        );
      }

      await releasePayoutSourceReservations(tx, payoutId);
      await (tx as any).payoutEvent?.create?.({
        data: {
          id: uuidv4(),
          payoutId,
          type: 'STATUS_REJECTED',
          source: 'brand-self-service',
          correlationId: String(correlationId),
          processedAt: now,
          payload: {
            actorId,
            previousStatus: PayoutStatus.FAILED,
            providerVerificationOutcome: verification.outcome,
            providerTransferStatus: verification.providerStatus,
            releasedReservationAmount,
          },
        },
      });

      await this.adminAuditService?.safeLogInTransaction(
        tx,
        {
          actorUserId: actorId,
          action: 'BRAND_PAYOUT_REQUEST' as AdminAuditAction,
          targetType: 'Payout',
          targetId: payoutId,
          previousState: {
            status: current.status,
            providerTransferStatus: current.providerTransferStatus ?? null,
          },
          newState: {
            status: PayoutStatus.REJECTED,
            statusReason: reason,
          },
          metadata: {
            operation: 'CANCEL_FAILED_PAYOUT',
            brandId,
            reason,
            providerVerificationOutcome: verification.outcome,
            providerVerificationStatus: verification.providerStatus,
            releasedReservationAmount,
            correlationId: String(correlationId),
            cancelledAt: now.toISOString(),
          },
        },
        req,
      );

      return tx.payout.findUnique({ where: { id: payoutId } });
    });
  }
}
