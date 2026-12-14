import type { NotificationEvent } from '../notifications/notification-batch-query';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationType, PhysicalVerificationStatus } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';


const DAY_BEFORE_MS = 24 * 60 * 60 * 1000;
const HOUR_BEFORE_MS = 60 * 60 * 1000;
const BRAND_REPLY_GRACE_MS = 24 * 60 * 60 * 1000;
const AGENT_REPLY_GRACE_MS = 12 * 60 * 60 * 1000;
const RENUDGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const OVERDUE_GRACE_MS = 3 * 60 * 60 * 1000;
const BATCH = 200;

@Injectable()
export class PhysicalVerificationCronService {
  private readonly logger = new Logger(PhysicalVerificationCronService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  async runVisitReminders(): Promise<void> {
    await this.remindBeforeVisit();
    await this.nudgeAwaitingReply();
    await this.flagOverdueVisits();
  }

  private async remindBeforeVisit(): Promise<void> {
    const now = new Date();

    for (const window of [
      {
        ms: DAY_BEFORE_MS,
        field: 'reminderDayBeforeAt' as const,
        label: 'tomorrow',
      },
      {
        ms: HOUR_BEFORE_MS,
        field: 'reminderHourBeforeAt' as const,
        label: 'in about an hour',
      },
    ]) {
      const rows = await this.prisma.brandPhysicalVerification.findMany({
        where: {
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          selectedSlotAt: {
            gt: now,
            lte: new Date(now.getTime() + window.ms),
          },
          [window.field]: null,
        },
        take: BATCH,
        include: { brand: { select: { id: true, name: true, ownerId: true } } },
      });

      const events: NotificationEvent[] = [];
      for (const row of rows) {
        const payload = {
          physicalVerificationId: row.id,
          brandId: row.brandId,
          brandName: row.brand.name,
          scheduledFor: row.selectedSlotAt?.toISOString() ?? null,
          scheduledUntil: row.selectedSlotEndAt?.toISOString() ?? null,
          when: window.label,
          mode: row.mode,
          meetingUrl: row.meetingUrl ?? null,
        };
        events.push({
          recipientId: row.brand.ownerId,
          type: NotificationType.VERIFICATION_VISIT_REMINDER,
          opts: { payload: { ...payload, targetUrl: '/studio/verification' } },
        });
        if (row.assignedAgentId)
          events.push({
            recipientId: row.assignedAgentId,
            type: NotificationType.VERIFICATION_VISIT_REMINDER,
            opts: {
              payload: {
                ...payload,
                targetUrl: `/admin/verification/visits/${row.id}`,
              },
            },
          });
      }
      await this.sendEvents(events);
      if (rows.length)
        await this.prisma.brandPhysicalVerification.updateMany({
          where: { id: { in: rows.map((row) => row.id) } },
          data: { [window.field]: now },
        });
    }
  }

  private async nudgeAwaitingReply(): Promise<void> {
    const now = new Date();
    const renudgeBefore = new Date(now.getTime() - RENUDGE_INTERVAL_MS);

    const awaitingBrand = await this.prisma.brandPhysicalVerification.findMany({
      where: {
        status: PhysicalVerificationStatus.SCHEDULE_PROPOSED,
        scheduleProposedAt: {
          lte: new Date(now.getTime() - BRAND_REPLY_GRACE_MS),
        },
        OR: [
          { awaitingReplyNudgedAt: null },
          { awaitingReplyNudgedAt: { lte: renudgeBefore } },
        ],
      },
      take: BATCH,
      include: { brand: { select: { id: true, name: true, ownerId: true } } },
    });

    await this.sendEvents(
      awaitingBrand.map((row) => ({
        recipientId: row.brand.ownerId,
        type: NotificationType.VERIFICATION_VISIT_RESPONSE_DUE,
        opts: {
          payload: {
            physicalVerificationId: row.id,
            brandId: row.brandId,
            owes: 'BRAND',
            targetUrl: '/studio/verification',
          },
        },
      })),
    );
    if (awaitingBrand.length)
      await this.prisma.brandPhysicalVerification.updateMany({
        where: { id: { in: awaitingBrand.map((row) => row.id) } },
        data: { awaitingReplyNudgedAt: now },
      });

    const awaitingAgent = await this.prisma.brandPhysicalVerification.findMany({
      where: {
        status: PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
        brandRespondedAt: {
          lte: new Date(now.getTime() - AGENT_REPLY_GRACE_MS),
        },
        assignedAgentId: { not: null },
        OR: [
          { awaitingReplyNudgedAt: null },
          { awaitingReplyNudgedAt: { lte: renudgeBefore } },
        ],
      },
      take: BATCH,
      include: { brand: { select: { id: true, name: true, ownerId: true } } },
    });

    const assigned = awaitingAgent.filter((row) => row.assignedAgentId);
    await this.sendEvents(
      assigned.map((row) => ({
        recipientId: row.assignedAgentId!,
        type: NotificationType.VERIFICATION_VISIT_RESPONSE_DUE,
        opts: {
          payload: {
            physicalVerificationId: row.id,
            brandId: row.brandId,
            brandName: row.brand.name,
            owes: 'AGENT',
            targetUrl: `/admin/verification/visits/${row.id}`,
          },
        },
      })),
    );
    if (assigned.length)
      await this.prisma.brandPhysicalVerification.updateMany({
        where: { id: { in: assigned.map((row) => row.id) } },
        data: { awaitingReplyNudgedAt: now },
      });
  }

  private async flagOverdueVisits(): Promise<void> {
    const now = new Date();
    const rows = await this.prisma.brandPhysicalVerification.findMany({
      where: {
        status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
        selectedSlotAt: { lte: new Date(now.getTime() - OVERDUE_GRACE_MS) },
        overdueNudgedAt: null,
      },
      take: BATCH,
      include: { brand: { select: { id: true, name: true, ownerId: true } } },
    });

    await this.sendEvents(
      rows
        .filter((row) => row.assignedAgentId)
        .map((row) => ({
          recipientId: row.assignedAgentId!,
          type: NotificationType.VERIFICATION_VISIT_OVERDUE,
          opts: {
            payload: {
              physicalVerificationId: row.id,
              brandId: row.brandId,
              brandName: row.brand.name,
              scheduledFor: row.selectedSlotAt?.toISOString() ?? null,
              targetUrl: `/admin/verification/visits/${row.id}`,
            },
          },
        })),
    );
    if (rows.length)
      await this.prisma.brandPhysicalVerification.updateMany({
        where: { id: { in: rows.map((row) => row.id) } },
        data: { overdueNudgedAt: now },
      });
  }

  private async sendEvents(events: NotificationEvent[]): Promise<void> {
    if (!events.length) return;
    const results = await this.notifications.createEvents(events);
    results.forEach((result, index) => {
      if (result.status === 'rejected')
        this.logger.warn(
          `Physical verification notification failed type=${events[index].type} user=${events[index].recipientId}: ${String(result.reason)}`,
        );
    });
  }
}
