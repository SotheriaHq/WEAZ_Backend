import { guardIdentityApproval } from './identity-approval';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { TelegramEventsService } from '../telegram-monitoring/telegram-events.service';
import { verificationDecision } from '../telegram-monitoring/business-events';
import {
  BrandVerificationStatus,
  NotificationType,
  PhysicalVerificationBrandResponse,
  PhysicalVerificationProofKind,
  PhysicalVerificationStatus,
  Prisma,
  type PhysicalVerificationMode,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { withSecurityTransaction } from '../auth/access/transactional-enforcement';


export const MIN_PROOFS_FOR_DECISION = 3;
export const MAX_RESCHEDULES = 2;

export const VIDEO_CALL_REQUEST_STATUSES: PhysicalVerificationStatus[] = [
  PhysicalVerificationStatus.PENDING_ASSIGNMENT,
  PhysicalVerificationStatus.ASSIGNED,
  PhysicalVerificationStatus.SCHEDULE_PROPOSED,
  PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
  PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
  PhysicalVerificationStatus.ON_HOLD,
];

const VIDEO_CALL: PhysicalVerificationMode = 'VIDEO_CALL';
const IN_PERSON: PhysicalVerificationMode = 'IN_PERSON';
const NT_VIDEO_CALL_REQUESTED =
  'VERIFICATION_VIDEO_CALL_REQUESTED' as NotificationType;

export interface ProposeVisitInput {
  slots: string[];
  note?: string;
  mode?: PhysicalVerificationMode;
  meetingUrl?: string;
}

export interface BrandVisitReplyInput {
  response: PhysicalVerificationBrandResponse;
  selectedSlot?: string;
  note?: string;
}

export interface RecordProofInput {
  kind?: PhysicalVerificationProofKind;
  fileKey: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  caption?: string;
}

@Injectable()
export class PhysicalVerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly telegramEvents?: TelegramEventsService,
  ) {}

  async openForAttempt(
    tx: Prisma.TransactionClient,
    input: { brandId: string; attemptId: string },
  ): Promise<string> {
    const existing = await tx.brandPhysicalVerification.findUnique({
      where: { attemptId: input.attemptId },
      select: { id: true },
    });
    if (existing) return existing.id;

    await tx.brandPhysicalVerification.createMany({
      data: [
        {
          id: randomUUID(),
          attemptId: input.attemptId,
          brandId: input.brandId,
          status: PhysicalVerificationStatus.PENDING_ASSIGNMENT,
        },
      ],
      skipDuplicates: true,
    });
    const opened = await tx.brandPhysicalVerification.findUniqueOrThrow({
      where: { attemptId: input.attemptId },
      select: { id: true },
    });
    return opened.id;
  }

  async listQueue(params: {
    status?: PhysicalVerificationStatus;
    assignedAgentId?: string;
    limit?: number;
  }) {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const rows = await this.prisma.brandPhysicalVerification.findMany({
      where: {
        ...(params.status ? { status: params.status } : {}),
        ...(params.assignedAgentId
          ? { assignedAgentId: params.assignedAgentId }
          : {}),
      },
      orderBy: [{ createdAt: 'asc' }],
      take: limit,
      include: {
        brand: { select: { id: true, name: true, ownerId: true } },
        _count: { select: { proofs: true } },
      },
    });
    return rows.map((row) => this.toSummary(row));
  }

  async getDetail(id: string) {
    const row = await this.prisma.brandPhysicalVerification.findUnique({
      where: { id },
      include: {
        brand: { select: { id: true, name: true, ownerId: true } },
        proofs: { orderBy: { createdAt: 'asc' } },
        _count: { select: { proofs: true } },
      },
    });
    if (!row) throw new NotFoundException('Physical verification not found');
    return {
      ...this.toSummary(row),
      proofs: row.proofs,
      videoCallAllowed: await this.videoCallAllowed(row.brandId),
    };
  }

  async getForBrandOwner(ownerId: string) {
    const row = await this.prisma.brandPhysicalVerification.findFirst({
      where: { brand: { ownerId } },
      orderBy: { createdAt: 'desc' },
      include: {
        brand: { select: { id: true, name: true, ownerId: true } },
        _count: { select: { proofs: true } },
      },
    });
    if (!row) return null;
    const summary = this.toSummary(row);
    return {
      ...summary,
      assignedAgentId: undefined,
      canRespond: row.status === PhysicalVerificationStatus.SCHEDULE_PROPOSED,
      remainingReschedules: Math.max(0, MAX_RESCHEDULES - row.rescheduleCount),
      canRequestVideoCall:
        row.mode !== VIDEO_CALL &&
        VIDEO_CALL_REQUEST_STATUSES.includes(row.status) &&
        (await this.videoCallAllowed(row.brandId)),
    };
  }

  async assign(id: string, agentId: string, assignedById: string) {
    const updated = await this.visitTransaction(id, async (tx) => {
      await this.mustBeInStatus(
        id,
        [
          PhysicalVerificationStatus.PENDING_ASSIGNMENT,
          PhysicalVerificationStatus.ASSIGNED,
        ],
        tx,
      );
      const agent = await tx.user.findUnique({
        where: { id: agentId },
        select: { id: true, status: true, role: true },
      });
      if (!agent) throw new NotFoundException('Agent not found');
      if (agent.status !== 'ACTIVE') {
        throw new ForbiddenException(
          'Cannot assign a visit to an inactive account',
        );
      }

      return tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          assignedAgentId: agentId,
          assignedById,
          assignedAt: new Date(),
          claimedAt: null,
          status: PhysicalVerificationStatus.ASSIGNED,
        },
        include: { brand: { select: { id: true, name: true, ownerId: true } } },
      });
    });

    await this.notifications.create(
      agentId,
      NotificationType.VERIFICATION_VISIT_ASSIGNED,
      {
        actorId: assignedById,
        payload: {
          physicalVerificationId: id,
          brandId: updated.brandId,
          brandName: updated.brand.name,
          targetUrl: `/admin/verification/visits/${id}`,
        },
      },
    );

    return this.getDetail(id);
  }

  async claim(id: string, agentId: string) {
    const result = await withSecurityTransaction(this.prisma, (tx) =>
      tx.brandPhysicalVerification.updateMany({
        where: { id, status: PhysicalVerificationStatus.PENDING_ASSIGNMENT },
        data: {
          assignedAgentId: agentId,
          assignedById: null,
          claimedAt: new Date(),
          assignedAt: new Date(),
          status: PhysicalVerificationStatus.ASSIGNED,
        },
      }),
    );
    if (result.count !== 1) {
      throw new ConflictException(
        'This visit has already been assigned to someone else',
      );
    }
    return this.getDetail(id);
  }

  async proposeVisit(id: string, agentId: string, input: ProposeVisitInput) {
    const slots = this.normalizeSlots(input.slots);
    if (slots.length < 2) {
      throw new BadRequestException(
        'Offer at least two times so the brand has something to choose between',
      );
    }

    const { updated, mode, meetingUrl } = await this.visitTransaction(
      id,
      async (tx) => {
        const current = await this.mustBeInStatus(
          id,
          [
            PhysicalVerificationStatus.ASSIGNED,
            PhysicalVerificationStatus.SCHEDULE_PROPOSED,
            PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
            PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
            PhysicalVerificationStatus.ON_HOLD,
          ],
          tx,
        );
        this.mustOwnVisit(current, agentId);

        const mode = input.mode ?? current.mode ?? IN_PERSON;
        let meetingUrl: string | null = null;
        if (mode === VIDEO_CALL) {
          if (!(await this.videoCallAllowed(current.brandId))) {
            throw new ForbiddenException(
              'Video calls are for brands on the free plan. This brand is visited in person.',
            );
          }
          meetingUrl = this.normalizeMeetingUrl(
            input.meetingUrl ?? current.meetingUrl,
          );
          if (!meetingUrl) {
            throw new BadRequestException(
              'Add the call link (https://…) so the brand can join the video call',
            );
          }
        }

        const updated = await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            proposedSlots: slots,
            scheduleProposedAt: new Date(),
            scheduleProposedById: agentId,
            status: PhysicalVerificationStatus.SCHEDULE_PROPOSED,
            mode,
            meetingUrl,
            brandResponse: null,
            brandRespondedAt: null,
            selectedSlotAt: null,
          },
          include: {
            brand: { select: { id: true, name: true, ownerId: true } },
          },
        });
        return { updated, mode, meetingUrl };
      },
    );

    await this.notifications.create(
      updated.brand.ownerId,
      NotificationType.VERIFICATION_VISIT_PROPOSED,
      {
        actorId: agentId,
        payload: {
          physicalVerificationId: id,
          brandId: updated.brandId,
          slots,
          note: input.note ?? null,
          mode,
          meetingUrl,
          targetUrl: '/studio/verification',
        },
      },
    );

    return this.getDetail(id);
  }

  async submitBrandReply(
    ownerId: string,
    id: string,
    input: BrandVisitReplyInput,
  ) {
    const result = await this.visitTransaction(id, async (tx) => {
      const row = await tx.brandPhysicalVerification.findUnique({
        where: { id },
        include: { brand: { select: { id: true, name: true, ownerId: true } } },
      });
      if (!row) throw new NotFoundException('Physical verification not found');
      if (row.brand.ownerId !== ownerId) {
        throw new ForbiddenException('This visit belongs to another brand');
      }
      if (row.status !== PhysicalVerificationStatus.SCHEDULE_PROPOSED) {
        throw new ConflictException(
          'There is no visit request waiting for an answer right now',
        );
      }

      const now = new Date();

      if (input.response === PhysicalVerificationBrandResponse.DECLINED) {
        await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            brandResponse: PhysicalVerificationBrandResponse.DECLINED,
            brandRespondedAt: now,
            declineReason: input.note ?? null,
            status: PhysicalVerificationStatus.DECLINED,
            decidedAt: now,
          },
        });
        await tx.brand.update({
          where: { id: row.brandId },
          data: {
            verificationStatus: BrandVerificationStatus.REJECTED,
            verificationReviewedAt: now,
            verificationRejectionReason: 'Physical verification declined',
            verificationRejectionCount: { increment: 1 },
          },
        });
        return { declined: true as const, row };
      }

      const offered = this.normalizeSlots(
        Array.isArray(row.proposedSlots) ? (row.proposedSlots as string[]) : [],
      );
      const picked = String(input.selectedSlot ?? '').trim();
      if (!picked) {
        throw new BadRequestException('Choose one of the times offered');
      }
      if (!offered.includes(picked)) {
        throw new BadRequestException(
          'That time was not one of the options offered. Choose from the list.',
        );
      }

      const isReschedule =
        input.response ===
        PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED;
      if (isReschedule && row.rescheduleCount >= MAX_RESCHEDULES) {
        throw new ConflictException(
          'No reschedules remain on this visit. Contact the reviewer.',
        );
      }

      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          brandResponse: input.response,
          brandRespondedAt: now,
          brandResponseNote: input.note ?? null,
          selectedSlotAt: new Date(picked),
          rescheduleCount: isReschedule ? { increment: 1 } : undefined,
          status: isReschedule
            ? PhysicalVerificationStatus.RESCHEDULE_REQUESTED
            : PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
        },
        include: { brand: { select: { id: true, name: true, ownerId: true } } },
      });
      return { declined: false as const, updated, picked, isReschedule };
    });

    if (result.declined) {
      if (result.row.brand.ownerId)
        await this.notifications.create(
          result.row.brand.ownerId,
          NotificationType.VERIFICATION_VISIT_DECLINED,
          {
            payload: {
              physicalVerificationId: id,
              brandId: result.row.brandId,
              targetUrl: '/studio/verification',
            },
          },
        );
      return this.getForBrandOwner(ownerId);
    }
    const { updated, picked, isReschedule } = result;

    if (updated.assignedAgentId) {
      await this.notifications.create(
        updated.assignedAgentId,
        isReschedule
          ? NotificationType.VERIFICATION_VISIT_RESCHEDULE_REQUESTED
          : NotificationType.VERIFICATION_VISIT_CONFIRMED,
        {
          actorId: ownerId,
          payload: {
            physicalVerificationId: id,
            brandId: updated.brandId,
            brandName: updated.brand.name,
            selectedSlot: picked,
            targetUrl: `/admin/verification/visits/${id}`,
          },
        },
      );
    }

    return this.getForBrandOwner(ownerId);
  }

  async requestVideoCall(ownerId: string, id: string, note?: string) {
    const cleanNote =
      String(note ?? '')
        .trim()
        .slice(0, 500) || null;
    const row = await this.visitTransaction(id, async (tx) => {
      const row = await tx.brandPhysicalVerification.findUnique({
        where: { id },
        include: {
          brand: { select: { id: true, name: true, ownerId: true } },
        },
      });
      if (!row) throw new NotFoundException('Physical verification not found');
      if (row.brand.ownerId !== ownerId) {
        throw new ForbiddenException('This visit belongs to another brand');
      }
      if (row.mode === VIDEO_CALL) {
        throw new ConflictException(
          'This verification is already a video call',
        );
      }
      if (!VIDEO_CALL_REQUEST_STATUSES.includes(row.status)) {
        throw new ConflictException(
          'A video call can only be asked for before the visit takes place',
        );
      }
      if (!(await this.videoCallAllowed(row.brandId))) {
        throw new ForbiddenException(
          'Video calls are for brands on the free plan. Your plan includes an in-person visit.',
        );
      }
      await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          mode: VIDEO_CALL,
          videoCallRequestedAt: new Date(),
          brandResponseNote: cleanNote ?? row.brandResponseNote,
          proposedSlots: Prisma.DbNull,
          selectedSlotAt: null,
          brandResponse: null,
          brandRespondedAt: null,
          reminderDayBeforeAt: null,
          reminderHourBeforeAt: null,
          awaitingReplyNudgedAt: null,
          status: row.assignedAgentId
            ? PhysicalVerificationStatus.ASSIGNED
            : PhysicalVerificationStatus.PENDING_ASSIGNMENT,
        },
      });
      return row;
    });

    if (row.assignedAgentId) {
      await this.notifications.create(
        row.assignedAgentId,
        NT_VIDEO_CALL_REQUESTED,
        {
          actorId: ownerId,
          payload: {
            physicalVerificationId: id,
            brandId: row.brandId,
            brandName: row.brand.name,
            note: cleanNote,
            targetUrl: `/admin/verification/visits/${id}`,
          },
        },
      );
    }

    return this.getForBrandOwner(ownerId);
  }

  async videoCallAllowed(brandId: string, now = new Date()): Promise<boolean> {
    const paid = await this.prisma.brandSubscription.count({
      where: { brandId, status: 'ACTIVE', currentPeriodEnd: { gt: now } },
    });
    return paid === 0;
  }

  async respondToReschedule(
    id: string,
    agentId: string,
    input: { decision: 'ACCEPTED' | 'DECLINED'; note?: string },
  ) {
    const accepted = input.decision === 'ACCEPTED';
    const { updated, current } = await this.visitTransaction(id, async (tx) => {
      const current = await this.mustBeInStatus(
        id,
        [PhysicalVerificationStatus.RESCHEDULE_REQUESTED],
        tx,
      );
      this.mustOwnVisit(current, agentId);
      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          status: accepted
            ? PhysicalVerificationStatus.SCHEDULE_CONFIRMED
            : PhysicalVerificationStatus.ON_HOLD,
          selectedSlotAt: accepted ? current.selectedSlotAt : null,
          proposedSlots: accepted ? current.proposedSlots : Prisma.DbNull,
          decisionNotes: input.note ?? current.decisionNotes,
        },
        include: { brand: { select: { id: true, name: true, ownerId: true } } },
      });
      return { updated, current };
    });

    await this.notifications.create(
      updated.brand.ownerId,
      accepted
        ? NotificationType.VERIFICATION_VISIT_RESCHEDULE_ACCEPTED
        : NotificationType.VERIFICATION_VISIT_RESCHEDULE_DECLINED,
      {
        actorId: agentId,
        payload: {
          physicalVerificationId: id,
          brandId: updated.brandId,
          selectedSlot: accepted
            ? (current.selectedSlotAt?.toISOString() ?? null)
            : null,
          note: input.note ?? null,
          targetUrl: '/studio/verification',
        },
      },
    );

    return this.getDetail(id);
  }

  async addProof(id: string, agentId: string, input: RecordProofInput) {
    const fileKey = String(input.fileKey ?? '').trim();
    if (!fileKey) throw new BadRequestException('A file is required');

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "_id" FROM "BrandPhysicalVerification"
        WHERE "_id" = ${id}::uuid FOR UPDATE
      `);
      const current = await this.mustBeInStatus(
        id,
        [
          PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
          PhysicalVerificationStatus.ASSIGNED,
          PhysicalVerificationStatus.VISIT_COMPLETED,
        ],
        tx,
      );
      this.mustOwnVisit(current, agentId);
      const [file] = await tx.$queryRaw<
        Array<{
          originalName: string;
          mimeType: string;
          size: number;
          processingStatus: string;
          originalDeletedAt: Date | null;
        }>
      >(Prisma.sql`
        SELECT "originalName", "mimeType", "size", "processingStatus", "originalDeletedAt"
        FROM "FileUpload"
        WHERE "s3Key" = ${fileKey} AND "userId" = ${agentId}::uuid
        FOR UPDATE
      `);
      if (
        !file ||
        file.processingStatus !== 'READY' ||
        file.originalDeletedAt
      ) {
        throw new BadRequestException(
          'Choose a completed file uploaded by you',
        );
      }
      await tx.physicalVerificationProof.create({
        data: {
          id: randomUUID(),
          physicalVerificationId: id,
          kind: input.kind ?? PhysicalVerificationProofKind.OTHER,
          fileKey,
          fileName: file.originalName,
          mimeType: file.mimeType,
          sizeBytes: file.size,
          caption: input.caption ?? null,
          uploadedById: agentId,
        },
      });
      if (current.status !== PhysicalVerificationStatus.VISIT_COMPLETED) {
        await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            status: PhysicalVerificationStatus.VISIT_COMPLETED,
            visitCompletedAt: current.visitCompletedAt ?? new Date(),
          },
        });
      }
    });

    return this.getDetail(id);
  }

  async removeProof(id: string, proofId: string, agentId: string) {
    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "_id" FROM "BrandPhysicalVerification" WHERE "_id" = ${id}::uuid FOR UPDATE`,
      );
      const current = await this.mustBeInStatus(
        id,
        [PhysicalVerificationStatus.VISIT_COMPLETED],
        tx,
      );
      this.mustOwnVisit(current, agentId);
      await tx.physicalVerificationProof.deleteMany({
        where: { id: proofId, physicalVerificationId: id },
      });
    });
    return this.getDetail(id);
  }

  async decide(
    id: string,
    agentId: string,
    input: {
      outcome: 'PASSED' | 'FAILED';
      notes?: string;
      failureReason?: string;
    },
  ) {
    if (
      input.outcome === 'FAILED' &&
      !String(input.failureReason ?? '').trim()
    ) {
      throw new BadRequestException('A failed visit needs a reason');
    }

    const passed = input.outcome === 'PASSED';
    const { row, now } = await withSecurityTransaction(
      this.prisma,
      async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "_id" FROM "BrandPhysicalVerification" WHERE "_id" = ${id}::uuid FOR UPDATE`,
        );
        const current = await this.mustBeInStatus(
          id,
          [PhysicalVerificationStatus.VISIT_COMPLETED],
          tx,
        );
        this.mustOwnVisit(current, agentId);
        const proofCount = await tx.physicalVerificationProof.count({
          where: { physicalVerificationId: id },
        });
        if (proofCount < MIN_PROOFS_FOR_DECISION) {
          throw new BadRequestException(
            `Attach at least ${MIN_PROOFS_FOR_DECISION} pieces of proof before recording a verdict`,
          );
        }
        const row = await tx.brandPhysicalVerification.findUniqueOrThrow({
          where: { id },
          include: {
            brand: { select: { id: true, name: true, ownerId: true } },
          },
        });
        if (passed) await guardIdentityApproval(tx, row.brandId, row.attemptId);
        const now = new Date();
        await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            status: passed
              ? PhysicalVerificationStatus.PASSED
              : PhysicalVerificationStatus.FAILED,
            decidedAt: now,
            decidedById: agentId,
            decisionNotes: input.notes ?? null,
            failureReason: passed ? null : (input.failureReason ?? null),
          },
        });

        await tx.brand.update({
          where: { id: row.brandId },
          data: passed
            ? {
                verificationStatus: BrandVerificationStatus.APPROVED,
                verificationReviewedAt: now,
                verificationBrandNameAtApproval: row.brand.name,
                verificationRejectionReason: null,
              }
            : {
                verificationStatus: BrandVerificationStatus.REJECTED,
                verificationReviewedAt: now,
                verificationRejectionReason:
                  input.failureReason ?? 'Physical verification failed',
                verificationRejectionCount: { increment: 1 },
              },
        });

        await tx.brandVerificationAttempt.update({
          where: { id: row.attemptId },
          data: {
            status: passed
              ? BrandVerificationStatus.APPROVED
              : BrandVerificationStatus.REJECTED,
            reviewedAt: now,
            reviewedById: agentId,
          },
        });
        return { row, now };
      },
    );

    this.telegramEvents?.record(
      verificationDecision({
        stage: 'Physical visit',
        brandId: row.brandId,
        brandName: row.brand.name,
        ownerId: row.brand.ownerId,
        outcome: passed ? 'PASSED' : 'FAILED',
        nextStatus: passed
          ? BrandVerificationStatus.APPROVED
          : BrandVerificationStatus.REJECTED,
        reasons: passed ? null : (input.failureReason ?? null),
        reviewerId: agentId,
        decidedAt: now,
        submittedAt: row.visitCompletedAt,
      }),
    );

    await this.notifications.create(
      row.brand.ownerId,
      passed
        ? NotificationType.VERIFICATION_PHYSICAL_PASSED
        : NotificationType.VERIFICATION_PHYSICAL_FAILED,
      {
        actorId: agentId,
        payload: {
          physicalVerificationId: id,
          brandId: row.brandId,
          decidedAt: now.toISOString(),
          reason: passed ? null : (input.failureReason ?? null),
          targetUrl: '/studio/verification',
        },
      },
    );

    return this.getDetail(id);
  }


  private visitTransaction<T>(
    id: string,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return withSecurityTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "_id" FROM "BrandPhysicalVerification" WHERE "_id" = ${id}::uuid FOR UPDATE`,
      );
      return work(tx);
    });
  }

  private async mustBeInStatus(
    id: string,
    allowed: PhysicalVerificationStatus[],
    client: Prisma.TransactionClient = this.prisma,
  ) {
    const row = await client.brandPhysicalVerification.findUnique({
      where: { id },
    });
    if (!row) throw new NotFoundException('Physical verification not found');
    if (!allowed.includes(row.status)) {
      throw new ConflictException(
        `This visit is ${row.status.toLowerCase().replace(/_/g, ' ')} and cannot take that action`,
      );
    }
    return row;
  }

  private mustOwnVisit(
    row: { assignedAgentId: string | null },
    agentId: string,
  ) {
    if (!row.assignedAgentId) {
      throw new ConflictException('Claim this visit before working on it');
    }
    if (row.assignedAgentId !== agentId) {
      throw new ForbiddenException('This visit is assigned to another agent');
    }
  }

  private normalizeSlots(slots: unknown): string[] {
    if (!Array.isArray(slots)) return [];
    const now = Date.now();
    const seen = new Set<string>();
    for (const raw of slots) {
      const parsed = new Date(String(raw ?? '').trim());
      if (Number.isNaN(parsed.getTime())) continue;
      if (parsed.getTime() <= now) continue;
      seen.add(parsed.toISOString());
    }
    return Array.from(seen).sort();
  }

  private normalizeMeetingUrl(value: unknown): string | null {
    const raw = String(value ?? '').trim();
    if (!raw || raw.length > 500) return null;
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' ? url.toString() : null;
    } catch {
      return null;
    }
  }

  private toSummary(row: {
    id: string;
    brandId: string;
    attemptId: string;
    status: PhysicalVerificationStatus;
    assignedAgentId: string | null;
    assignedAt: Date | null;
    claimedAt: Date | null;
    proposedSlots: Prisma.JsonValue | null;
    selectedSlotAt: Date | null;
    brandResponse: PhysicalVerificationBrandResponse | null;
    brandRespondedAt: Date | null;
    brandResponseNote: string | null;
    rescheduleCount: number;
    mode?: PhysicalVerificationMode;
    meetingUrl?: string | null;
    videoCallRequestedAt?: Date | null;
    visitCompletedAt: Date | null;
    decidedAt: Date | null;
    decisionNotes: string | null;
    failureReason: string | null;
    declineReason: string | null;
    createdAt: Date;
    brand: { id: string; name: string; ownerId: string };
    _count?: { proofs: number };
  }) {
    return {
      id: row.id,
      brandId: row.brandId,
      brandName: row.brand.name,
      attemptId: row.attemptId,
      status: row.status,
      assignedAgentId: row.assignedAgentId,
      assignedAt: row.assignedAt?.toISOString() ?? null,
      claimedAt: row.claimedAt?.toISOString() ?? null,
      proposedSlots: Array.isArray(row.proposedSlots)
        ? (row.proposedSlots as string[])
        : [],
      selectedSlotAt: row.selectedSlotAt?.toISOString() ?? null,
      brandResponse: row.brandResponse,
      brandRespondedAt: row.brandRespondedAt?.toISOString() ?? null,
      brandResponseNote: row.brandResponseNote,
      rescheduleCount: row.rescheduleCount,
      mode: row.mode ?? IN_PERSON,
      meetingUrl: row.meetingUrl ?? null,
      videoCallRequestedAt: row.videoCallRequestedAt?.toISOString() ?? null,
      visitCompletedAt: row.visitCompletedAt?.toISOString() ?? null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      decisionNotes: row.decisionNotes,
      failureReason: row.failureReason,
      declineReason: row.declineReason,
      proofCount: row._count?.proofs ?? 0,
      minProofsForDecision: MIN_PROOFS_FOR_DECISION,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
