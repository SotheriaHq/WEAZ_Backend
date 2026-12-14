import type { NotificationEvent } from '../notifications/notification-batch-query';
import { Injectable } from '@nestjs/common';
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

type ClaimableRow = { id: string; updatedAt?: Date } & Partial<Record<ClaimField, Date | null>>;

@Injectable()
export class PhysicalVerificationCronService {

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

      const claimed = rows;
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

    const brandClaimed = awaitingBrand;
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

    const assigned = awaitingAgent.filter((row) => row.assignedAgentId);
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

    const claimed = rows.filter((row) => row.assignedAgentId);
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

  private async sendClaimed(
    events: NotificationEvent[],
    owners: string[],
    claimed: ClaimableRow[],
    field: ClaimField,
    now: Date,
  ): Promise<void> {
    if (!events.length || !claimed.length) return;
    await this.prisma.$transaction(async (tx) => {
      const column = Prisma.raw(`"${field}"`);
      const candidates = Prisma.join(claimed.map((row) => Prisma.sql`(${row.id}::uuid, ${row[field] ?? null}::timestamp, ${row.updatedAt ?? null}::timestamp)`));
      const won = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        UPDATE "BrandPhysicalVerification" AS visit
        SET ${column} = ${now}
        FROM (VALUES ${candidates}) AS candidate(id, previous, version)
        WHERE visit."_id" = candidate.id
          AND visit.${column} IS NOT DISTINCT FROM candidate.previous
          AND visit."updatedAt" IS NOT DISTINCT FROM candidate.version
        RETURNING visit."_id" AS id
      `);
      const ids = new Set(won.map((row) => row.id));
      const pending = events.filter((_, index) => ids.has(owners[index]));
      for (let offset = 0; offset < pending.length; offset += 25) {
        await this.notifications.stageVerificationVisitEvents(tx, pending.slice(offset, offset + 25));
      }
    }, { timeout: 30_000 });
  }
}
