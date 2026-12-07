import type { NotificationEvent } from '../notifications/notification-batch-query';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  NotificationType,
  OrderStatus,
  PaymentStatus,
  Role,
  UserStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import {
  businessHoursElapsedHours,
  coerceWorkingHours,
  isCurrentlyOpen,
  isValidIanaTimeZone,
} from '../store/working-hours.util';
import { OrderRefundService } from './order-refund.service';

@Injectable()
export class OrderSlaCronService {
  private readonly logger = new Logger(OrderSlaCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly orderRefundService: OrderRefundService,
  ) {}

  private isEnabled(): boolean {
    return (
      String(process.env.ORDER_SLA_ENABLED ?? 'false')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  private isAutoCancelEnabled(): boolean {
    return (
      String(process.env.ORDER_SLA_AUTO_CANCEL_ENABLED ?? 'false')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  private envHours(key: string, fallback: number): number {
    const parsed = Number(process.env[key]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  private dispatchSlaHours(): number {
    return this.envHours('ORDER_SLA_DISPATCH_HOURS', 24);
  }

  private hardCloseHours(): number {
    return this.envHours('ORDER_SLA_HARD_CLOSE_HOURS', 72);
  }

  private tiers(): Array<{
    key: 'GENTLE' | 'FIRM' | 'FINAL';
    atHours: number;
  }> {
    const dispatch = this.dispatchSlaHours();
    return [
      { key: 'GENTLE', atHours: dispatch * 0.5 },
      { key: 'FIRM', atHours: dispatch * 0.8 },
      { key: 'FINAL', atHours: dispatch },
    ];
  }

  private readonly UNSHIPPED_STATUSES = [
    OrderStatus.PENDING,
    OrderStatus.PROCESSING,
  ];

  private readonly LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

  private computeOrderElapsed(
    order: {
      paidAt: Date | null;
      brand: { workingHours: unknown; timezone: string | null } | null;
    },
    nowMs: number,
  ): { elapsedHours: number; businessMode: boolean; currentlyOpen: boolean } {
    const paidMs = order.paidAt?.getTime() ?? nowMs;
    const wallHours = Math.max(0, (nowMs - paidMs) / (60 * 60 * 1000));
    const schedule = coerceWorkingHours(order.brand?.workingHours);
    const tz = order.brand?.timezone ?? null;
    if (schedule && tz && isValidIanaTimeZone(tz)) {
      const nowDate = new Date(nowMs);
      return {
        elapsedHours: businessHoursElapsedHours(
          new Date(paidMs),
          nowDate,
          schedule,
          tz,
        ),
        businessMode: true,
        currentlyOpen: isCurrentlyOpen(schedule, tz, nowDate),
      };
    }
    return {
      elapsedHours: wallHours,
      businessMode: false,
      currentlyOpen: true,
    };
  }

  @Cron(CronExpression.EVERY_HOUR)
  async remindBrandFulfilment(): Promise<void> {
    if (!this.isEnabled()) return;

    const now = Date.now();
    const tiers = this.tiers();
    const lookbackStart = new Date(now - this.LOOKBACK_MS);

    try {
      const orders = await this.prisma.order.findMany({
        where: {
          status: { in: this.UNSHIPPED_STATUSES },
          paymentStatus: PaymentStatus.PAID,
          paidAt: { not: null, gte: lookbackStart },
        },
        select: {
          id: true,
          status: true,
          paidAt: true,
          brand: {
            select: { ownerId: true, workingHours: true, timezone: true },
          },
        },
        orderBy: { paidAt: 'asc' },
        take: 300,
      });

      let nudged = 0;
      const events: NotificationEvent[] = [];
      const selectedOrders: typeof orders = [];
      for (const order of orders) {
        if (!order.paidAt) continue;
        const { elapsedHours, businessMode, currentlyOpen } =
          this.computeOrderElapsed(order, now);
        if (businessMode && !currentlyOpen) continue;
        const tier = tiers.find(
          (t) => elapsedHours >= t.atHours && elapsedHours < t.atHours + 1,
        );
        if (!tier) continue;

        const brandOwnerId = order.brand?.ownerId;
        if (!brandOwnerId) continue;

        selectedOrders.push(order);
        events.push({
          recipientId: brandOwnerId,
          type: NotificationType.ORDER_FULFILLMENT_REMINDER,
          opts: {
            payload: {
              orderId: order.id,
              tier: tier.key,
              status: order.status,
              hoursElapsed: Math.floor(elapsedHours),
              targetUrl: `/orders/${order.id}`,
            },
          },
        });
      }

      const results = await this.notifications.createEvents(events);
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index],
          order = selectedOrders[index];
        if (result.status === 'rejected') {
          this.logger.warn(
            `Fulfilment reminder failed order=${order.id}: ${this.formatError(result.reason)}`,
          );
          continue;
        }
        await this.notifications.emitOrderUpdated([order.brand!.ownerId], {
          kind: 'STANDARD',
          orderId: order.id,
          status: order.status,
        });
        nudged += 1;
      }

      if (nudged > 0) {
        this.logger.log(`Sent ${nudged} standard-order fulfilment reminder(s)`);
      }
    } catch (error) {
      this.logger.warn(
        `Standard-order fulfilment reminder cron failed: ${this.formatError(error)}`,
      );
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async escalateOrCloseOverdue(): Promise<void> {
    if (!this.isEnabled()) return;

    const now = Date.now();
    const hardCloseHours = this.hardCloseHours();
    const autoCancel = this.isAutoCancelEnabled();
    const lookbackStart = new Date(now - this.LOOKBACK_MS);

    try {
      const admins = await this.getActiveAdminIds();

      const orders = await this.prisma.order.findMany({
        where: {
          status: { in: this.UNSHIPPED_STATUSES },
          paymentStatus: PaymentStatus.PAID,
          paidAt: { not: null, gte: lookbackStart },
        },
        select: {
          id: true,
          buyerId: true,
          status: true,
          paidAt: true,
          brand: {
            select: { ownerId: true, workingHours: true, timezone: true },
          },
        },
        orderBy: { paidAt: 'asc' },
        take: 300,
      });

      let actioned = 0;
      const events: NotificationEvent[] = [];
      for (const order of orders) {
        const { elapsedHours, businessMode, currentlyOpen } =
          this.computeOrderElapsed(order, now);
        if (elapsedHours < hardCloseHours) continue; // not a breach yet
        const brandOwnerId = order.brand?.ownerId ?? null;

        if (autoCancel) {
          let cancelled = false;
          try {
            cancelled = await this.prisma.$transaction(async (tx) => {
              const updated = await tx.order.updateMany({
                where: {
                  id: order.id,
                  status: { in: this.UNSHIPPED_STATUSES },
                },
                data: { status: OrderStatus.CANCELLED },
              });
              if (updated.count === 0) return false;
              await this.orderRefundService.initiateRefund(tx, {
                orderId: order.id,
                reason: 'SLA_FULFILLMENT_TIMEOUT',
                trigger: 'SLA_TIMEOUT',
              });
              return true;
            });
          } catch (error) {
            this.logger.warn(
              `Auto-cancel failed for order ${order.id}: ${this.formatError(error)}`,
            );
            continue;
          }
          if (!cancelled) continue;

          events.push(
            ...this.buildOverdueEvents(order.id, true, [
              order.buyerId,
              brandOwnerId,
              ...admins,
            ]),
          );
          await this.notifications.emitOrderUpdated(
            [order.buyerId, brandOwnerId],
            {
              kind: 'STANDARD',
              orderId: order.id,
              status: OrderStatus.CANCELLED,
            },
          );
          actioned += 1;
        } else {
          if (elapsedHours >= hardCloseHours + 1) continue;
          if (businessMode && !currentlyOpen) continue;
          events.push(
            ...this.buildOverdueEvents(order.id, false, [
              brandOwnerId,
              ...admins,
            ]),
          );
          actioned += 1;
        }
      }

      const results = await this.notifications.createEvents(events);
      results.forEach((result, index) => {
        if (result.status === 'rejected')
          this.logger.warn(
            `Overdue notification failed for ${events[index].recipientId}: ${this.formatError(result.reason)}`,
          );
      });

      if (actioned > 0) {
        this.logger.log(
          `Processed ${actioned} overdue standard order(s) (autoCancel=${autoCancel})`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Standard-order overdue cron failed: ${this.formatError(error)}`,
      );
    }
  }

  private buildOverdueEvents(
    orderId: string,
    autoCancelled: boolean,
    recipientIds: Array<string | null | undefined>,
  ): NotificationEvent[] {
    const uniqueIds = [
      ...new Set(
        recipientIds
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    ];
    return uniqueIds.map((recipientId) => ({
      recipientId,
      type: NotificationType.ORDER_FULFILLMENT_OVERDUE,
      opts: {
        payload: {
          orderId,
          autoCancelled,
          reason: 'SLA_FULFILLMENT_TIMEOUT',
          ...(autoCancelled ? { refundStatus: 'PENDING' } : {}),
          targetUrl: `/orders/${orderId}`,
        },
      },
    }));
  }

  private async getActiveAdminIds(): Promise<string[]> {
    const admins = await this.prisma.user.findMany({
      where: {
        role: { in: [Role.Admin, Role.SuperAdmin] },
        status: UserStatus.ACTIVE,
      },
      select: { id: true },
      take: 50,
    });
    return admins.map((admin) => admin.id);
  }

  private formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
