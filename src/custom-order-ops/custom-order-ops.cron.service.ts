import { Injectable, Logger, Optional } from '@nestjs/common';
import { CustomOrderQueueService } from 'src/custom-orders/queue/custom-order-queue.service';
import { isPaymentReferencePaystackDisputed } from 'src/finance/brand-financial-safety';
import {
  CustomOrderActorType,
  CustomOrderCheckoutStatus,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  CustomOrderStatus,
  NotificationType,
  PaymentStatus,
  PaymentSubjectType,
  Prisma,
  Role,
  UserStatus,
} from '@prisma/client';
import { Cron, CronExpression } from '@nestjs/schedule';
import { CustomOrdersPaymentsService } from 'src/custom-orders/custom-orders-payments.service';
import { CustomOrderRefundService } from 'src/custom-orders/custom-order-refund.service';
import { CustomOrderSideEffectsService } from 'src/custom-orders/custom-order-side-effects.service';
import {
  getCachedActiveAdminIds,
  mapPool,
  markAdminAttention as markAdminAttentionFlag,
  markAdminAttentionMany,
  type AdminAttentionReason,
} from 'src/custom-orders/custom-order-admin-attention';
import {
  EXTENSION_POLICY,
  isExtensionTargetPending,
  readExtensionBudget,
} from 'src/custom-orders/custom-order-extension.policy';
import { loadExtensionExpiryContext } from 'src/custom-orders/extension-decision-query';
import {
  ACTIVE_DISPUTE_STATUSES,
  DISPUTE_CLAIM_POLICY,
} from 'src/custom-orders/custom-order-dispute-resolution.policy';
import { LedgerService } from 'src/finance/ledger.service';
import { PaymentRuntimeHealthService } from 'src/payment/payment-runtime-health.service';
import { PrismaService } from 'src/prisma/prisma.service';

const ACCEPTANCE_SLA_WARNING_HOURS = 24;
const ACCEPTANCE_TIMEOUT_HOURS = 48;
const STALE_STAGE_ESCALATION_HOURS = 24;
const ACCEPTANCE_WINDOW_REMINDER_HOURS = 12;
const STALE_OPERATIONAL_STATUS_WARNING_HOURS = 24;
const PAYMENT_RECONCILIATION_LOOKBACK_HOURS = 24 * 14;
const PAYMENT_RECONCILIATION_REVERIFY_MINUTES = 15;
const PAYMENT_RECONCILIATION_BATCH_SIZE = 100;
/** Bounded concurrency for per-order notification fan-out inside crons. */
const CRON_NOTIFY_CONCURRENCY = 10;

