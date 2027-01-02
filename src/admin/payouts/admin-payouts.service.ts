import { AdminQueueOwnership } from '../queue-ownership';
import { identityEvent } from '../../brand-verification/identity-inbox';
import {
  authenticatePaystackWebhook,
  describePaystackWebhookRejection,
} from '../../common/utils/paystack-webhook';
import { UnauthorizedException } from '@nestjs/common';
import { withSecurityWrite, withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import { securityRequestContext } from 'src/auth/access/security-request-context';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  AdminAuditAction,
  CustomOrderLedgerAllocationStatus,
  PayoutStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { Request } from 'express';
import { LedgerService } from 'src/finance/ledger.service';
import { assertBrandPayoutSafe } from 'src/finance/brand-financial-safety';
import { assertDestinationEligible } from 'src/payout/destination-ownership/destination-ownership.store';
import {
  NON_RETRIABLE_PROVIDER_FAILURE_STATUSES,
  TERMINAL_FAILURE_PROVIDER_STATUSES,
  reconcileLateSuccessAfterReleaseInTx,
  releasePayoutSourceReservations,
  sumReservedPayoutSourceAmount,
  verifyPaystackTransferForRelease,
} from 'src/finance/payout-reservation-release';
import {
  lockPayoutSource,
  claimPayoutTransfer,
  assertPayoutPosition,
} from './payout-transfer-query';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import {
  WebhookEventsQueueService,
  type PayoutWebhookProcessJob,
} from 'src/queue/webhook-events.queue.service';
import { buildPayoutSourceBreakdown } from 'src/payout/payout-detail.presenter';
import {
  describePaystackSecretEnvKeys,
  resolvePaystackSecret, paystackMerchant, originatingPaystackSecret, paystackExecutionEnabled, requirePaystackExecution,
  sandboxActorAllowed, sandboxActorGateApplies,
} from 'src/common/utils/paystack-secret';
import { minorUnitsEqual } from 'src/common/utils/money.util';
import {
  adminUserDisplaySelect,
  mapAdminUserDisplay,
} from '../admin-user-display.helper';

type WebhookContext = {
  headers: Record<string, any>;
  rawBody?: string;
  remoteAddress?: string | null;
  correlationId?: string | null;
};

const PAYSTACK_WEBHOOK_IPS = [
  '52.31.139.75',
  '52.49.173.169',
  '52.214.14.220',
] as const;

const VALID_TRANSITIONS: Record<PayoutStatus, PayoutStatus[]> = {
  [PayoutStatus.PENDING_APPROVAL]: [
    PayoutStatus.APPROVED,
    PayoutStatus.REJECTED,
    PayoutStatus.ON_HOLD,
  ],
  [PayoutStatus.APPROVED]: [
    PayoutStatus.PROCESSING,
    PayoutStatus.ON_HOLD,
    PayoutStatus.REJECTED,
  ],
  [PayoutStatus.PROCESSING]: [
    PayoutStatus.PAID,
    PayoutStatus.FAILED,
    PayoutStatus.RECONCILIATION_REVIEW,
  ],
  [PayoutStatus.FAILED]: [
    PayoutStatus.APPROVED,
    PayoutStatus.ON_HOLD,
    PayoutStatus.REJECTED,
  ],
  [PayoutStatus.REJECTED]: [],
  [PayoutStatus.ON_HOLD]: [PayoutStatus.APPROVED, PayoutStatus.REJECTED],
  [PayoutStatus.RECONCILIATION_REVIEW]: [
    PayoutStatus.APPROVED,
    PayoutStatus.FAILED,
    PayoutStatus.ON_HOLD,
  ],
  [PayoutStatus.PAID]: [],
};

@Injectable()
export class AdminPayoutsService {
  private readonly logger = new Logger(AdminPayoutsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledgerService: LedgerService,
    private readonly financialDocumentsService: FinancialDocumentsService,
    private readonly webhookEventsQueue: WebhookEventsQueueService,
  ) {}

  async list(params: {
    status?: PayoutStatus;
    brandId?: string;
    cursor?: string;
    take?: number;
    ownership?: AdminQueueOwnership;
    actorId?: string;
  }) {
    const take = Math.min(params.take ?? 20, 100);
    const where: Prisma.PayoutWhereInput = {};
    if (params.status) where.status = params.status;
    if (params.brandId) where.brandId = params.brandId;
    if (params.ownership) {
      if ((params.ownership === AdminQueueOwnership.Mine || params.ownership === AdminQueueOwnership.Others) && !params.actorId) {
        throw new BadRequestException('Authenticated administrator required for ownership filter');
      }
      switch (params.ownership) {
        case AdminQueueOwnership.Unclaimed: where.assignedAdminId = null; break;
        case AdminQueueOwnership.Mine: where.assignedAdminId = params.actorId; break;
        case AdminQueueOwnership.Others: where.assignedAdminId = { not: null, notIn: [params.actorId!] }; break;
        case AdminQueueOwnership.Assigned: where.assignedAdminId = { not: null }; break;
        default: throw new BadRequestException('Invalid ownership filter');
      }
    }

    const rows = await this.prisma.payout.findMany({
      where,
      take: take + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      include: this.payoutInclude(),
    });

    const hasMore = rows.length > take;
    const items = hasMore ? rows.slice(0, take) : rows;

    return {
      items,
      nextCursor: hasMore ? items[items.length - 1]?.id : undefined,
    };
  }

  async getById(payoutId: string) {
    const payout = await this.prisma.payout.findUnique({
      where: { id: payoutId },
      include: {
        ...this.payoutInclude(),
        ledgerSourceAllocations: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            amount: true,
            currency: true,
            createdAt: true,
            releaseStage: true,
            ledgerEntry: {
              select: {
                id: true,
                amount: true,
                createdAt: true,
                transaction: {
                  select: {
                    referenceId: true,
                    referenceType: true,
                    description: true,
                    totalAmount: true,
                    currency: true,
                    createdAt: true,
                  },
                },
              },
            },
            escrowHold: {
              select: {
                id: true,
                order: {
                  select: {
                    id: true,
                    customerName: true,
                    orderItems: {
                      take: 1,
                      orderBy: { createdAt: 'asc' },
                      select: {
                        nameAtPurchase: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        ledgerAllocations: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            allocationType: true,
            amount: true,
            commissionAmount: true,
            netBrandAmount: true,
            currency: true,
            eligibleAt: true,
            createdAt: true,
            customOrderId: true,
            customOrder: {
              select: {
                id: true,
                sourceTitleSnapshot: true,
                buyer: {
                  select: adminUserDisplaySelect,
                },
              },
            },
          },
        },
        events: {
          orderBy: { createdAt: 'desc' },
          take: 30,
        },
      },
    });

    if (!payout) {
      throw new NotFoundException('Payout not found');
    }

    const paymentAccount = await (
      this.prisma as any
    ).storePaymentAccount.findUnique({
      where: { brandId: payout.brandId },
    });

    return {
      ...payout,
      ledgerAllocations: payout.ledgerAllocations.map((allocation: any) => ({
        ...allocation,
        customOrder: allocation.customOrder
          ? {
              ...allocation.customOrder,
              buyer: mapAdminUserDisplay(allocation.customOrder.buyer),
            }
          : allocation.customOrder,
      })),
      payoutAccount: this.summarizeStorePaymentAccount(paymentAccount),
      sourceBreakdown: buildPayoutSourceBreakdown({
        ...payout,
        ledgerAllocations: payout.ledgerAllocations.map((allocation: any) => ({
          ...allocation,
          customOrder: allocation.customOrder
            ? {
                ...allocation.customOrder,
                buyer: mapAdminUserDisplay(allocation.customOrder.buyer),
              }
            : allocation.customOrder,
        })),
      }),
    };
  }

  async claim(
    payoutId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
  ) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        select: {
          id: true,
          status: true,
          assignedAdminId: true,
        },
      });
      if (!payout) throw new NotFoundException('Payout not found');

      if (
        payout.assignedAdminId &&
        payout.assignedAdminId !== actorId &&
        actorRole !== Role.SuperAdmin
      ) {
        throw new ConflictException(
          'Payout is already claimed by another admin',
        );
      }

      const now = new Date();
      const result = await tx.payout.update({
        where: { id: payoutId },
        data: {
          assignedAdminId: actorId,
          assignedAt: payout.assignedAdminId ? undefined : now,
          claimedAt: now,
          releasedAt: null,
        },
        include: this.payoutInclude(),
      });

      await (tx as any).adminAuditLog.create({
        data: {
          id: uuidv4(),
          actorUserId: actorId,
          action:
            payout.assignedAdminId && payout.assignedAdminId !== actorId
              ? AdminAuditAction.ADMIN_PAYOUT_ASSIGN
              : AdminAuditAction.ADMIN_PAYOUT_CLAIM,
          targetType: 'Payout',
          targetId: payoutId,
          previousState: { assignedAdminId: payout.assignedAdminId },
          newState: { assignedAdminId: actorId, claimedAt: now.toISOString() },
          ipAddress: req.socket?.remoteAddress ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        },
      });

      return result;
    });
  }

  async release(
    payoutId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
    reason?: string,
  ) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
        select: {
          id: true,
          assignedAdminId: true,
        },
      });
      if (!payout) throw new NotFoundException('Payout not found');

      this.assertOwnership(payout.assignedAdminId, actorId, actorRole);

      const now = new Date();
      const result = await tx.payout.update({
        where: { id: payoutId },
        data: {
          assignedAdminId: null,
          claimedAt: null,
          releasedAt: now,
        },
        include: this.payoutInclude(),
      });

      await (tx as any).adminAuditLog.create({
        data: {
          id: uuidv4(),
          actorUserId: actorId,
          action: AdminAuditAction.ADMIN_PAYOUT_RELEASE,
          targetType: 'Payout',
          targetId: payoutId,
          previousState: { assignedAdminId: payout.assignedAdminId },
          newState: {
            assignedAdminId: null,
            releasedAt: now.toISOString(),
            reason: reason ?? null,
          },
          ipAddress: req.socket?.remoteAddress ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        },
      });

      return result;
    });
  }

  async updateStatus(
    payoutId: string,
    params: { status: PayoutStatus; reason?: string },
    actorId: string,
    actorRole: Role,
    req: Request,
  ) {
    return withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const payout = await tx.payout.findUnique({
        where: { id: payoutId },
      });
      if (!payout) throw new NotFoundException('Payout not found');

      this.assertOwnership(payout.assignedAdminId, actorId, actorRole);

      if (
        payout.transferLeaseToken ||
        ['SUBMITTING', 'FINALIZING', 'OUTCOME_UNKNOWN'].includes(
          this.normalizeProviderStatus(payout.providerTransferStatus) ?? '',
        )
      ) {
        throw new ConflictException(
          'Verify the original transfer before changing its payout status.',
        );
      }
      const allowed = VALID_TRANSITIONS[payout.status];
      if (
        payout.providerTransferInitiatedAt &&
        !['FAILED', 'FAILURE', 'ABANDONED', 'REJECTED', 'BLOCKED'].includes(
          this.normalizeProviderStatus(payout.providerTransferStatus) ?? '',
        ) &&
        ![
          PayoutStatus.ON_HOLD,
          PayoutStatus.RECONCILIATION_REVIEW,
          PayoutStatus.PAID,
        ].includes(params.status as any)
      ) {
        throw new ConflictException(
          'A transfer is still outstanding at the provider. Verify it before changing or releasing its reservation.',
        );
      }
      if (
        params.status === PayoutStatus.FAILED ||
        params.status === PayoutStatus.REJECTED
      ) {
        const providerConfirmedSuccess =
          this.normalizeProviderStatus(payout.providerTransferStatus) ===
          'SUCCESS';
        const lateSuccessEvent = await (tx as any).payoutEvent?.findFirst?.({
          where: {
            payoutId: payout.id,
            type: 'LATE_SUCCESS_AFTER_REJECTION',
          },
          select: { id: true },
        });
        const lateSuccessResolvedEvent = lateSuccessEvent
          ? await (tx as any).payoutEvent?.findFirst?.({
              where: {
                payoutId: payout.id,
                type: 'LATE_SUCCESS_RECONCILIATION_RESOLVED',
              },
              select: { id: true },
            })
          : null;
        if (
          providerConfirmedSuccess ||
          (lateSuccessEvent && !lateSuccessResolvedEvent)
        ) {
          throw new ConflictException(
            'Cannot manually mark a payout as FAILED or REJECTED when provider transfer success has already been confirmed.',
          );
        }
      }
      if (!allowed || !allowed.includes(params.status)) {
        throw new ConflictException(
          `Cannot transition payout from ${payout.status} to ${params.status}`,
        );
      }

      if (params.status === PayoutStatus.PAID) {
        this.assertManualPaidTransitionIsProviderConfirmed(payout);
      }
      if (
        params.status === PayoutStatus.APPROVED &&
        !payout.providerTransferInitiatedAt
      ) {
        // Approval re-checks the frozen-aware balance: a payout requested
        // before a dispute opened must not carry the frozen money out.
        await assertPayoutPosition(tx, payout.brandId, payout.currency);
      }

      const now = new Date();
      const data: Record<string, unknown> = {
        status: params.status,
        statusReason: params.reason?.trim() || null,
      };

      if (params.status === PayoutStatus.APPROVED) {
        data.approvedById = actorId;
        data.approvedAt = now;
      }
      if (params.status === PayoutStatus.PROCESSING) {
        data.processedAt = payout.processedAt ?? now;
      }
      if (params.status === PayoutStatus.PAID) {
        data.paidAt = payout.paidAt ?? now;
        data.providerTransferFinalizedAt =
          payout.providerTransferFinalizedAt ?? now;
        data.failureReason = null;
        data.statusReason = null;
      }
      if (params.status === PayoutStatus.FAILED) {
        data.failureReason =
          params.reason?.trim() || 'Payout processing failed';
      }
      if (params.status === PayoutStatus.RECONCILIATION_REVIEW) {
        data.providerTransferReversedAt =
          payout.providerTransferReversedAt ?? now;
      }
      if (params.status !== PayoutStatus.FAILED) {
        data.failureReason =
          params.status === PayoutStatus.RECONCILIATION_REVIEW
            ? (payout.failureReason ?? null)
            : null;
      }

      const result = await tx.payout.update({
        where: { id: payoutId },
        data,
        include: this.payoutInclude(),
      });

      await this.applyPayoutStatusSideEffects(
        tx,
        payout,
        result,
        now,
        params.status,
      );

      await this.createPayoutEvent(tx, {
        payoutId: result.id,
        type: `STATUS_${params.status}`,
        source: 'manual-admin',
        processedAt: now,
        payload: {
          reason: params.reason?.trim() || null,
          actorId,
        },
      });

      await (tx as any).adminAuditLog.create({
        data: {
          id: uuidv4(),
          actorUserId: actorId,
          action: AdminAuditAction.ADMIN_PAYOUT_STATUS_UPDATE,
          targetType: 'Payout',
          targetId: payoutId,
          previousState: {
            status: payout.status,
            statusReason: payout.statusReason,
          },
          newState: {
            status: params.status,
            statusReason: params.reason?.trim() || null,
          },
          ipAddress: req.socket?.remoteAddress ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        },
      });

      return result;
    });
  }

  async initiateTransfer(
    payoutId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
  ) {
    this.assertTransferExecutionEnabled();
    const intent = await withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const current = await tx.payout.findUnique({
        where: { id: payoutId },
        include: this.payoutInclude(),
      });
      if (!current) throw new NotFoundException('Payout not found');
      this.assertOwnership(current.assignedAdminId, actorId, actorRole);
      if (
        ![
          PayoutStatus.APPROVED,
          PayoutStatus.FAILED,
          PayoutStatus.RECONCILIATION_REVIEW,
        ].includes(current.status as any)
      ) {
        throw new ConflictException(
          `Cannot initiate a transfer while payout is ${current.status}`,
        );
      }
      if (current.currency.trim().toUpperCase() !== 'NGN')
        throw new BadRequestException(
          'Paystack payouts are only enabled for NGN in this phase',
        );
      await tx.$queryRaw`SELECT 1 FROM "StorePaymentAccount" WHERE "brandId"=${current.brandId}::uuid FOR SHARE`;
      const account = await tx.storePaymentAccount.findUnique({
        where: { brandId: current.brandId },
      });
      if (
        !account ||
        account.paystackMerchantId !== paystackMerchant() || account.paystackEnvironment !== 'test' ||
        account.bankCode === '001' ||
        account.status !== 'ACTIVE' ||
        !account.transferRecipientCode ||
        !account.transferRecipientActive
      ) {
        throw new BadRequestException(
          'Brand payout account must have an active transfer recipient before initiating payout.',
        );
      }
      await this.assertTransferFunds(tx, current);
      await this.assertSandboxTransferSubjects(tx, current.brandId, actorId);
      if ((current.providerTransferReference || current.providerTransferCode || current.providerRecipientCode) &&
        (current.paystackMerchantId !== paystackMerchant() || current.paystackEnvironment !== 'test')) {
        throw new ConflictException('Existing transfer requires origin reconciliation.');
      }
      const previousStatus = this.normalizeProviderStatus(
        current.providerTransferStatus,
      );
      const lookupOnly = Boolean(
        current.providerTransferInitiatedAt &&
          !['FAILED', 'FAILURE', 'ABANDONED', 'REJECTED', 'BLOCKED'].includes(
            previousStatus ?? '',
          ),
      );
      if (!lookupOnly) {
        if (
          current.destinationRevision != null &&
          current.destinationRevision !== account.destinationRevision
        )
          throw new ConflictException({
            code: 'PAYOUT_DESTINATION_CHANGED',
            message:
              'The brand changed its payout account after this payout was requested. Reject this payout so the brand can authorise the new account.',
          });
        await assertDestinationEligible(tx, current.brandId, current.destinationRevision ?? null);
      }
      if (
        !lookupOnly &&
        current.providerRecipientCode &&
        current.providerRecipientCode !== account.transferRecipientCode
      ) {
        throw new ConflictException(
          'The payout recipient changed after its first transfer. Reconcile that transfer before creating a new payout.',
        );
      }
      const token = await claimPayoutTransfer(tx, payoutId);
      const reference =
        current.providerTransferReference ??
        this.buildTransferReference(current.id);
      const saved = await tx.payout.update({
        where: { id: payoutId },
        data: {
          status: PayoutStatus.PROCESSING,
          paystackMerchantId: paystackMerchant(), paystackEnvironment: 'test',
          providerTransferReference: reference,
          providerRecipientCode:
            current.providerRecipientCode ?? account.transferRecipientCode,
          providerTransferInitiatedAt:
            current.providerTransferInitiatedAt ?? new Date(),
          providerTransferStatus: lookupOnly
            ? current.providerTransferStatus
            : 'SUBMITTING',
          processedAt: current.processedAt ?? new Date(),
        },
        include: this.payoutInclude(),
      });
      await this.recordTransferIntent(
        tx,
        current,
        saved,
        actorId,
        req,
        lookupOnly ? 'LOOKUP' : 'INITIATE',
      );
      return {
        payout: saved,
        token,
        lookupOnly,
        recipient: account.transferRecipientCode,
      };
    });
    const path = intent.lookupOnly
      ? this.transferLookupPath(intent.payout)
      : '/transfer';
    return this.executeTransferIntent(
      intent.payout.id,
      intent.token,
      path,
      intent.lookupOnly
        ? { method: 'GET' }
        : {
            method: 'POST',
            bodyJson: {
              source: 'balance',
              amount: Math.round(
                this.roundMoney(Number(intent.payout.amount)) * 100,
              ),
              recipient: intent.recipient,
              reference: intent.payout.providerTransferReference,
              reason: `ARU payout ${intent.payout.id.slice(0, 8).toUpperCase()}`,
              currency: 'NGN',
            },
          },
      intent.lookupOnly ? 'provider-fetch' : 'provider-initiate',
    );
  }

  async finalizeTransferOtp(
    payoutId: string,
    otp: string,
    actorId: string,
    actorRole: Role,
    req: Request,
  ) {
    requirePaystackExecution('PAYOUT_FINALIZE');
    const cleanOtp = String(otp || '').trim();
    if (!cleanOtp)
      throw new BadRequestException(
        'OTP is required to finalize this transfer',
      );
    const intent = await withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const current = await tx.payout.findUnique({
        where: { id: payoutId },
        include: this.payoutInclude(),
      });
      if (!current) throw new NotFoundException('Payout not found');
      this.assertOwnership(current.assignedAdminId, actorId, actorRole);
      if (
        !current.providerTransferCode ||
        current.status !== PayoutStatus.PROCESSING ||
        this.normalizeProviderStatus(current.providerTransferStatus) !== 'OTP'
      ) {
        throw new BadRequestException(
          'This payout is not awaiting Paystack OTP finalization',
        );
      }
      await this.assertTransferFunds(tx, current);
      await this.assertSandboxTransferSubjects(tx, current.brandId, actorId);
      await this.assertTransferDestinationCurrent(tx, current);
      const token = await claimPayoutTransfer(tx, payoutId);
      const saved = await tx.payout.update({
        where: { id: payoutId },
        data: { providerTransferStatus: 'FINALIZING' },
        include: this.payoutInclude(),
      });
      await this.recordTransferIntent(
        tx,
        current,
        saved,
        actorId,
        req,
        'FINALIZE',
      );
      return { payout: saved, token };
    });
    return this.executeTransferIntent(
      payoutId,
      intent.token,
      '/transfer/finalize_transfer',
      {
        method: 'POST',
        bodyJson: {
          transfer_code: intent.payout.providerTransferCode,
          otp: cleanOtp,
        },
      },
      'provider-finalize',
    );
  }

  async getProviderStatus(payoutId: string, actorId: string, actorRole: Role) {
    const intent = await withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const current = await tx.payout.findUnique({
        where: { id: payoutId },
        include: this.payoutInclude(),
      });
      if (!current) throw new NotFoundException('Payout not found');
      this.assertOwnership(current.assignedAdminId, actorId, actorRole);
      const path = this.transferLookupPath(current);
      const token = await claimPayoutTransfer(tx, payoutId);
      return { token, path };
    });
    return this.executeTransferIntent(
      payoutId,
      intent.token,
      intent.path,
      { method: 'GET' },
      'provider-fetch',
    );
  }

  private assertTransferExecutionEnabled() {
    if (!this.isPayoutTransferExecutionEnabled())
      throw new BadRequestException(
        'Paystack payout transfer execution is currently disabled',
      );
    this.getRequiredPaystackSecret();
  }

  private async assertSandboxTransferSubjects(
    tx: Prisma.TransactionClient,
    brandId: string,
    actorId: string,
  ) {
    if (!sandboxActorGateApplies()) return;
    const brand = await tx.brand.findUnique({
      where: { id: brandId },
      select: { ownerId: true },
    });
    if (
      !brand ||
      brand.ownerId === actorId ||
      !sandboxActorAllowed(brand.ownerId) ||
      !sandboxActorAllowed(actorId)
    )
      throw new ForbiddenException({
        code: 'PAYSTACK_SANDBOX_SUBJECT_NOT_ALLOWED',
        message: 'This payout is outside the approved test window.',
      });
  }

  private async assertTransferDestinationCurrent(
    tx: Prisma.TransactionClient,
    payout: {
      brandId: string;
      destinationRevision?: number | null;
      providerRecipientCode?: string | null;
    },
  ) {
    await tx.$queryRaw`SELECT 1 FROM "StorePaymentAccount" WHERE "brandId"=${payout.brandId}::uuid FOR SHARE`;
    const account = await tx.storePaymentAccount.findUnique({
      where: { brandId: payout.brandId },
      select: {
        status: true,
        destinationRevision: true,
        transferRecipientCode: true,
        transferRecipientActive: true,
      },
    });
    if (
      !account ||
      account.status !== 'ACTIVE' ||
      !account.transferRecipientActive ||
      !payout.providerRecipientCode ||
      account.transferRecipientCode !== payout.providerRecipientCode
    )
      throw new ConflictException({
        code: 'PAYOUT_DESTINATION_CHANGED',
        message:
          'The payout account changed after this transfer started. Reject this payout so the brand can authorise the new account.',
      });
    await assertDestinationEligible(
      tx,
      payout.brandId,
      payout.destinationRevision ?? null,
    );
  }

  private async assertTransferFunds(tx: Prisma.TransactionClient, payout: any) {
    const amount = new Prisma.Decimal(payout.amount);
    if (!amount.isFinite() || !amount.isPositive())
      throw new BadRequestException('Payout amount must be positive');
    await this.assertPayoutSourceReservations(
      tx,
      payout.id,
      amount.toNumber(),
      payout.currency,
    );
    await assertBrandPayoutSafe(tx, payout.brandId);
    await assertPayoutPosition(tx, payout.brandId, payout.currency);
  }

  private transferLookupPath(payout: any) {
    if (payout.providerTransferCode)
      return `/transfer/${encodeURIComponent(payout.providerTransferCode)}`;
    if (payout.providerTransferReference)
      return `/transfer/verify/${encodeURIComponent(payout.providerTransferReference)}`;
    throw new BadRequestException(
      'This payout has no initiated transfer to verify',
    );
  }

  private async recordTransferIntent(
    tx: any,
    previous: any,
    current: any,
    actorId: string,
    req: Request,
    operation: string,
  ) {
    await this.createPayoutEvent(tx, {
      payoutId: current.id,
      type: `TRANSFER_${operation}_STARTED`,
      source: 'manual-admin',
      processedAt: new Date(),
      payload: { actorId, reference: current.providerTransferReference },
    });
    await tx.adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: actorId,
        action: AdminAuditAction.ADMIN_PAYOUT_STATUS_UPDATE,
        targetType: 'Payout',
        targetId: current.id,
        previousState: {
          status: previous.status,
          providerTransferStatus: previous.providerTransferStatus ?? null,
        },
        newState: {
          status: current.status,
          operation,
          providerTransferReference: current.providerTransferReference,
        },
        ipAddress: req.socket?.remoteAddress ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      },
    });
  }

  private async assertCommittedTransferCommand(
    payoutId: string, token: string, path: string,
    init: RequestInit & { bodyJson?: Record<string, unknown> },
    source: 'provider-initiate' | 'provider-finalize' | 'provider-fetch',
  ) {
    await securityRequestContext.exit(() => this.prisma.$transaction(async (tx) => {
      await this.lockPayoutForUpdate(tx, payoutId);
      const owned = await tx.$queryRaw<Array<{ id: string }>>`SELECT "_id" AS id FROM "Payout"
        WHERE "_id"=${payoutId}::uuid AND "transferLeaseToken"=${token}::uuid
          AND "transferLockedAt">=clock_timestamp() AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`;
      if (!owned.length) throw new ConflictException({ code: 'PAYOUT_TRANSFER_INTENT_CHANGED',
        message: 'This transfer request changed. Refresh its status before retrying.' });
      const current = await tx.payout.findUnique({ where: { id: payoutId }, select: {
        id: true, amount: true, currency: true, providerTransferReference: true,
        providerTransferCode: true, providerRecipientCode: true, brandId: true, destinationRevision: true,
      } });
      if (!current) throw new NotFoundException('Payout not found');
      if (source !== 'provider-fetch') await this.assertTransferDestinationCurrent(tx, current);
      const body = init.bodyJson;
      const minorAmount = Math.round(this.roundMoney(Number(current.amount)) * 100);
      const lookupPaths = [current.providerTransferCode ? `/transfer/${encodeURIComponent(current.providerTransferCode)}` : null,
        current.providerTransferReference ? `/transfer/verify/${encodeURIComponent(current.providerTransferReference)}` : null];
      const matches = source === 'provider-fetch'
        ? init.method === 'GET' && lookupPaths.includes(path)
        : source === 'provider-finalize'
          ? init.method === 'POST' && path === '/transfer/finalize_transfer' && Boolean(current.providerTransferCode) &&
            body?.transfer_code === current.providerTransferCode && typeof body?.otp === 'string' && body.otp.trim().length > 0
          : source === 'provider-initiate' && init.method === 'POST' && path === '/transfer' &&
            body?.source === 'balance' && Number.isSafeInteger(minorAmount) && minorAmount > 0 && body.amount === minorAmount &&
            current.currency.toUpperCase() === 'NGN' && body.currency === 'NGN' &&
            Boolean(current.providerRecipientCode) && body.recipient === current.providerRecipientCode &&
            Boolean(current.providerTransferReference) && body.reference === current.providerTransferReference;
      if (!matches) throw new ConflictException({ code: 'PAYOUT_TRANSFER_DETAILS_CHANGED',
        message: 'The approved transfer details changed. Refresh its status before retrying.' });
    }));
  }

  private async executeTransferIntent(
    payoutId: string,
    token: string,
    path: string,
    init: RequestInit & { bodyJson?: Record<string, unknown> },
    source: 'provider-initiate' | 'provider-finalize' | 'provider-fetch',
  ) {
    await this.assertCommittedTransferCommand(payoutId, token, path, init, source);
    try {
      const origin = await this.prisma.payout.findUniqueOrThrow({
        where: { id: payoutId }, select: { paystackMerchantId: true, paystackEnvironment: true, brandId: true, providerRecipientCode: true },
      });
      if (init.method === 'POST') {
        const account = await this.prisma.storePaymentAccount.findUnique({ where: { brandId: origin.brandId } });
        if (!account?.bankCode || account.bankCode === '001' || !account.transferRecipientActive ||
          account.status !== 'ACTIVE' || account.transferRecipientCode !== origin.providerRecipientCode ||
          account.paystackEnvironment !== origin.paystackEnvironment || account.paystackMerchantId !== origin.paystackMerchantId ||
          origin.paystackMerchantId !== paystackMerchant()) throw new ConflictException('Payout destination requires review.');
      }
      const payload = await this.callPaystack(path, init, originatingPaystackSecret(origin.paystackMerchantId, origin.paystackEnvironment));
      return await securityRequestContext.exit(() => this.prisma.$transaction(async (tx) => {
        await this.lockPayoutForUpdate(tx, payoutId);
        const current = await tx.payout.findUnique({
          where: { id: payoutId },
          include: this.payoutInclude(),
        });
        if (!current) throw new NotFoundException('Payout not found');
        const owned = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT "_id" AS id FROM "Payout" WHERE "_id"=${payoutId}::uuid
          AND "transferLeaseToken"=${token}::uuid AND "transferLockedAt">=clock_timestamp() AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`;
        if (!owned.length) {
          await this.createPayoutEvent(tx, {
            payoutId,
            type: 'LATE_TRANSFER_RESPONSE',
            source,
            processedAt: new Date(),
            payload,
          });
          return current;
        }
        const updated = await this.applyProviderTransferSync(
          tx,
          current,
          payload,
          source,
        );
        await tx.payout.update({
          where: { id: payoutId },
          data: { transferLeaseToken: null, transferLockedAt: null },
        });
        return { ...updated, transferLeaseToken: null, transferLockedAt: null };
      }));
    } catch (error) {
      await securityRequestContext.exit(() => this.prisma.$transaction(async (tx) => {
        await this.lockPayoutForUpdate(tx, payoutId);
        const affected =
          await tx.$executeRaw`UPDATE "Payout" SET "transferLeaseToken"=NULL, "transferLockedAt"=NULL,
          "providerTransferStatus"=CASE WHEN ${source}='provider-fetch' THEN "providerTransferStatus" ELSE 'OUTCOME_UNKNOWN' END,
          "statusReason"='Provider outcome unconfirmed. Verify the original transfer before retrying.'
          WHERE "_id"=${payoutId}::uuid AND "transferLeaseToken"=${token}::uuid
            AND "transferLockedAt">=clock_timestamp() AT TIME ZONE 'UTC'-INTERVAL '10 minutes'`;
        if (affected)
          await this.createPayoutEvent(tx, {
            payoutId,
            type: 'TRANSFER_LOOKUP_REQUIRED',
            source,
            processedAt: new Date(),
            payload: {
              reason:
                'Provider outcome unconfirmed; no automatic resubmission.',
            },
          });
      }));
      throw error;
    }
  }

  async handlePaystackWebhook(
    payload: Record<string, any>,
    context: WebhookContext,
  ): Promise<void> {
    const receipt = await this.recordPaystackWebhookReceipt(payload, context);
    if (!receipt || receipt.processedAt) {
      return;
    }

    await this.processQueuedPaystackWebhook({
      payload,
      providerEventKey: receipt.providerEventKey,
      payoutId: receipt.payoutId,
      providerEventType: receipt.providerEventType,
      correlationId: receipt.correlationId,
    });
  }

  async enqueuePaystackWebhook(
    payload: Record<string, any>,
    context: WebhookContext,
  ): Promise<void> {
    const receipt = await this.recordPaystackWebhookReceipt(payload, context);
    if (!receipt || receipt.processedAt) {
      return;
    }

    const job = {
      payload,
      providerEventKey: receipt.providerEventKey,
      payoutId: receipt.payoutId,
      providerEventType: receipt.providerEventType,
      correlationId: receipt.correlationId,
    } satisfies PayoutWebhookProcessJob;

    try {
      await this.webhookEventsQueue.enqueuePayoutWebhook(job);
    } catch (queueError) {
      this.logger.error(
        `Payout webhook enqueue failed for ${job.payoutId}; processing inline fallback`,
        (queueError as Error | undefined)?.stack,
      );
      try {
        await this.processQueuedPaystackWebhook(job);
      } catch (fallbackError) {
        this.logger.error(
          `Inline payout webhook fallback failed for ${job.payoutId}`,
          (fallbackError as Error | undefined)?.stack,
        );
        this.emitReliabilityAlert('PAYOUT_WEBHOOK_PIPELINE_FAILURE', {
          payoutId: job.payoutId,
          providerEventKey: job.providerEventKey,
          providerEventType: job.providerEventType,
          correlationId: job.correlationId ?? null,
          queueError:
            queueError instanceof Error
              ? queueError.message
              : String(queueError),
          fallbackError:
            fallbackError instanceof Error
              ? fallbackError.message
              : String(fallbackError),
        });
        throw new InternalServerErrorException(
          'Unable to durably process payout webhook event.',
        );
      }
    }
  }

  async processQueuedPaystackWebhook(
    job: PayoutWebhookProcessJob,
  ): Promise<void> {
    const providerPayload = this.asObject(job.payload?.data) ?? job.payload;

    await withSecurityTransaction(this.prisma, async (tx) => {
      await this.lockPayoutForUpdate(tx, job.payoutId);
      const current = await tx.payout.findUnique({
        where: { id: job.payoutId },
        include: this.payoutInclude(),
      });
      if (!current) {
        await (tx as any).payoutEvent.updateMany({
          where: { providerEventKey: job.providerEventKey },
          data: { processedAt: new Date() },
        });
        return;
      }

      if (!current.paystackMerchantId || current.paystackEnvironment !== 'test' ||
        !job.providerEventKey.startsWith(`test:${current.paystackMerchantId}:`)) {
        throw new UnauthorizedException('Queued transfer event requires merchant reconciliation.');
      }

      await this.applyProviderTransferSync(
        tx,
        current,
        providerPayload,
        'provider-webhook',
        job.providerEventType,
        job.correlationId ?? null,
      );

      await tx.payout.update({
        where: { id: current.id },
        data: { transferLeaseToken: null, transferLockedAt: null },
      });
      await (tx as any).payoutEvent.updateMany({
        where: { providerEventKey: job.providerEventKey },
        data: { processedAt: new Date() },
      });
    });
  }

  private async recordPaystackWebhookReceipt(
    payload: Record<string, any>,
    context: WebhookContext,
  ) {
    if (identityEvent(payload?.event)) throw new BadRequestException('Use the canonical identity event ingress');
    const correlationId = this.resolveWebhookCorrelationId(context);

    const authentication = this.isAllowedPaystackWebhookIp(context)
      ? authenticatePaystackWebhook(context.headers, context.rawBody) : null;
    const merchant = authentication?.merchant ?? null;
    if (!merchant) {
      await this.recordWebhookIngressRejection({
        rejectionReason: 'INVALID_SIGNATURE',
        correlationId,
        context,
        payloadSnapshot: payload,
        providerEventType: String(payload?.event || '').trim() || null,
      });
      this.logger.warn(
        `Rejected payout webhook due to origin verification failure (${
          authentication ? describePaystackWebhookRejection(authentication) : 'reason=SOURCE_IP_NOT_ALLOWED'
        })`,
      );
      throw new UnauthorizedException('Invalid provider webhook.');
    }

    const eventType = String(payload?.event || '').trim();
    if (!eventType.startsWith('transfer.')) {
      await this.recordWebhookIngressRejection({
        rejectionReason: 'MALFORMED_PAYLOAD',
        correlationId,
        context,
        payloadSnapshot: payload,
        providerEventType: eventType || null,
      });
      return null;
    }

    const providerPayload = this.asObject(payload?.data) ?? payload;
    const transferCode = this.extractTransferCode(providerPayload);
    const transferReference = this.extractTransferReference(providerPayload);

    if (!transferCode && !transferReference) {
      await this.recordWebhookIngressRejection({
        rejectionReason: 'MALFORMED_PAYLOAD',
        correlationId,
        context,
        payloadSnapshot: payload,
        providerEventType: eventType,
      });
      this.logger.warn(
        `Rejected payout webhook ${eventType}: missing transfer reference`,
      );
      return null;
    }

    const payout = await this.prisma.payout.findFirst({
      where: {
        paystackMerchantId: merchant, paystackEnvironment: 'test',
        OR: [
          ...(transferCode ? [{ providerTransferCode: transferCode }] : []),
          ...(transferReference
            ? [{ providerTransferReference: transferReference }]
            : []),
          ...(transferReference
            ? [{ gatewayReference: transferReference }]
            : []),
        ],
      },
      include: this.payoutInclude(),
    });

    if (!payout) {
      await this.recordWebhookIngressRejection({
        rejectionReason: 'UNKNOWN_REFERENCE',
        correlationId,
        context,
        payloadSnapshot: payload,
        reference: transferReference ?? transferCode,
        providerEventType: eventType,
      });
      this.logger.warn(
        `Payout webhook ${eventType}: unknown transfer (${transferCode ?? transferReference})`,
      );
      return null;
    }

    const unscopedKey = this.computeProviderEventKey(
      eventType,
      providerPayload,
      payout.id,
    );

    const providerEventKey = unscopedKey ? `test:${merchant}:${unscopedKey}` : null;
    if (!providerEventKey) {
      await this.recordWebhookIngressRejection({
        rejectionReason: 'MALFORMED_PAYLOAD',
        correlationId,
        context,
        payloadSnapshot: payload,
        reference: payout.id,
        providerEventType: eventType,
      });
      this.logger.warn(
        `Payout webhook ${eventType}: unable to compute event key`,
      );
      return null;
    }

    try {
      await withSecurityWrite(this.prisma, async (tx) => (tx as any).payoutEvent.create({
        data: {
          id: uuidv4(),
          payoutId: payout.id,
          type: 'WEBHOOK_RECEIVED',
          source: 'webhook-receipt',
          correlationId,
          providerEventKey,
          providerEventType: eventType,
          providerEventReceivedAt: new Date(),
          payload,
        },
      }));
    } catch (error: any) {
      const message = String(error?.message || '');
      if (
        message.includes('providerEventKey') ||
        message.includes('Unique constraint')
      ) {
        const existing = await (this.prisma as any).payoutEvent.findFirst({
          where: { providerEventKey },
          select: { processedAt: true, correlationId: true },
        });
        return {
          payoutId: payout.id,
          providerEventKey,
          providerEventType: eventType,
          correlationId: existing?.correlationId ?? correlationId,
          processedAt: existing?.processedAt ?? null,
        };
      }
      throw error;
    }

    return {
      payoutId: payout.id,
      providerEventKey,
      providerEventType: eventType,
      correlationId,
      processedAt: null,
    };
  }

  private payoutInclude() {
    return {
      brand: { select: { id: true, name: true } },
      assignedAdmin: {
        select: adminUserDisplaySelect,
      },
      approvedBy: {
        select: adminUserDisplaySelect,
      },
    };
  }

  private summarizeStorePaymentAccount(account: any) {
    return {
      id: account?.id ?? null,
      status: account?.status ?? 'PENDING_SETUP',
      provider: account?.provider ?? 'PAYSTACK',
      bankName: account?.bankName ?? null,
      accountName: account?.accountName ?? null,
      maskedAccountNumber:
        account?.accountNumberLast4 != null
          ? `******${String(account.accountNumberLast4)}`
          : null,
      subaccountCode: account?.subaccountCode ?? null,
      transferRecipientCode: account?.transferRecipientCode ?? null,
      transferRecipientActive: Boolean(account?.transferRecipientActive),
      lastSyncError: account?.lastSyncError ?? null,
      subaccountLastSyncAt: account?.subaccountLastSyncAt ?? null,
      transferRecipientLastSyncAt: account?.transferRecipientLastSyncAt ?? null,
      updatedAt: account?.updatedAt ?? null,
    };
  }

  private async applyProviderTransferSync(
    tx: any,
    payout: any,
    providerPayload: Record<string, any>,
    source:
      | 'provider-initiate'
      | 'provider-finalize'
      | 'provider-fetch'
      | 'provider-webhook',
    providerEventType?: string,
    correlationId?: string | null,
  ) {
    const now = new Date();
    this.assertTransferMatches(payout, providerPayload);
    const expectedWebhookStatus: Record<string, string> = {
      'transfer.success': 'SUCCESS',
      'transfer.failed': 'FAILED',
      'transfer.reversed': 'REVERSED',
    };
    if (
      providerEventType &&
      expectedWebhookStatus[providerEventType] &&
      expectedWebhookStatus[providerEventType] !==
        this.normalizeProviderStatus(providerPayload.status)
    ) {
      throw new ConflictException(
        'Provider webhook status contradicts its transfer event.',
      );
    }
    const nextStatus = this.mapProviderTransferStatus(
      providerEventType,
      providerPayload?.status,
    );
    if (payout.status === PayoutStatus.REJECTED) {
      if (nextStatus === PayoutStatus.PAID) {
        return reconcileLateSuccessAfterReleaseInTx(tx, {
          payout,
          providerPayload,
          source,
          providerEventType: providerEventType ?? 'transfer.success',
          correlationId: correlationId ?? null,
          ledgerService: this.ledgerService,
          onAlert: (details) =>
            this.emitReliabilityAlert('LATE_SUCCESS_AFTER_REJECTION', details),
        });
      }
      await this.createPayoutEvent(tx, {
        payoutId: payout.id,
        type: 'STALE_TRANSFER_RESPONSE',
        source,
        correlationId: correlationId ?? null,
        providerEventType: providerEventType ?? null,
        processedAt: now,
        payload: providerPayload,
      });
      return payout;
    }

    if (
      payout.status === PayoutStatus.RECONCILIATION_REVIEW &&
      nextStatus === PayoutStatus.PAID
    ) {
      const reservations = await sumReservedPayoutSourceAmount(tx, payout.id);
      const hasLateRejectionMarker = Boolean(
        await (tx as any).payoutEvent?.findFirst?.({
          where: { payoutId: payout.id, type: 'LATE_SUCCESS_AFTER_REJECTION' },
          select: { id: true },
        }),
      );
      if (
        payout.providerTransferReversedAt ||
        hasLateRejectionMarker ||
        (reservations.customCount === 0 && reservations.standardCount === 0)
      ) {
        await this.createPayoutEvent(tx, {
          payoutId: payout.id,
          type: 'STALE_TRANSFER_RESPONSE',
          source,
          correlationId: correlationId ?? null,
          providerEventType: providerEventType ?? null,
          processedAt: now,
          payload: providerPayload,
        });
        return payout;
      }
    }

    if (
      (payout.providerTransferReversedAt &&
        nextStatus !== PayoutStatus.RECONCILIATION_REVIEW) ||
      (payout.status === PayoutStatus.PAID &&
        ![PayoutStatus.PAID, PayoutStatus.RECONCILIATION_REVIEW].includes(
          nextStatus as any,
        )) ||
      (payout.status === PayoutStatus.FAILED &&
        nextStatus === PayoutStatus.PROCESSING)
    ) {
      await this.createPayoutEvent(tx, {
        payoutId: payout.id,
        type: 'STALE_TRANSFER_RESPONSE',
        source,
        processedAt: now,
        payload: providerPayload,
      });
      return payout;
    }
    const failureMessage = this.extractTransferFailureMessage(providerPayload);
    const nextData: Record<string, unknown> = {
      provider: 'PAYSTACK',
      providerRecipientCode:
        this.extractRecipientCode(providerPayload) ??
        payout.providerRecipientCode ??
        null,
      providerRecipientId:
        this.extractRecipientId(providerPayload) ??
        payout.providerRecipientId ??
        null,
      providerTransferCode:
        this.extractTransferCode(providerPayload) ??
        payout.providerTransferCode ??
        null,
      providerTransferId:
        this.extractTransferId(providerPayload) ??
        payout.providerTransferId ??
        null,
      providerTransferReference:
        this.extractTransferReference(providerPayload) ??
        payout.providerTransferReference ??
        null,
      providerTransferStatus:
        this.normalizeProviderStatus(providerPayload?.status) ??
        payout.providerTransferStatus ??
        null,
      providerTransferFailureCode:
        this.extractTransferFailureCode(providerPayload) ??
        payout.providerTransferFailureCode ??
        null,
      providerTransferFailureMessage: failureMessage ?? null,
      providerTransferPayload: providerPayload,
      gatewayReference:
        this.extractTransferReference(providerPayload) ??
        payout.gatewayReference ??
        null,
    };

    if (!payout.providerTransferInitiatedAt) {
      nextData.providerTransferInitiatedAt = now;
    }

    if (nextStatus === PayoutStatus.PROCESSING) {
      nextData.status = PayoutStatus.PROCESSING;
      nextData.processedAt = payout.processedAt ?? now;
      nextData.statusReason = null;
    }

    if (nextStatus === PayoutStatus.PAID) {
      nextData.status = PayoutStatus.PAID;
      nextData.paidAt = payout.paidAt ?? now;
      nextData.providerTransferFinalizedAt = now;
      nextData.failureReason = null;
      nextData.statusReason = null;
    }

    if (nextStatus === PayoutStatus.FAILED) {
      const normalizedFailure =
        this.normalizeProviderStatus(providerPayload?.status) ?? '';
      const nonRetriable =
        NON_RETRIABLE_PROVIDER_FAILURE_STATUSES.has(normalizedFailure);
      nextData.status = nonRetriable ? PayoutStatus.REJECTED : PayoutStatus.FAILED;
      nextData.failureReason =
        failureMessage || 'Paystack reported that the payout failed';
      nextData.statusReason = nonRetriable
        ? `Confirmed non-retriable Paystack failure (${normalizedFailure}); source reservations released.`
        : nextData.failureReason;
    }

    if (nextStatus === PayoutStatus.RECONCILIATION_REVIEW) {
      nextData.status = PayoutStatus.RECONCILIATION_REVIEW;
      nextData.providerTransferReversedAt = now;
      nextData.statusReason =
        failureMessage ||
        'Paystack reported that the payout transfer was reversed';
    }

    const updated = await tx.payout.update({
      where: { id: payout.id },
      data: nextData,
      include: this.payoutInclude(),
    });

    await this.applyPayoutStatusSideEffects(
      tx,
      payout,
      updated,
      now,
      updated.status,
    );

    await this.createPayoutEvent(tx, {
      payoutId: payout.id,
      type: `STATUS_${updated.status}`,
      source,
      correlationId: correlationId ?? null,
      providerEventType:
        providerEventType ??
        this.normalizeProviderStatus(providerPayload?.status),
      providerEventReceivedAt: source === 'provider-webhook' ? now : null,
      processedAt: now,
      payload: providerPayload,
    });

    return updated;
  }

  private async applyPayoutStatusSideEffects(
    tx: any,
    previous: any,
    current: any,
    now: Date,
    nextStatus: PayoutStatus,
  ) {
    if (
      previous.status === PayoutStatus.REJECTED &&
      nextStatus === PayoutStatus.PAID
    ) {
      throw new ConflictException(
        'A rejected payout cannot transition into ordinary PAID status after reservation release.',
      );
    }

    if (
      nextStatus === PayoutStatus.PAID &&
      previous.status !== PayoutStatus.PAID
    ) {
      const [linkedAllocationSummary, linkedLedgerSourceSummary] =
        await Promise.all([
          tx.customOrderLedgerAllocation.aggregate({
            where: {
              payoutId: current.id,
              status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
              paidOutAt: null,
            },
            _sum: { netBrandAmount: true },
            _count: { id: true },
          }),
          (tx as any).payoutLedgerSourceAllocation.aggregate({
            where: { payoutId: current.id },
            _sum: { amount: true },
            _count: { id: true },
          }),
        ]);

      const expectedNetDecimal = new Prisma.Decimal(
        linkedAllocationSummary._sum.netBrandAmount ?? 0,
      ).plus(new Prisma.Decimal(linkedLedgerSourceSummary._sum.amount ?? 0));
      const payoutAmountDecimal = new Prisma.Decimal(current.amount ?? 0);
      const payoutCurrency = String(current.currency || 'NGN')
        .trim()
        .toUpperCase();

      if (
        ((linkedAllocationSummary._count?.id ?? 0) > 0 ||
          (linkedLedgerSourceSummary._count?.id ?? 0) > 0) &&
        !minorUnitsEqual(expectedNetDecimal, payoutAmountDecimal, payoutCurrency)
      ) {
        throw new ConflictException(
          'Payout amount no longer matches the linked payout source reservations',
        );
      }

      await tx.customOrderLedgerAllocation.updateMany({
        where: {
          payoutId: current.id,
          status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          paidOutAt: null,
        },
        data: {
          status: CustomOrderLedgerAllocationStatus.PAID_OUT,
          paidOutAt: now,
        },
      });

      await this.ledgerService.postPayoutDisbursed(tx, current);
      await this.financialDocumentsService.issuePayoutSettlementStatement(tx, {
        payoutId: current.id,
        brandId: current.brandId,
        brandName: current.brand?.name ?? null,
        currency: current.currency,
        amount: Number(current.amount),
      });
      await this.financialDocumentsService.issueCommissionInvoice(tx, {
        payoutId: current.id,
        brandId: current.brandId,
        brandName: current.brand?.name ?? null,
        currency: current.currency,
        amount: Number(current.amount),
      });
    }

    if (
      nextStatus === PayoutStatus.RECONCILIATION_REVIEW &&
      current.providerTransferReversedAt
    ) {
      await this.ledgerService.postPayoutReversed(tx, current);
    }

    if (
      nextStatus === PayoutStatus.REJECTED &&
      previous.status !== PayoutStatus.REJECTED
    ) {
      await releasePayoutSourceReservations(tx, current.id);
    }
  }

  private async createPayoutEvent(
    tx: any,
    params: {
      payoutId: string;
      type: string;
      source: string;
      correlationId?: string | null;
      providerEventType?: string | null;
      providerEventReceivedAt?: Date | null;
      processedAt?: Date | null;
      payload?: Record<string, any> | null;
    },
  ) {
    await (tx as any).payoutEvent.create({
      data: {
        id: uuidv4(),
        payoutId: params.payoutId,
        type: params.type,
        source: params.source,
        correlationId: params.correlationId ?? null,
        providerEventType: params.providerEventType ?? null,
        providerEventReceivedAt: params.providerEventReceivedAt ?? null,
        processedAt: params.processedAt ?? null,
        payload: params.payload ?? null,
      },
    });
  }

  private async lockPayoutForUpdate(tx: any, payoutId: string) {
    await lockPayoutSource(tx, payoutId);
  }

  private assertTransferMatches(payout: any, payload: Record<string, any>) {
    const reference = this.extractTransferReference(payload);
    const code = this.extractTransferCode(payload);
    const amount = new Prisma.Decimal(payout.amount).times(100);
    const returnedAmount = Number(payload.amount);
    const status = this.normalizeProviderStatus(payload.status);
    const knownStatuses = [
      'SUCCESS',
      'FAILED',
      'FAILURE',
      'REVERSED',
      'REVERSAL',
      'OTP',
      'PENDING',
      'PROCESSING',
      'RECEIVED',
      'ABANDONED',
      'BLOCKED',
      'REJECTED',
    ];
    if (
      (!reference && !code) ||
      (reference &&
        payout.providerTransferReference &&
        reference !== payout.providerTransferReference) ||
      (code &&
        payout.providerTransferCode &&
        code !== payout.providerTransferCode) ||
      !Number.isSafeInteger(returnedAmount) ||
      !amount.equals(returnedAmount) ||
      String(payload.currency ?? '').toUpperCase() !==
        payout.currency.toUpperCase() ||
      !status ||
      !knownStatuses.includes(status) ||
      (this.extractRecipientCode(payload) &&
        payout.providerRecipientCode &&
        this.extractRecipientCode(payload) !== payout.providerRecipientCode)
    ) {
      throw new ConflictException(
        'Provider transfer details do not match the reserved payout. Reconciliation is required.',
      );
    }
  }

  private buildTransferReference(payoutId: string) {
    return `wiez-payout-${payoutId}`.toLowerCase();
  }

  private isPayoutTransferExecutionEnabled() {
    return paystackExecutionEnabled('PAYOUT_TRANSFERS');
  }

  private getTransferOtpMode(): 'DISABLED' | 'REQUIRED' {
    const value = String(process.env.PAYSTACK_TRANSFER_OTP_MODE ?? 'DISABLED')
      .trim()
      .toUpperCase();
    return value === 'REQUIRED' ? 'REQUIRED' : 'DISABLED';
  }

  private async assertPayoutSourceReservations(
    tx: any,
    payoutId: string,
    payoutAmount: number | Prisma.Decimal,
    payoutCurrency = 'NGN',
  ) {
    const [customOrderAllocations, standardOrderAllocations] =
      await Promise.all([
        tx.customOrderLedgerAllocation.aggregate({
          where: {
            payoutId,
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
            paidOutAt: null,
          },
          _sum: { netBrandAmount: true },
          _count: { id: true },
        }),
        (tx as any).payoutLedgerSourceAllocation.aggregate({
          where: { payoutId },
          _sum: { amount: true },
          _count: { id: true },
        }),
      ]);

    const linkedSourcesCount =
      Number(customOrderAllocations?._count?.id ?? 0) +
      Number(standardOrderAllocations?._count?.id ?? 0);
    if (linkedSourcesCount === 0) {
      throw new ConflictException(
        'This payout no longer has active source reservations',
      );
    }

    const linkedSourcesTotalDecimal = new Prisma.Decimal(
      customOrderAllocations?._sum?.netBrandAmount ?? 0,
    ).plus(new Prisma.Decimal(standardOrderAllocations?._sum?.amount ?? 0));
    const normalizedCurrency = String(payoutCurrency || 'NGN')
      .trim()
      .toUpperCase();
    if (
      !minorUnitsEqual(
        linkedSourcesTotalDecimal,
        new Prisma.Decimal(payoutAmount ?? 0),
        normalizedCurrency,
      )
    ) {
      throw new ConflictException(
        'Payout amount no longer matches reserved payout source allocations',
      );
    }
  }

  private getRequiredPaystackSecret() {
    const secret = resolvePaystackSecret();
    if (!secret) {
      throw new BadRequestException(
        `Paystack secret is required for payout execution. Configure one of: ${describePaystackSecretEnvKeys()}`,
      );
    }
    return secret;
  }

  private async callPaystack(
    path: string,
    init?: RequestInit & { bodyJson?: Record<string, unknown> },
    secret?: string,
  ) {
    if ((init?.method ?? 'GET').toUpperCase() !== 'GET') {
      requirePaystackExecution(path === '/transfer/finalize_transfer' ? 'PAYOUT_FINALIZE' : 'PAYOUT_TRANSFERS');
    }
    if (!secret) throw new ConflictException('Payout origin is missing.');
    const { bodyJson, headers, ...rest } = init ?? {};
    const requestHeaders: Record<string, string> = {
      Authorization: `Bearer ${secret}`,
      Accept: 'application/json',
      ...(headers as Record<string, string> | undefined),
    };
    if (bodyJson) {
      requestHeaders['Content-Type'] = 'application/json';
    }

    const response = await fetch(`https://api.paystack.co${path}`, {
      ...rest,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: requestHeaders,
      body: bodyJson ? JSON.stringify(bodyJson) : rest.body,
    });

    let payload: Record<string, any> | null = null;
    try {
      payload = (await response.json()) as Record<string, any>;
    } catch {
      payload = null;
    }

    if (!response.ok || payload?.status === false || !payload?.data) {
      throw new BadGatewayException(
        String(payload?.message || 'Paystack payout request failed'),
      );
    }

    return (payload.data ?? payload) as Record<string, any>;
  }

  private resolveWebhookCorrelationId(context: WebhookContext): string {
    const candidate =
      context.correlationId ??
      this.getHeader(context.headers, 'x-correlation-id') ??
      this.getHeader(context.headers, 'x-request-id');
    const normalized = String(candidate ?? '').trim();
    if (normalized) {
      return normalized.slice(0, 128);
    }
    return `payout-webhook-${uuidv4()}`;
  }

  private async recordWebhookIngressRejection(params: {
    rejectionReason:
      | 'INVALID_SIGNATURE'
      | 'UNKNOWN_REFERENCE'
      | 'MALFORMED_PAYLOAD';
    correlationId: string;
    context: WebhookContext;
    payloadSnapshot: unknown;
    reference?: string | null;
    providerEventType?: string | null;
  }): Promise<void> {
    const auditModel = (this.prisma as any).webhookIngressAudit;
    if (!auditModel?.create) {
      this.emitReliabilityAlert('PAYOUT_WEBHOOK_AUDIT_MODEL_UNAVAILABLE', {
        rejectionReason: params.rejectionReason,
        reference: params.reference ?? null,
        correlationId: params.correlationId,
      });
      throw new InternalServerErrorException(
        'Webhook audit persistence is unavailable for payout webhook handling.',
      );
    }

    try {
      await auditModel.create({
        data: {
          domain: 'PAYOUT',
          provider: 'PAYSTACK',
          rejectionReason: params.rejectionReason,
          correlationId: params.correlationId,
          reference: params.reference ?? null,
          providerEventType: params.providerEventType ?? null,
          remoteAddress: params.context.remoteAddress ?? null,
          headersSnapshot: this.buildWebhookHeadersSnapshot(
            params.context.headers,
          ),
          payloadSnapshot: params.payloadSnapshot as Prisma.InputJsonValue,
          receivedAt: new Date(),
        },
      });
    } catch (error) {
      this.emitReliabilityAlert('PAYOUT_WEBHOOK_AUDIT_PERSIST_FAILED', {
        rejectionReason: params.rejectionReason,
        reference: params.reference ?? null,
        correlationId: params.correlationId,
        providerEventType: params.providerEventType ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new InternalServerErrorException(
        'Failed to persist payout webhook ingress audit record.',
      );
    }
  }

  private emitReliabilityAlert(
    code: string,
    details: Record<string, unknown>,
  ): void {
    this.logger.error(`ALERT ${code} ${JSON.stringify(details)}`);
  }

  private buildWebhookHeadersSnapshot(
    headers: Record<string, any>,
  ): Record<string, string | string[]> {
    const snapshot: Record<string, string | string[]> = {};

    for (const [key, value] of Object.entries(headers ?? {})) {
      if (value == null) {
        continue;
      }

      if (Array.isArray(value)) {
        const normalized = value
          .map((entry) => String(entry ?? '').trim())
          .filter(Boolean);
        if (normalized.length > 0) {
          snapshot[key.toLowerCase()] = normalized;
        }
        continue;
      }

      const normalized = String(value).trim();
      if (normalized) {
        snapshot[key.toLowerCase()] = normalized;
      }
    }

    return snapshot;
  }

  private isAllowedPaystackWebhookIp(context: WebhookContext) {
    const disabled = String(
      process.env.PAYSTACK_WEBHOOK_IP_ALLOWLIST_DISABLED ?? '',
    )
      .trim()
      .toLowerCase();
    if (['1', 'true', 'yes'].includes(disabled)) {
      return false;
    }

    const configuredIps = String(
      process.env.PAYSTACK_WEBHOOK_IP_ALLOWLIST ?? '',
    )
      .split(',')
      .map((value) => this.normalizeIp(value))
      .filter((value): value is string => Boolean(value));
    const allowlist = new Set<string>(
      configuredIps.length > 0 ? configuredIps : [...PAYSTACK_WEBHOOK_IPS],
    );
    const candidates = this.extractRequestIps(context);

    return candidates.some((candidate) => allowlist.has(candidate));
  }

  private extractRequestIps(context: WebhookContext) {
    const directIp = this.normalizeIp(context.remoteAddress);
    return directIp ? [directIp] : [];
  }

  private normalizeIp(value: string | null | undefined) {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
      return null;
    }
    if (normalized.startsWith('::ffff:')) {
      return normalized.slice(7);
    }
    return normalized;
  }

  private getHeader(headers: Record<string, any>, name: string) {
    const target = name.toLowerCase();
    for (const [headerName, value] of Object.entries(headers ?? {})) {
      if (headerName.toLowerCase() === target) {
        return Array.isArray(value)
          ? String(value[0] ?? '').trim()
          : String(value ?? '').trim();
      }
    }
    return null;
  }



  private computeProviderEventKey(
    providerEventType: string | null | undefined,
    payload: Record<string, any>,
    payoutId: string,
  ) {
    const parts = [
      'PAYSTACK',
      payoutId,
      providerEventType,
      this.extractTransferCode(payload),
      this.extractTransferReference(payload),
      this.normalizeProviderStatus(payload?.status),
      payload?.updatedAt ??
        payload?.createdAt ??
        payload?.transferred_at ??
        null,
    ]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean);

    return parts.length > 0 ? parts.join(':') : null;
  }

  private mapProviderTransferStatus(
    providerEventType: string | null | undefined,
    rawStatus: string | null | undefined,
  ): PayoutStatus {
    const event = String(providerEventType || '')
      .trim()
      .toLowerCase();
    if (event === 'transfer.success') {
      return PayoutStatus.PAID;
    }
    if (event === 'transfer.failed') {
      return PayoutStatus.FAILED;
    }
    if (event === 'transfer.reversed') {
      return PayoutStatus.RECONCILIATION_REVIEW;
    }

    switch (
      String(rawStatus || '')
        .trim()
        .toLowerCase()
    ) {
      case 'success':
        return PayoutStatus.PAID;
      case 'failed':
      case 'failure':
      case 'error':
      case 'abandoned':
      case 'blocked':
      case 'rejected':
        return PayoutStatus.FAILED;
      case 'reversed':
      case 'reversal':
        return PayoutStatus.RECONCILIATION_REVIEW;
      case 'otp':
      case 'pending':
      case 'processing':
      default:
        return PayoutStatus.PROCESSING;
    }
  }

  private normalizeProviderStatus(value: unknown) {
    const normalized = String(value ?? '').trim();
    return normalized ? normalized.toUpperCase() : null;
  }

  private extractTransferCode(payload: Record<string, any>) {
    const value = payload?.transfer_code;
    return value != null ? String(value).trim() || null : null;
  }

  private extractTransferReference(payload: Record<string, any>) {
    const value = payload?.reference;
    return value != null ? String(value).trim() || null : null;
  }

  private extractTransferId(payload: Record<string, any>) {
    const value = payload?.id ?? payload?.request;
    return value != null ? String(value).trim() || null : null;
  }

  private extractRecipientCode(payload: Record<string, any>) {
    const value =
      payload?.recipient?.recipient_code ??
      payload?.recipient_code ??
      (typeof payload?.recipient === 'string' ? payload.recipient : null);
    return value != null ? String(value).trim() || null : null;
  }

  private extractRecipientId(payload: Record<string, any>) {
    const value = payload?.recipient?.id;
    return value != null ? String(value).trim() || null : null;
  }

  private extractTransferFailureCode(payload: Record<string, any>) {
    const value = payload?.failure_code ?? payload?.status ?? null;
    return value != null ? String(value).trim() || null : null;
  }

  private extractTransferFailureMessage(payload: Record<string, any>) {
    if (Array.isArray(payload?.failures) && payload.failures.length > 0) {
      return payload.failures
        .map((entry: any) =>
          String(entry?.message ?? entry?.reason ?? entry ?? '').trim(),
        )
        .filter(Boolean)
        .join('; ');
    }

    const value =
      payload?.failure_reason ??
      payload?.message ??
      payload?.recipient?.message ??
      null;
    return value != null ? String(value).trim() || null : null;
  }

  private asObject(value: unknown) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : null;
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  private assertOwnership(
    assignedAdminId: string | null,
    actorId: string,
    actorRole: Role,
  ) {
    if (actorRole === Role.SuperAdmin) {
      return;
    }

    if (!assignedAdminId) {
      throw new ForbiddenException(
        'Payout must be claimed before it can be updated',
      );
    }

    if (assignedAdminId !== actorId) {
      throw new ForbiddenException('Payout is assigned to another admin');
    }
  }

  private assertManualPaidTransitionIsProviderConfirmed(payout: any) {
    const transferCode = String(payout?.providerTransferCode ?? '').trim();
    if (!transferCode) {
      throw new ConflictException(
        'Cannot mark payout as PAID without an initiated provider transfer code',
      );
    }

    const providerStatus = this.normalizeProviderStatus(
      payout?.providerTransferStatus,
    );
    if (providerStatus !== 'SUCCESS') {
      throw new ConflictException(
        'Cannot mark payout as PAID until provider transfer status is SUCCESS. Refresh provider status or wait for webhook confirmation.',
      );
    }
  }

  async reconcileStaleFailedPayouts(
    maxAgeHours = Number(process.env.FAILED_PAYOUT_AUTO_RELEASE_HOURS ?? 24),
    options?: {
      limit?: number;
      shouldContinue?: () => Promise<boolean>;
    },
  ): Promise<{
    scanned: number;
    releasedCount: number;
    reconciledPaidCount: number;
    skippedCount: number;
    failedCount: number;
    abortedEarly?: boolean;
  }> {
    const safeHours =
      Number.isFinite(maxAgeHours) && maxAgeHours > 0 ? maxAgeHours : 24;
    const cutoff = new Date(Date.now() - safeHours * 60 * 60 * 1000);
    const take = Math.min(
      Math.max(Number(options?.limit ?? 100) || 100, 1),
      100,
    );
    const candidates = await this.prisma.payout.findMany({
      where: {
        status: PayoutStatus.FAILED,
        transferLeaseToken: null,
        updatedAt: { lte: cutoff },
      },
      take,
      orderBy: { updatedAt: 'asc' },
    });

    let releasedCount = 0;
    let reconciledPaidCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let abortedEarly = false;

    for (const candidate of candidates) {
      if (options?.shouldContinue) {
        const canContinue = await options.shouldContinue();
        if (!canContinue) {
          abortedEarly = true;
          break;
        }
      }
      try {
        const snapshot =
          candidate && (candidate as any).currency
            ? candidate
            : await this.prisma.payout.findUnique({ where: { id: candidate.id } });
        if (
          !snapshot ||
          snapshot.status !== PayoutStatus.FAILED ||
          snapshot.transferLeaseToken
        ) {
          skippedCount += 1;
          continue;
        }

        const verification = await verifyPaystackTransferForRelease(snapshot);

        if (verification.outcome === 'CONFIRMED_SUCCESS') {
          const reconciled = await withSecurityTransaction(
            this.prisma,
            async (tx) => {
              await this.lockPayoutForUpdate(tx, snapshot.id);
              const current = await tx.payout.findUnique({
                where: { id: snapshot.id },
                include: this.payoutInclude(),
              });
              if (
                !current ||
                current.status !== PayoutStatus.FAILED ||
                current.transferLeaseToken
              ) {
                return false;
              }
              await this.applyProviderTransferSync(
                tx,
                current,
                verification.providerPayload,
                'provider-fetch',
                'transfer.success',
              );
              return true;
            },
          );
          if (reconciled) {
            reconciledPaidCount += 1;
          } else {
            skippedCount += 1;
          }
          continue;
        }

        if (
          verification.outcome !== 'NEVER_SUBMITTED' &&
          verification.outcome !== 'CONFIRMED_FAILED'
        ) {
          if (verification.outcome === 'MISMATCH') {
            this.emitReliabilityAlert('PAYOUT_STALE_RECONCILE_MISMATCH', {
              payoutId: snapshot.id,
              reason: verification.reason,
              providerStatus: verification.providerStatus,
            });
          }
          skippedCount += 1;
          continue;
        }

        const released = await withSecurityTransaction(
          this.prisma,
          async (tx) => {
            await this.lockPayoutForUpdate(tx, snapshot.id);
            const current = await tx.payout.findUnique({
              where: { id: snapshot.id },
            });
            if (
              !current ||
              current.status !== PayoutStatus.FAILED ||
              current.transferLeaseToken
            ) {
              return false;
            }
            if (
              Boolean(current.providerTransferInitiatedAt) !==
                Boolean(snapshot.providerTransferInitiatedAt) ||
              (current.providerTransferCode ?? null) !==
                (snapshot.providerTransferCode ?? null) ||
              (current.providerTransferReference ?? null) !==
                (snapshot.providerTransferReference ?? null)
            ) {
              return false;
            }

            const reservations = await sumReservedPayoutSourceAmount(
              tx,
              current.id,
            );
            const now = new Date();
            const reason =
              current.failureReason ||
              'Stale failed payout auto-rejected after provider failure verification';
            const guard = await tx.payout.updateMany({
              where: {
                id: current.id,
                status: PayoutStatus.FAILED,
                transferLeaseToken: null,
              },
              data: {
                status: PayoutStatus.REJECTED,
                statusReason: reason,
              },
            });
            if ((guard?.count ?? 0) !== 1) {
              return false;
            }

            await releasePayoutSourceReservations(tx, current.id);
            await this.createPayoutEvent(tx, {
              payoutId: current.id,
              type: 'PAYOUT_AUTO_RELEASED_FROM_FAILED',
              source: 'failed-payout-auto-release',
              processedAt: now,
              payload: {
                previousStatus: current.status,
                providerVerificationOutcome: verification.outcome,
                providerTransferStatus: verification.providerStatus,
                releasedReservationAmount: reservations.totalAmount,
                cutoffHours: safeHours,
              },
            });
            return true;
          },
        );
        if (released) {
          releasedCount += 1;
        } else {
          skippedCount += 1;
        }
      } catch (error) {
        failedCount += 1;
        this.logger.warn(
          `Stale failed payout reconcile failed for ${candidate?.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return {
      scanned: candidates.length,
      releasedCount,
      reconciledPaidCount,
      skippedCount,
      failedCount,
      ...(abortedEarly ? { abortedEarly: true } : {}),
    };
  }
}
