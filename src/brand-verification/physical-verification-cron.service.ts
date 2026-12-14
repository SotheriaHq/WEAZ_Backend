import type { NotificationEvent } from '../notifications/notification-batch-query';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  NotificationType,
  PhysicalVerificationStatus,
  Prisma,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';


const DAY_BEFORE_MS = 24 * 60 * 60 * 1000;
const HOUR_BEFORE_MS = 60 * 60 * 1000;
const BRAND_REPLY_GRACE_MS = 24 * 60 * 60 * 1000;
const AGENT_REPLY_GRACE_MS = 12 * 60 * 60 * 1000;
const RENUDGE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const OVERDUE_GRACE_MS = 3 * 60 * 60 * 1000;
const BATCH = 200;

type ClaimField =
  | 'reminderDayBeforeAt'
  | 'reminderHourBeforeAt'
  | 'awaitingReplyNudgedAt'
  | 'overdueNudgedAt';

type ClaimableRow = { id: string } & Partial<Record<ClaimField, Date | null>>;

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

      const claimed = await this.claim(rows, window.field, now);
      const events: NotificationEvent[] = [];
      const owners: string[] = [];
      for (const row of claimed) {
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
        owners.push(row.id);
        if (row.assignedAgentId) {
          owners.push(row.id);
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
      }
      await this.sendClaimed(events, owners, claimed, window.field, now);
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

    const brandClaimed = await this.claim(
      awaitingBrand,
      'awaitingReplyNudgedAt',
      now,
      renudgeBefore,
    );
    await this.sendClaimed(
      brandClaimed.map((row) => ({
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
      brandClaimed.map((row) => row.id),
      brandClaimed,
      'awaitingReplyNudgedAt',
      now,
    );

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

    const assigned = await this.claim(
      awaitingAgent.filter((row) => row.assignedAgentId),
      'awaitingReplyNudgedAt',
      now,
      renudgeBefore,
    );
    await this.sendClaimed(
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
      assigned.map((row) => row.id),
      assigned,
      'awaitingReplyNudgedAt',
      now,
    );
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

    const claimed = await this.claim(
      rows.filter((row) => row.assignedAgentId),
      'overdueNudgedAt',
      now,
    );
    await this.sendClaimed(
      claimed.map((row) => ({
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
      claimed.map((row) => row.id),
      claimed,
      'overdueNudgedAt',
      now,
    );
  }

  private async claim<T extends ClaimableRow>(
    rows: T[],
    field: ClaimField,
    now: Date,
    staleBefore?: Date,
  ): Promise<T[]> {
    if (!rows.length) return [];
    const column = Prisma.raw(`"${field}"`);
    const stale = staleBefore
      ? Prisma.sql` OR ${column} <= ${staleBefore}`
      : Prisma.empty;
    const won = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "BrandPhysicalVerification"
      SET ${column} = ${now}
      WHERE "_id" IN (${Prisma.join(rows.map((row) => Prisma.sql`${row.id}::uuid`))})
        AND (${column} IS NULL${stale})
      RETURNING "_id" AS id
    `);
    const ids = new Set(won.map((row) => row.id));
    return rows.filter((row) => ids.has(row.id));
  }

  private async sendClaimed(
    events: NotificationEvent[],
    owners: string[],
    claimed: ClaimableRow[],
    field: ClaimField,
    now: Date,
  ): Promise<void> {
    if (!events.length) return;
    const results = await this.notifications.createEvents(events);
    const delivered = new Set<string>();
    const failed = new Set<string>();
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        failed.add(owners[index]);
        this.logger.warn(
          `Physical verification notification failed type=${events[index].type} user=${events[index].recipientId}: ${String(result.reason)}`,
        );
      } else {
        delivered.add(owners[index]);
      }
    });
    const release = claimed.filter(
      (row) => failed.has(row.id) && !delivered.has(row.id),
    );
    for (const row of release) {
      await this.prisma.brandPhysicalVerification.updateMany({
        where: { id: row.id, [field]: now },
        data: { [field]: row[field] ?? null },
      });
    }
  }
}