@Injectable()
export class CustomOrderOpsCronService {
  private readonly logger = new Logger(CustomOrderOpsCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sideEffects: CustomOrderSideEffectsService,
    private readonly refundService: CustomOrderRefundService,
    private readonly customOrdersPaymentsService: CustomOrdersPaymentsService,
    private readonly paymentRuntimeHealthService: PaymentRuntimeHealthService,
    private readonly ledgerService: LedgerService,
    @Optional() private readonly queue?: CustomOrderQueueService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async processDurableCustomOrderSideEffects(): Promise<void> {
    try {
      const [syncedAnalyticsCount, dispatchedNotificationsCount] =
        await Promise.all([
          this.sideEffects.syncTimelineAnalytics(),
          this.sideEffects.dispatchPendingNotifications(),
        ]);

      if (syncedAnalyticsCount > 0 || dispatchedNotificationsCount > 0) {
        this.logger.log(
          `Processed custom-order side effects: analytics=${syncedAnalyticsCount}, notifications=${dispatchedNotificationsCount}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Durable custom-order side effects cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async reconcilePendingCustomOrderPayments(): Promise<void> {
    const now = new Date();
    const reverifyBefore = new Date(
      now.getTime() - PAYMENT_RECONCILIATION_REVERIFY_MINUTES * 60 * 1000,
    );
    const lookbackStart = new Date(
      now.getTime() - PAYMENT_RECONCILIATION_LOOKBACK_HOURS * 60 * 60 * 1000,
    );

    try {
      const attempts = await this.prisma.paymentAttempt.findMany({
        where: {
          subjectType: PaymentSubjectType.CUSTOM_ORDER,
          providerMode: { in: ['live', 'test'] },
          status: {
            in: ['PENDING', 'REQUIRES_ACTION', 'PROCESSING'],
          },
          buyerId: { not: null },
          createdAt: { gte: lookbackStart },
          OR: [
            { lastVerifiedAt: null },
            { lastVerifiedAt: { lte: reverifyBefore } },
          ],
        },
        select: {
          reference: true,
          buyerId: true,
          provider: true,
        },
        orderBy: [{ lastVerifiedAt: 'asc' }, { createdAt: 'desc' }],
        take: PAYMENT_RECONCILIATION_BATCH_SIZE,
      });

      if (attempts.length === 0) {
        await this.paymentRuntimeHealthService.recordCronHeartbeat(
          'custom-order-payment-reconcile',
          'ok',
          {
            scanned: 0,
            paid: 0,
            unresolved: 0,
            failed: 0,
          },
        );
        return;
      }

      let paid = 0;
      let unresolved = 0;
      let failed = 0;

      for (const attempt of attempts) {
        const buyerId = String(attempt.buyerId ?? '').trim();
        if (!buyerId) {
          failed += 1;
          continue;
        }

        try {
          const verification =
            await this.customOrdersPaymentsService.verifyPaymentByReference(
              buyerId,
              {
                reference: attempt.reference,
                gateway: String(attempt.provider || 'PAYSTACK'),
              },
            );

          if (verification.status === 'PAID') {
            paid += 1;
          } else {
            unresolved += 1;
          }
        } catch (error) {
          failed += 1;
          this.logger.warn(
            `Custom-order payment reconciliation failed for ${attempt.reference}: ${this.formatError(error)}`,
          );
        }
      }

      this.logger.log(
        `Custom-order payment reconciliation processed ${attempts.length} attempt(s): paid=${paid}, unresolved=${unresolved}, failed=${failed}`,
      );

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'custom-order-payment-reconcile',
        'ok',
        {
          scanned: attempts.length,
          paid,
          unresolved,
          failed,
        },
      );
    } catch (error) {
      this.logger.warn(
        `Custom-order payment reconciliation cron failed: ${this.formatError(error)}`,
      );

      await this.paymentRuntimeHealthService.recordCronHeartbeat(
        'custom-order-payment-reconcile',
        'error',
        {
          error: this.formatError(error),
        },
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async notifyOnStaleOperationalStatuses(): Promise<void> {
    const now = new Date();
    const warningThreshold = new Date(
      now.getTime() - STALE_OPERATIONAL_STATUS_WARNING_HOURS * 60 * 60 * 1000,
    );

    try {
      const admins = await this.getActiveAdminIds();
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: {
            in: [
              CustomOrderStatus.ACCEPTED,
              CustomOrderStatus.IN_PRODUCTION,
              CustomOrderStatus.READY_FOR_DISPATCH,
              CustomOrderStatus.IN_TRANSIT,
            ],
          },
          lastBrandProgressUpdateAt: { lte: warningThreshold },
        },
        select: {
          id: true,
          buyerId: true,
          brandId: true,
          status: true,
          lastBrandProgressUpdateAt: true,
        },
        take: 200,
      });

      // Prefetch brand owners once (avoids N brand lookups in the notify loop).
      const brandOwnerByBrandId = await this.loadBrandOwnerMap(
        orders.map((order) => order.brandId),
      );

      await mapPool(orders, CRON_NOTIFY_CONCURRENCY, async (order) => {
        if (!order.lastBrandProgressUpdateAt) {
          return;
        }
        const hoursWaiting = Math.max(
          STALE_OPERATIONAL_STATUS_WARNING_HOURS,
          Math.floor(
            (now.getTime() - order.lastBrandProgressUpdateAt.getTime()) /
              (60 * 60 * 1000),
          ),
        );

        await this.sideEffects.enqueueNotification({
          customOrderId: order.id,
          recipientIds: [order.buyerId],
          notificationType: NotificationType.CUSTOM_ORDER_STALE_STAGE_WARNING,
          target: this.customOrderTarget(order.id),
          payload: {
            customOrderId: order.id,
            status: order.status,
            hoursWaiting,
          },
          dedupeMs: 18 * 60 * 60 * 1000,
          dedupeMatch: { customOrderId: order.id, status: order.status },
        });

        const ownerId = brandOwnerByBrandId.get(order.brandId);
        if (ownerId) {
          await this.sideEffects.enqueueNotification({
            customOrderId: order.id,
            recipientIds: [ownerId],
            notificationType: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
            target: this.studioCustomOrderTarget(order.id),
            payload: {
              customOrderId: order.id,
              status: order.status,
              hoursWaiting,
              reason: 'STALE_OPERATIONAL_STATUS',
            },
            dedupeMs: 18 * 60 * 60 * 1000,
            dedupeMatch: {
              status: order.status,
              reason: 'STALE_OPERATIONAL_STATUS',
            },
          });
        }

        if (admins.length > 0) {
          await this.sideEffects.enqueueNotification({
            customOrderId: order.id,
            recipientIds: admins,
            notificationType:
              NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
            target: this.adminCustomOrderTarget(order.id),
            payload: {
              customOrderId: order.id,
              status: order.status,
              hoursWaiting,
              reason: 'STALE_OPERATIONAL_STATUS',
            },
            dedupeMs: 18 * 60 * 60 * 1000,
            dedupeMatch: {
              status: order.status,
              reason: 'STALE_OPERATIONAL_STATUS',
            },
          });
        }
      });

      if (admins.length > 0 && orders.length > 0) {
        await this.markAdminAttentionMany(
          orders.map((order) => order.id),
          'STALE_OPERATIONAL_STATUS',
        );
      }

      if (orders.length > 0) {
        this.logger.log(
          `Queued ${orders.length} stale operational custom-order reminder(s) for buyer, brand, and admin`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Operational stale-status cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async processAcceptanceSlaRisk(): Promise<void> {
    const now = new Date();
    const warningThreshold = new Date(
      now.getTime() - ACCEPTANCE_SLA_WARNING_HOURS * 60 * 60 * 1000,
    );
    const timeoutThreshold = new Date(
      now.getTime() - ACCEPTANCE_TIMEOUT_HOURS * 60 * 60 * 1000,
    );

    try {
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
          paymentStatus: 'PAID',
          acceptedAt: null,
          createdAt: {
            lte: warningThreshold,
            gt: timeoutThreshold,
          },
        },
        select: {
          id: true,
          buyerId: true,
          brandId: true,
          createdAt: true,
        },
        take: 200,
      });

      const brandOwners = await this.loadBrandOwnerMap(
        orders.map((order) => order.brandId),
      );
      for (const order of orders) {
        const hoursWaiting = Math.max(
          ACCEPTANCE_SLA_WARNING_HOURS,
          Math.floor(
            (now.getTime() - order.createdAt.getTime()) / (60 * 60 * 1000),
          ),
        );

        await this.sideEffects.enqueueNotification({
          customOrderId: order.id,
          recipientIds: [order.buyerId],
          notificationType: NotificationType.CUSTOM_ORDER_ACCEPTANCE_SLA_RISK,
          target: this.customOrderTarget(order.id),
          payload: { customOrderId: order.id, hoursWaiting },
          dedupeMs: 18 * 60 * 60 * 1000,
          dedupeMatch: { customOrderId: order.id },
        });

        await this.notifyBrandOwner(brandOwners.get(order.brandId), order.id, {
          notificationType: NotificationType.CUSTOM_ORDER_REVIEW_REQUIRED,
          payload: { customOrderId: order.id, hoursWaiting },
          target: this.customOrderTarget(order.id),
          dedupeMs: 18 * 60 * 60 * 1000,
          dedupeMatch: { customOrderId: order.id },
        });
      }

      if (orders.length > 0) {
        this.logger.log(
          `Flagged ${orders.length} custom order(s) at acceptance SLA risk`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Acceptance SLA cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async escalateAcceptanceTimeouts(): Promise<void> {
    const now = new Date();
    const timeoutThreshold = new Date(
      now.getTime() - ACCEPTANCE_TIMEOUT_HOURS * 60 * 60 * 1000,
    );

    try {
      const admins = await this.getActiveAdminIds();
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
          paymentStatus: 'PAID',
          acceptedAt: null,
          createdAt: { lte: timeoutThreshold },
        },
        select: {
          id: true,
          buyerId: true,
          brandId: true,
          paymentReference: true,
        },
        take: 100,
      });

      await mapPool(orders, CRON_NOTIFY_CONCURRENCY, async (order) => {
        // Moves to REFUND_IN_PROGRESS (terminal for attention badge) — ops land
        // on the refund-review queue; no sticky attention flag after escalate.
        const escalated = await this.prisma.$transaction(async (tx) => {
          const updated = await tx.customOrder.updateMany({
            where: {
              id: order.id,
              status: CustomOrderStatus.PENDING_BRAND_ACCEPTANCE,
              acceptedAt: null,
            },
            data: {
              status: CustomOrderStatus.REFUND_IN_PROGRESS,
            },
          });
          if (updated.count === 0) {
            return false;
          }

          await tx.customOrderTimelineEvent.create({
            data: {
              customOrderId: order.id,
              actorType: CustomOrderActorType.SYSTEM,
              eventType: 'REFUND_INITIATED',
              payloadJson: {
                reason: 'BRAND_ACCEPTANCE_TIMEOUT',
                autoEscalated: true,
              } as Prisma.InputJsonValue,
            },
          });

          await this.refundService.initiateRefund(tx, {
            customOrderId: order.id,
            reason: 'BRAND_ACCEPTANCE_TIMEOUT',
            actorType: CustomOrderActorType.SYSTEM,
          });

          return true;
        });
        if (!escalated) {
          return;
        }

        await this.sideEffects.enqueueNotification({
          customOrderId: order.id,
          recipientIds: [order.buyerId],
          notificationType:
            NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
          target: this.customOrderTarget(order.id),
          payload: {
            customOrderId: order.id,
            reason: 'BRAND_ACCEPTANCE_TIMEOUT',
          },
        });

        if (admins.length > 0) {
          await this.sideEffects.enqueueNotification({
            customOrderId: order.id,
            recipientIds: admins,
            notificationType:
              NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
            target: this.adminCustomOrderTarget(order.id),
            payload: {
              customOrderId: order.id,
              reason: 'BRAND_ACCEPTANCE_TIMEOUT',
            },
            dedupeMs: 12 * 60 * 60 * 1000,
          });
        }
      });

      if (orders.length > 0) {
        this.logger.log(
          `Escalated ${orders.length} custom order(s) for acceptance timeout`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Acceptance timeout cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async remindAcceptanceWindowDeadline(): Promise<void> {
    const now = new Date();
    const reminderThreshold = new Date(
      now.getTime() + ACCEPTANCE_WINDOW_REMINDER_HOURS * 60 * 60 * 1000,
    );

    try {
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
          buyerAcceptanceWindowEndsAt: {
            gt: now,
            lte: reminderThreshold,
          },
        },
        select: {
          id: true,
          buyerId: true,
          buyerAcceptanceWindowEndsAt: true,
        },
        take: 200,
      });

      for (const order of orders) {
        const hoursRemaining = Math.max(
          1,
          Math.ceil(
            (order.buyerAcceptanceWindowEndsAt!.getTime() - now.getTime()) /
              (60 * 60 * 1000),
          ),
        );

        await this.sideEffects.enqueueNotification({
          customOrderId: order.id,
          recipientIds: [order.buyerId],
          notificationType:
            NotificationType.CUSTOM_ORDER_ACCEPTANCE_WINDOW_REMINDER,
          target: this.customOrderTarget(order.id),
          payload: { customOrderId: order.id, hoursRemaining },
          dedupeMs: 10 * 60 * 60 * 1000,
          dedupeMatch: { customOrderId: order.id },
        });
      }

      if (orders.length > 0) {
        this.logger.log(
          `Queued ${orders.length} custom order acceptance reminder(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Acceptance reminder cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async autoCompleteExpiredAcceptanceWindows(): Promise<void> {
    const now = new Date();

    try {
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
          paymentStatus: PaymentStatus.PAID,
          buyerAcceptanceWindowEndsAt: { lte: now },
          issues: { none: {} },
          disputes: {
            none: {
              status: {
                in: ['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW'],
              },
            },
          },
        },
        select: {
          id: true,
          buyerId: true,
          brandId: true,
          paymentReference: true,
        },
        take: 100,
      });

      const brandOwners = await this.loadBrandOwnerMap(
        orders.map((order) => order.brandId),
      );
      let completedCount = 0;
      for (const order of orders) {
        const completed = await this.prisma.$transaction(async (tx) => {
          if (this.queue) await this.queue.lockBrand(tx, order.brandId);
          // Complaint submission locks the same row. Recheck relations in the
          // following statement so a complaint committed while waiting is seen.
          await tx.$queryRaw`SELECT "id" FROM "CustomOrder" WHERE "id" = ${order.id}::uuid FOR UPDATE`;
          const updated = await tx.customOrder.updateMany({
            where: {
              id: order.id,
              status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION,
              paymentStatus: PaymentStatus.PAID,
              buyerAcceptanceWindowEndsAt: { lte: now },
              issues: { none: {} },
              disputes: {
                none: {
                  status: { in: ['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW'] },
                },
              },
            },
            data: {
              status: CustomOrderStatus.COMPLETED,
              lane: 'TERMINAL',
              orderRevision: { increment: 1 },
              buyerAcceptedAt: now,
              completedAt: now,
            },
          });
          if (updated.count === 0) {
            return false;
          }
          let canRelease = !(await isPaymentReferencePaystackDisputed(
            tx,
            order.paymentReference,
          ));
          if (this.queue) {
            await this.queue.drain(tx, order.brandId, now);
            canRelease =
              canRelease &&
              (await this.queue.capacity(tx, order.brandId, now)).safetyAllowed;
          }

          await tx.customOrderTimelineEvent.create({
            data: {
              customOrderId: order.id,
              actorType: CustomOrderActorType.SYSTEM,
              eventType: 'BUYER_CONFIRMED_DELIVERY',
              payloadJson: { autoCompleted: true } as Prisma.InputJsonValue,
            },
          });
          if (!canRelease) return true;

          const finalAllocation =
            await tx.customOrderLedgerAllocation.findFirst({
              where: {
                customOrderId: order.id,
                allocationType:
                  CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
                status: CustomOrderLedgerAllocationStatus.HELD,
              },
              select: {
                id: true,
                amount: true,
                commissionAmount: true,
                netBrandAmount: true,
                currency: true,
              },
            });

          if (!finalAllocation) {
            return true;
          }

          await tx.customOrderLedgerAllocation.update({
            where: { id: finalAllocation.id },
            data: {
              status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
              eligibleAt: now,
            },
          });

          await this.ledgerService.postCustomOrderFinalRelease(tx, {
            customOrderId: order.id,
            brandId: order.brandId,
            currency: finalAllocation.currency,
            amount: Number(finalAllocation.amount),
            commissionAmount: Number(finalAllocation.commissionAmount),
            netBrandAmount: Number(finalAllocation.netBrandAmount),
          });
          return true;
        });
        if (!completed) continue;
        completedCount++;

        await this.sideEffects.enqueueNotification({
          customOrderId: order.id,
          recipientIds: [order.buyerId],
          notificationType: NotificationType.CUSTOM_ORDER_PROGRESS_UPDATED,
          target: this.customOrderTarget(order.id),
          payload: {
            customOrderId: order.id,
            status: CustomOrderStatus.COMPLETED,
            autoCompleted: true,
          },
          dedupeMs: 60 * 1000,
        });

        await this.notifyBrandOwner(brandOwners.get(order.brandId), order.id, {
          notificationType: NotificationType.CUSTOM_ORDER_PROGRESS_UPDATED,
          target: this.adminCustomOrderTarget(order.id),
          payload: {
            customOrderId: order.id,
            status: CustomOrderStatus.COMPLETED,
            autoCompleted: true,
          },
          dedupeMs: 60 * 1000,
        });
      }

      if (completedCount > 0) {
        this.logger.log(
          `Auto-completed ${completedCount} delivered custom order(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Acceptance window completion cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async warnOnStaleProgressStages(): Promise<void> {
    const now = new Date();

    try {
      const events = await this.prisma.customOrderProgressEvent.findMany({
        where: {
          staleThresholdAt: { lte: now },
          staleBuyerWarnedAt: null,
          customOrder: {
            status: {
              in: [
                CustomOrderStatus.ACCEPTED,
                CustomOrderStatus.IN_PRODUCTION,
                CustomOrderStatus.READY_FOR_DISPATCH,
                CustomOrderStatus.IN_TRANSIT,
              ],
            },
          },
        },
        select: {
          id: true,
          stage: true,
          customOrder: {
            select: {
              id: true,
              buyerId: true,
            },
          },
        },
        take: 200,
      });

      if (events.length > 0) {
        await this.prisma.customOrderProgressEvent.updateMany({
          where: { id: { in: events.map((event) => event.id) } },
          data: { staleBuyerWarnedAt: now },
        });
      }

      for (const event of events) {
        await this.sideEffects.enqueueNotification({
          customOrderId: event.customOrder.id,
          recipientIds: [event.customOrder.buyerId],
          notificationType: NotificationType.CUSTOM_ORDER_STALE_STAGE_WARNING,
          target: this.customOrderTarget(event.customOrder.id),
          payload: {
            customOrderId: event.customOrder.id,
            stage: event.stage,
          },
          dedupeMs: 12 * 60 * 60 * 1000,
        });
      }

      if (events.length > 0) {
        this.logger.log(
          `Warned buyers on ${events.length} stale custom order stage(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Stale stage warning cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async escalatePersistentlyStaleStages(): Promise<void> {
    const now = new Date();
    const escalationThreshold = new Date(
      now.getTime() - STALE_STAGE_ESCALATION_HOURS * 60 * 60 * 1000,
    );

    try {
      const admins = await this.getActiveAdminIds();
      const events = await this.prisma.customOrderProgressEvent.findMany({
        where: {
          staleBuyerWarnedAt: { lte: escalationThreshold },
          adminEscalatedAt: null,
          customOrder: {
            status: {
              in: [
                CustomOrderStatus.ACCEPTED,
                CustomOrderStatus.IN_PRODUCTION,
                CustomOrderStatus.READY_FOR_DISPATCH,
                CustomOrderStatus.IN_TRANSIT,
              ],
            },
          },
        },
        select: {
          id: true,
          stage: true,
          customOrder: {
            select: {
              id: true,
              buyerId: true,
            },
          },
        },
        take: 200,
      });

      const attentionOrderIds: string[] = [];

      await mapPool(events, CRON_NOTIFY_CONCURRENCY, async (event) => {
        await this.prisma.$transaction(async (tx) => {
          await tx.customOrderProgressEvent.update({
            where: { id: event.id },
            data: { adminEscalatedAt: now },
          });

          await tx.customOrderTimelineEvent.create({
            data: {
              customOrderId: event.customOrder.id,
              actorType: CustomOrderActorType.SYSTEM,
              eventType: 'ADMIN_ESCALATED',
              payloadJson: {
                reason: 'STALE_STAGE',
                stage: event.stage,
              } as Prisma.InputJsonValue,
            },
          });
        });

        await this.sideEffects.enqueueNotification({
          customOrderId: event.customOrder.id,
          recipientIds: [event.customOrder.buyerId],
          notificationType:
            NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
          target: this.customOrderTarget(event.customOrder.id),
          payload: {
            customOrderId: event.customOrder.id,
            reason: 'STALE_STAGE',
            stage: event.stage,
          },
          dedupeMs: 12 * 60 * 60 * 1000,
        });

        if (admins.length > 0) {
          await this.sideEffects.enqueueNotification({
            customOrderId: event.customOrder.id,
            recipientIds: admins,
            notificationType:
              NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
            target: this.adminCustomOrderTarget(event.customOrder.id),
            payload: {
              customOrderId: event.customOrder.id,
              reason: 'STALE_STAGE',
              stage: event.stage,
            },
            dedupeMs: 12 * 60 * 60 * 1000,
          });
          attentionOrderIds.push(event.customOrder.id);
        }
      });

      if (attentionOrderIds.length > 0) {
        await this.markAdminAttentionMany(attentionOrderIds, 'STALE_STAGE');
      }

      if (events.length > 0) {
        this.logger.log(
          `Escalated ${events.length} persistently stale custom order stage(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Stale stage escalation cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async cleanupExpiredCheckoutIntents(): Promise<void> {
    try {
      const now = new Date();
      const abandoned = await this.prisma.customOrderCheckoutSession.updateMany(
        {
          where: {
            status: {
              in: [
                CustomOrderCheckoutStatus.SUBMITTED,
                CustomOrderCheckoutStatus.PAYMENT_INITIATED,
              ],
            },
            checkoutIntent: {
              consumedAt: null,
              expiresAt: { lt: now },
            },
          },
          data: {
            status: CustomOrderCheckoutStatus.ABANDONED,
            abandonedAt: now,
          },
        },
      );

      const retentionDays = Math.max(
        7,
        parseInt(
          process.env.CUSTOM_ORDER_CHECKOUT_SESSION_RETENTION_DAYS || '',
          10,
        ) || 14,
      );
      const abandonedCutoff = new Date(
        Date.now() - retentionDays * 24 * 60 * 60 * 1000,
      );
      const cleanedSessions =
        await this.prisma.customOrderCheckoutSession.deleteMany({
          where: {
            status: CustomOrderCheckoutStatus.ABANDONED,
            abandonedAt: { lt: abandonedCutoff },
            customOrderId: null,
          },
        });

      const result = await this.prisma.customOrderCheckoutIntent.deleteMany({
        where: {
          consumedAt: null,
          expiresAt: { lt: now },
          checkoutSession: { is: null },
        },
      });

      if (abandoned.count > 0) {
        this.logger.log(
          `Marked ${abandoned.count} custom order checkout session(s) as abandoned`,
        );
      }
      if (cleanedSessions.count > 0) {
        this.logger.log(
          `Deleted ${cleanedSessions.count} abandoned custom order checkout session(s)`,
        );
      }
      if (result.count > 0) {
        this.logger.log(
          `Deleted ${result.count} expired custom order checkout intent(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Checkout intent cleanup cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_1AM)
  async anonymizeExpiredMeasurements(): Promise<void> {
    const now = new Date();

    try {
      const result = await this.prisma.customOrder.updateMany({
        where: {
          anonymizedAt: null,
          measurementRetentionUntil: { lt: now },
          status: {
            in: [
              CustomOrderStatus.COMPLETED,
              CustomOrderStatus.CLOSED,
              CustomOrderStatus.REJECTED_BY_BRAND,
              CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
            ],
          },
          issues: { none: {} },
          disputes: { none: {} },
          OR: [
            { retentionHoldType: null },
            { retentionHoldUntil: { lte: now } },
          ],
        },
        data: {
          measurementSnapshotJson: {},
          contactInfoJson: {},
          anonymizedAt: now,
        },
      });

      if (result.count > 0) {
        this.logger.log(
          `Anonymized measurements for ${result.count} custom order(s)`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Measurement anonymization cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_6_HOURS)
  async queueEligibleCustomOrderPayouts(): Promise<void> {
    try {
      const now = new Date();
      const allocations =
        await this.prisma.customOrderLedgerAllocation.findMany({
          where: {
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
            paidOutAt: null,
            payoutId: null,
            customOrder: {
              status: {
                in: [
                  CustomOrderStatus.ACCEPTED,
                  CustomOrderStatus.COMPLETED,
                  CustomOrderStatus.CLOSED,
                ],
              },
              disputes: {
                none: {
                  status: {
                    in: ['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW'],
                  },
                },
              },
            },
          },
          select: {
            id: true,
            customOrderId: true,
            customOrder: {
              select: {
                brandId: true,
                buyerId: true,
              },
            },
          },
          take: 500,
        });

      if (allocations.length === 0) {
        return;
      }

      const admins = await this.getActiveAdminIds();
      if (admins.length === 0) {
        return;
      }

      const orderIds = Array.from(
        new Set(allocations.map((allocation) => allocation.customOrderId)),
      );

      await mapPool(orderIds, CRON_NOTIFY_CONCURRENCY, async (customOrderId) => {
        await this.sideEffects.enqueueNotification({
          customOrderId,
          recipientIds: admins,
          notificationType:
            NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
          target: this.adminCustomOrderTarget(customOrderId),
          payload: {
            customOrderId,
            reason: 'PAYOUT_RELEASE_ELIGIBLE',
            requiresManualRelease: true,
            generatedAt: now.toISOString(),
          },
          dedupeMs: 4 * 60 * 60 * 1000,
          dedupeMatch: { reason: 'PAYOUT_RELEASE_ELIGIBLE' },
        });

        await this.prisma.customOrderTimelineEvent.create({
          data: {
            customOrderId,
            actorType: CustomOrderActorType.SYSTEM,
            eventType: 'ADMIN_ESCALATED',
            payloadJson: {
              reason: 'PAYOUT_RELEASE_ELIGIBLE',
              requiresManualRelease: true,
            } as Prisma.InputJsonValue,
          },
        });
      });

      await this.markAdminAttentionMany(orderIds, 'PAYOUT_RELEASE_ELIGIBLE');

      if (orderIds.length > 0) {
        this.logger.log(
          `Queued ${orderIds.length} custom-order manual payout release alert(s) for admin action`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Custom-order payout queue cron failed: ${this.formatError(error)}`,
      );
    }
  }

  /**
   * Tell the brand its production deadline is coming, while asking is still an
   * option.
   *
   * The whole extension flow could only ever start if a brand remembered to
   * start it — nothing watched `promisedProductionAt`, so the common path was a
   * deadline passing in silence and the order escalating as a delay instead. Two
   * nudges (24h and 12h out) because one is easy to miss, and each one is sent at
   * most once thanks to the timeline event it writes.
   *
   * Orders carrying a rush fee are skipped: they cannot be extended at all, so
   * telling that brand to "ask for time" would be advice the API refuses.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async remindBrandBeforeProductionDeadline(): Promise<void> {
    const now = new Date();
    const widestWindowHours = Math.max(
      ...EXTENSION_POLICY.brandDeadlineWarningHours,
    );
    const horizon = new Date(
      now.getTime() + widestWindowHours * 60 * 60 * 1000,
    );

    try {
      const orders = await this.prisma.customOrder.findMany({
        where: {
          status: {
            in: [CustomOrderStatus.ACCEPTED, CustomOrderStatus.IN_PRODUCTION],
          },
          promisedProductionAt: { gt: now, lte: horizon },
          rushSelected: false,
          anonymizedAt: null,
        },
        select: {
          id: true,
          brandId: true,
          promisedProductionAt: true,
          approvedExtensionCount: true,
          totalExtensionDaysGranted: true,
          timelineEvents: {
            where: { eventType: 'EXTENSION_DEADLINE_WARNED' },
            select: { payloadJson: true },
          },
          extensionRequests: {
            where: { buyerResponseStatus: { in: ['OPEN', 'COUNTERED'] } },
            select: { id: true },
          },
        },
        take: 200,
      });

      const brandOwners = await this.loadBrandOwnerMap(
        orders.map((order) => order.brandId),
      );
      await mapPool(orders, CRON_NOTIFY_CONCURRENCY, async (order) => {
        // A request already in flight is the thing the nudge would have asked
        // for — saying it again is noise.
        if (order.extensionRequests.length > 0) return;
        if (!order.promisedProductionAt) return;

        const hoursLeft =
          (order.promisedProductionAt.getTime() - now.getTime()) /
          (60 * 60 * 1000);
        // Pick the tightest threshold this order has crossed.
        const threshold = [...EXTENSION_POLICY.brandDeadlineWarningHours]
          .sort((left, right) => left - right)
          .find((hours) => hoursLeft <= hours);
        if (threshold == null) return;

        const alreadyWarned = order.timelineEvents.some((event) => {
          const payload = (event.payloadJson ?? {}) as Record<string, unknown>;
          return Number(payload.thresholdHours) === threshold;
        });
        if (alreadyWarned) return;

        const budget = readExtensionBudget(order);

        await this.prisma.customOrderTimelineEvent.create({
          data: {
            customOrderId: order.id,
            actorType: CustomOrderActorType.SYSTEM,
            eventType: 'EXTENSION_DEADLINE_WARNED',
            payloadJson: {
              thresholdHours: threshold,
              promisedProductionAt: order.promisedProductionAt.toISOString(),
              remainingExtensions: budget.remainingExtensions,
            } as Prisma.InputJsonValue,
          },
        });

        await this.notifyBrandOwner(brandOwners.get(order.brandId), order.id, {
          notificationType: NotificationType.CUSTOM_ORDER_STALE_STAGE_WARNING,
          payload: {
            customOrderId: order.id,
            message: budget.exhausted
              ? `Production is due in about ${threshold} hours and this order has no extension allowance left. Deliver on time or contact ARU.`
              : `Production is due in about ${threshold} hours. If you need longer, ask the shopper now — you can request up to ${budget.maxRequestableDays} day${budget.maxRequestableDays === 1 ? '' : 's'}.`,
          },
          target: this.studioCustomOrderTarget(order.id),
          dedupeMs: 60 * 60 * 1000,
        });
      });
    } catch (error) {
      this.logger.warn(
        `remindBrandBeforeProductionDeadline failed: ${this.formatError(error)}`,
      );
    }
  }

  /**
   * A request nobody answered expires, and an admin picks it up.
   *
   * `EXPIRED` has been in the enum since the feature shipped and nothing ever
   * set it, so an ignored request stayed OPEN for ever: the brand waited, the
   * deadline passed, and the order went quietly overdue.
   *
   * Silence is NOT consent. Auto-accepting on behalf of a shopper who never
   * answered is the version of this that loses a chargeback, so expiry escalates
   * to an admin and leaves the dates alone.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async expireOpenExtensionRequests(): Promise<void> {
    const now = new Date();

    try {
      const requests = await this.prisma.customOrderExtensionRequest.findMany({
        where: {
          buyerResponseStatus: 'OPEN',
          respondByAt: { not: null, lte: now },
        },
        select: {
          id: true,
          customOrderId: true,
          requestedExtraDays: true,
          customOrder: {
            select: {
              id: true,
              brandId: true,
              buyerId: true,
              anonymizedAt: true,
            },
          },
        },
        take: 200,
      });

      const adminIds = requests.length ? await this.getActiveAdminIds() : [];
      await mapPool(requests, CRON_NOTIFY_CONCURRENCY, async (request) => {
        if (request.customOrder.anonymizedAt) return;

        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id = ${request.customOrderId}::uuid FOR UPDATE`;
          const current = await loadExtensionExpiryContext(
            tx,
            request.id,
            request.customOrderId,
          );
          const claimedAt = new Date();
          if (
            !current ||
            current.anonymizedAt ||
            current.buyerResponseStatus !== 'OPEN' ||
            !current.respondByAt ||
            current.respondByAt > claimedAt ||
            !isExtensionTargetPending(current.status, current.targetType)
          )
            return;
          // Guarded on OPEN so a shopper answering in the same minute wins.
          const claimed = await tx.customOrderExtensionRequest.updateMany({
            where: {
              id: request.id,
              customOrderId: request.customOrderId,
              buyerResponseStatus: 'OPEN',
              respondByAt: { lte: claimedAt },
            },
            data: {
              buyerResponseStatus: 'EXPIRED',
              expiredAt: now,
              resolvedAt: now,
            },
          });
          if (claimed.count === 0) return;

          await tx.customOrder.update({
            where: { id: request.customOrderId },
            data: {
              adminInterventionAt: now,
              adminInterventionReason: 'EXTENSION_UNANSWERED',
              adminInterventionResolvedAt: null,
              adminInterventionResolvedById: null,
            },
          });

          await tx.customOrderTimelineEvent.create({
            data: {
              customOrderId: request.customOrderId,
              actorType: CustomOrderActorType.SYSTEM,
              eventType: 'EXTENSION_EXPIRED',
              payloadJson: {
                requestId: request.id,
                requestedExtraDays: current.requestedExtraDays,
                reason: 'NO_BUYER_RESPONSE',
              } as Prisma.InputJsonValue,
            },
          });
          await markAdminAttentionFlag(
            tx,
            request.customOrderId,
            'STALE_STAGE',
          );

          await this.notifyBrandOwner(
            current.ownerId,
            request.customOrderId,
            {
              notificationType:
                NotificationType.CUSTOM_ORDER_EXTENSION_RESOLVED,
              payload: {
                customOrderId: request.customOrderId,
                requestId: request.id,
                response: 'EXPIRED',
                message:
                  'The shopper did not answer your extension request in time. ARU is reviewing the order — keep producing unless told otherwise.',
              },
              target: this.studioCustomOrderTarget(request.customOrderId),
              dedupeMs: 60 * 60 * 1000,
            },
            tx,
          );

          await this.sideEffects.enqueueNotification(
            {
              customOrderId: request.customOrderId,
              recipientIds: [current.buyerId],
              notificationType:
                NotificationType.CUSTOM_ORDER_EXTENSION_RESOLVED,
              payload: {
                customOrderId: request.customOrderId,
                requestId: request.id,
                response: 'EXPIRED',
                message:
                  'The request for extra time on your order expired without an answer. Nothing was granted and ARU is looking into it.',
              },
              target: this.customOrderTarget(request.customOrderId),
              dedupeMs: 60 * 60 * 1000,
            },
            tx,
          );

          if (adminIds.length > 0) {
            await this.sideEffects.enqueueNotification(
              {
                customOrderId: request.customOrderId,
                recipientIds: adminIds,
                notificationType:
                  NotificationType.CUSTOM_ORDER_ADMIN_REVIEW_TRIGGERED,
                payload: {
                  customOrderId: request.customOrderId,
                  requestId: request.id,
                  reason: 'EXTENSION_UNANSWERED',
                },
                target: this.adminCustomOrderTarget(request.customOrderId),
                dedupeMs: 60 * 60 * 1000,
              },
              tx,
            );
          }
        });
      });
    } catch (error) {
      this.logger.warn(
        `expireOpenExtensionRequests failed: ${this.formatError(error)}`,
      );
    }
  }

  /**
   * Stop asking for time the order no longer needs.
   *
   * A brand can hit READY_FOR_DISPATCH, or deliver, while its request is still
   * open — at which point the shopper is being asked to grant days for work that
   * is finished. The request is voided rather than left to expire, because
   * expiry escalates to an admin and there is nothing here to escalate.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async voidSupersededExtensionRequests(): Promise<void> {
    const now = new Date();

    try {
      const requests = await this.prisma.customOrderExtensionRequest.findMany({
        where: {
          buyerResponseStatus: { in: ['OPEN', 'COUNTERED'] },
          customOrder: {
            status: {
              notIn: [
                CustomOrderStatus.ACCEPTED,
                CustomOrderStatus.IN_PRODUCTION,
              ],
            },
          },
        },
        select: { id: true, customOrderId: true, buyerResponseStatus: true },
        take: 200,
      });

      await mapPool(requests, CRON_NOTIFY_CONCURRENCY, async (request) => {
        await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id = ${request.customOrderId}::uuid FOR UPDATE`;
          const current = await loadExtensionExpiryContext(
            tx,
            request.id,
            request.customOrderId,
          );
          if (
            !current ||
            !['OPEN', 'COUNTERED'].includes(current.buyerResponseStatus) ||
            (!current.anonymizedAt &&
              isExtensionTargetPending(current.status, current.targetType))
          )
            return;
          const claimed = await tx.customOrderExtensionRequest.updateMany({
            where: {
              id: request.id,
              customOrderId: request.customOrderId,
              buyerResponseStatus: current.buyerResponseStatus,
            },
            data: {
              buyerResponseStatus: 'VOIDED',
              voidedAt: now,
              resolvedAt: now,
            },
          });
          if (claimed.count === 0) return;

          await tx.customOrderTimelineEvent.create({
            data: {
              customOrderId: request.customOrderId,
              actorType: CustomOrderActorType.SYSTEM,
              eventType: 'EXTENSION_VOIDED',
              payloadJson: {
                requestId: request.id,
                reason: 'STAGE_ALREADY_REACHED',
              } as Prisma.InputJsonValue,
            },
          });
        });
      });
    } catch (error) {
      this.logger.warn(
        `voidSupersededExtensionRequests failed: ${this.formatError(error)}`,
      );
    }
  }

  private customOrderTarget(customOrderId: string) {
    return {
      type: 'SYSTEM' as const,
      id: `custom-order:${customOrderId}`,
      preview: `/custom-orders/${customOrderId}`,
    };
  }

  private adminCustomOrderTarget(customOrderId: string) {
    return {
      type: 'SYSTEM' as const,
      id: `admin-custom-order:${customOrderId}`,
      preview: `/admin/custom-orders/${customOrderId}`,
    };
  }

  /**
   * Persist a sticky "needs admin attention" flag on the order so the admin
   * dashboard flag, the orders table danger badge, and the order screen all have
   * a durable signal — even if the admin never opens their notifications.
   * Shared helper: idempotent, cooldown-aware, skips terminal/anonymized rows.
   */
  private async markAdminAttention(
    customOrderId: string,
    reason: AdminAttentionReason,
  ) {
    await markAdminAttentionFlag(this.prisma, customOrderId, reason, {
      onError: (message) => this.logger.warn(message),
    });
  }

  private async markAdminAttentionMany(
    customOrderIds: string[],
    reason: AdminAttentionReason,
  ) {
    await markAdminAttentionMany(this.prisma, customOrderIds, reason, {
      onError: (message) => this.logger.warn(message),
    });
  }

  private async loadBrandOwnerMap(
    brandIds: string[],
  ): Promise<Map<string, string>> {
    const unique = Array.from(new Set(brandIds.filter(Boolean)));
    const map = new Map<string, string>();
    if (unique.length === 0) {
      return map;
    }
    const brands = await this.prisma.brand.findMany({
      where: { id: { in: unique } },
      select: { id: true, ownerId: true },
    });
    for (const brand of brands) {
      if (brand.ownerId) {
        map.set(brand.id, brand.ownerId);
      }
    }
    return map;
  }

  private studioCustomOrderTarget(customOrderId: string) {
    return {
      type: 'SYSTEM' as const,
      id: `studio-custom-order:${customOrderId}`,
      preview: `/studio/custom-orders/${customOrderId}`,
    };
  }

  private async notifyBrandOwner(
    ownerId: string | undefined,
    customOrderId: string,
    options: {
      notificationType: NotificationType;
      payload: Record<string, unknown>;
      target: ReturnType<CustomOrderOpsCronService['customOrderTarget']>;
      dedupeMs?: number;
      dedupeMatch?: Record<string, string | number | boolean>;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!ownerId) {
      return;
    }

    const notification = {
      customOrderId,
      recipientIds: [ownerId],
      notificationType: options.notificationType,
      payload: options.payload,
      target: options.target,
      dedupeMs: options.dedupeMs,
      ...(options.dedupeMatch ? { dedupeMatch: options.dedupeMatch } : {}),
    };
    if (tx) await this.sideEffects.enqueueNotification(notification, tx);
    else await this.sideEffects.enqueueNotification(notification);
  }

  private async getActiveAdminIds(): Promise<string[]> {
    return getCachedActiveAdminIds(this.prisma);
  }

  /**
   * Disputes nobody has claimed past their deadline.
   *
   * The claim requirement is only worth having if something happens when it is
   * missed. Five hours after a dispute opens, if no admin has taken it, the
   * SuperAdmins are told — and told again every four hours while it stays
   * unowned, because a single unread alert is indistinguishable from no alert
   * and this is the queue a shopper with an overdue order is waiting behind.
   *
   * Deliberately not auto-assigning. Handing an unclaimed case to an arbitrary
   * admin produces an owner who does not know they own it, which is worse than
   * an obviously unowned case: it looks handled.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async escalateUnclaimedDisputes(): Promise<void> {
    const now = new Date();
    const repeatBefore = new Date(
      now.getTime() -
        DISPUTE_CLAIM_POLICY.escalationRepeatHours * 60 * 60 * 1000,
    );

    try {
      const disputes = await this.prisma.customOrderDispute.findMany({
        where: {
          claimedByAdminId: null,
          claimDueAt: { lte: now },
          status: { in: [...ACTIVE_DISPUTE_STATUSES] },
          // Either never escalated, or last escalated long enough ago to say so
          // again. Without this the sweep would re-notify every hour.
          OR: [{ escalatedAt: null }, { escalatedAt: { lte: repeatBefore } }],
        },
        select: {
          id: true,
          customOrderId: true,
          reasonType: true,
          openedAt: true,
          claimDueAt: true,
          escalationCount: true,
        },
        take: 100,
      });

      if (disputes.length === 0) return;

      const superAdmins = await this.prisma.user.findMany({
        where: { role: Role.SuperAdmin, status: UserStatus.ACTIVE },
        select: { id: true },
      });
      const recipientIds = superAdmins.map((admin) => admin.id);
      if (recipientIds.length === 0) {
        this.logger.warn(
          `${disputes.length} dispute(s) past their claim deadline and no active SuperAdmin to tell`,
        );
        return;
      }

      for (const dispute of disputes) {
        const hoursWaiting = Math.round(
          (now.getTime() - dispute.openedAt.getTime()) / (60 * 60 * 1000),
        );

        await this.sideEffects.enqueueNotification({
          customOrderId: dispute.customOrderId,
          recipientIds,
          notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_UNCLAIMED,
          // The ADMIN target: a SuperAdmin told a dispute is unclaimed needs
          // the console, not the shopper's own order screen. Sending them
          // somewhere they cannot act is how an alert becomes noise.
          target: this.adminCustomOrderTarget(dispute.customOrderId),
          payload: {
            customOrderId: dispute.customOrderId,
            disputeId: dispute.id,
            reasonType: dispute.reasonType,
            hoursWaiting,
            escalationCount: dispute.escalationCount + 1,
          },
          // Shorter than the repeat interval so the dedupe window never
          // swallows a legitimate re-escalation.
          dedupeMs:
            (DISPUTE_CLAIM_POLICY.escalationRepeatHours - 1) * 60 * 60 * 1000,
        });

        await this.prisma.customOrderDispute.update({
          where: { id: dispute.id },
          data: {
            escalatedAt: now,
            escalationCount: { increment: 1 },
          },
        });
      }

      this.logger.warn(
        `Escalated ${disputes.length} unclaimed dispute(s) to ${recipientIds.length} SuperAdmin(s)`,
      );
    } catch (error) {
      this.logger.error(
        `Unclaimed dispute escalation cron failed: ${this.formatError(error)}`,
      );
    }
  }

  /**
   * Disputes that were claimed and then went quiet.
   *
   * The claim requirement closes one hole and opens another. Before it, a
   * dispute could sit in a queue belonging to nobody; after it, a dispute can
   * sit belonging to someone who has stopped working on it — and that is worse,
   * because the unclaimed sweep no longer looks at it and the row reads as
   * handled. Claiming is not the same as handling.
   *
   * So: owned, still active, and nothing has changed on it in two days. The
   * SuperAdmins are told, and they are the ones who can reassign it, since
   * taking a case off a colleague is the same decision as approving a handover.
   *
   * `updatedAt` is the right clock here rather than `claimedAt`: an admin who
   * is corresponding with the parties, proposing a remedy, or recording notes
   * is moving the row, and a long dispute that is actively being worked should
   * not be reported as abandoned.
   */
  @Cron(CronExpression.EVERY_6_HOURS)
  async reportStaleClaimedDisputes(): Promise<void> {
    const now = new Date();
    const staleBefore = new Date(
      now.getTime() - DISPUTE_CLAIM_POLICY.staleClaimHours * 60 * 60 * 1000,
    );

    try {
      const disputes = await this.prisma.customOrderDispute.findMany({
        where: {
          claimedByAdminId: { not: null },
          status: { in: [...ACTIVE_DISPUTE_STATUSES] },
          updatedAt: { lte: staleBefore },
          /*
            A proposal still inside its own response window is not stale — the
            admin has acted and is waiting on a party, which is exactly the
            state `AWAITING_PARTY_CONSENT` exists to record. Reporting it would
            punish the handler for doing the right thing.
          */
          OR: [
            { proposalRespondByAt: null },
            { proposalRespondByAt: { lte: now } },
          ],
        },
        select: {
          id: true,
          customOrderId: true,
          claimedByAdminId: true,
          claimedAt: true,
          updatedAt: true,
        },
        take: 100,
      });

      if (disputes.length === 0) return;

      const superAdmins = await this.prisma.user.findMany({
        where: { role: Role.SuperAdmin, status: UserStatus.ACTIVE },
        select: { id: true },
      });
      const recipientIds = superAdmins.map((admin) => admin.id);
      if (recipientIds.length === 0) {
        this.logger.warn(
          `${disputes.length} claimed dispute(s) have gone quiet and there is no active SuperAdmin to tell`,
        );
        return;
      }

      for (const dispute of disputes) {
        const hoursSilent = Math.round(
          (now.getTime() - dispute.updatedAt.getTime()) / (60 * 60 * 1000),
        );

        await this.sideEffects.enqueueNotification({
          customOrderId: dispute.customOrderId,
          recipientIds,
          notificationType: NotificationType.CUSTOM_ORDER_DISPUTE_STALE_CLAIM,
          target: this.adminCustomOrderTarget(dispute.customOrderId),
          payload: {
            customOrderId: dispute.customOrderId,
            disputeId: dispute.id,
            claimedByAdminId: dispute.claimedByAdminId ?? undefined,
            hoursSilent,
          },
          // Once a day at most. A dispute that is genuinely stuck should be a
          // daily nag, not a six-hourly one.
          dedupeMs: 23 * 60 * 60 * 1000,
          dedupeMatch: { disputeId: dispute.id },
        });
      }

      this.logger.warn(
        `Reported ${disputes.length} stale claimed dispute(s) to ${recipientIds.length} SuperAdmin(s)`,
      );
    } catch (error) {
      this.logger.error(
        `Stale dispute claim cron failed: ${this.formatError(error)}`,
      );
    }
  }

  private formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
