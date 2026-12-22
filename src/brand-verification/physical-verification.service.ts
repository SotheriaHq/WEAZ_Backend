import { guardIdentityApproval } from './identity-approval';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { TelegramEventsService } from '../telegram-monitoring/telegram-events.service';
import { verificationDecision } from '../telegram-monitoring/business-events';
import {
  AdminAuditAction,
  BrandVerificationStatus,
  NotificationType,
  PhysicalVerificationBrandResponse,
  PhysicalVerificationProofKind,
  PhysicalVerificationStatus,
  Prisma,
  Role,
  type PhysicalVerificationMode,
} from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UploadService } from '../upload/upload.service';
import { FileType } from '../upload/upload.enums';
import { withSecurityTransaction } from '../auth/access/transactional-enforcement';
import { ADMIN_PERMISSIONS } from '../admin/constants/permissions';
import {
  adminUserDisplaySelect,
  mapAdminUserDisplay,
} from '../admin/admin-user-display.helper';
import {
  MAX_BRAND_ALTERNATIVES,
  MAX_OFFERED_WINDOWS,
  MIN_OFFERED_WINDOWS,
  findWindow,
  normalizeWindowInput,
  parseStoredWindows,
  sameInstant,
  upcomingWindows,
  type VisitWindow,
  type VisitWindowInput,
} from './visit-windows';

export const MIN_PROOFS_FOR_DECISION = 3;

const PROOF_WRITABLE_STATUSES: PhysicalVerificationStatus[] = [
  PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
  PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
  PhysicalVerificationStatus.ASSIGNED,
  PhysicalVerificationStatus.VISIT_COMPLETED,
];

export interface ProofUploadPresignInput {
  fileName: string;
  contentType: string;
}

export interface ProofUploadFinalizeInput {
  fileId: string;
  key: string;
  actualMimeType: string;
  actualSize: number;
}
export const MAX_RESCHEDULES = 2;

export const VIDEO_CALL_REQUEST_STATUSES: PhysicalVerificationStatus[] = [
  PhysicalVerificationStatus.PENDING_ASSIGNMENT,
  PhysicalVerificationStatus.ASSIGNED,
  PhysicalVerificationStatus.SCHEDULE_PROPOSED,
  PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
  PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
  PhysicalVerificationStatus.ON_HOLD,
];

export const BRAND_DECLINABLE_STATUSES = VIDEO_CALL_REQUEST_STATUSES;

const ADMIN_CONTACTED_VISIT_STATUSES: PhysicalVerificationStatus[] = [
  PhysicalVerificationStatus.SCHEDULE_PROPOSED,
  PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
  PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
  PhysicalVerificationStatus.ON_HOLD,
];

function hasAdminInitiatedVisit(row: {
  status: PhysicalVerificationStatus;
  scheduleProposedAt?: Date | null;
}): boolean {
  return Boolean(row.scheduleProposedAt) || ADMIN_CONTACTED_VISIT_STATUSES.includes(row.status);
}

function assertAdminInitiatedVisit(row: Parameters<typeof hasAdminInitiatedVisit>[0]): void {
  if (!hasAdminInitiatedVisit(row)) {
    throw new ConflictException({
      code: 'VISIT_NOT_INITIATED',
      message: 'Wait for the verification team to offer appointment times before responding.',
    });
  }
}


export const OPEN_VISIT_STATUSES: PhysicalVerificationStatus[] = [
  ...VIDEO_CALL_REQUEST_STATUSES,
  PhysicalVerificationStatus.VISIT_COMPLETED,
];

export const ASSIGNABLE_VISIT_STATUSES: PhysicalVerificationStatus[] =
  VIDEO_CALL_REQUEST_STATUSES;

export const VISIT_AGENT_PERMISSIONS = [
  ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_READ,
  ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_SCHEDULE,
  ADMIN_PERMISSIONS.VERIFICATION_PHYSICAL_DECIDE,
] as const;

const VIDEO_CALL: PhysicalVerificationMode = 'VIDEO_CALL';
const IN_PERSON: PhysicalVerificationMode = 'IN_PERSON';
const NT_VIDEO_CALL_REQUESTED =
  'VERIFICATION_VIDEO_CALL_REQUESTED' as NotificationType;
const NT_VISIT_UNASSIGNED = 'VERIFICATION_VISIT_UNASSIGNED' as NotificationType;
const NT_VISIT_WITHDRAWN = 'VERIFICATION_VISIT_WITHDRAWN' as NotificationType;
const AUDIT_VISIT_ASSIGN =
  'ADMIN_VERIFICATION_VISIT_ASSIGN' as AdminAuditAction;
const AUDIT_VISIT_UNASSIGN =
  'ADMIN_VERIFICATION_VISIT_UNASSIGN' as AdminAuditAction;
const AUDIT_VISIT_REASSIGN =
  'ADMIN_VERIFICATION_VISIT_REASSIGN' as AdminAuditAction;
const BRAND_VERIFICATION_PATH = '/studio/verification';
const STAFF_FALLBACK_LIMIT = 25;
const MAX_AGENT_DIRECTORY = 200;

const REMINDER_RESET = {
  reminderDayBeforeAt: null,
  reminderHourBeforeAt: null,
  awaitingReplyNudgedAt: null,
  overdueNudgedAt: null,
} as const;

const adminVisitPath = (id: string) => `/admin/verification/visits/${id}`;

const BRAND_SUMMARY_SELECT = { id: true, name: true, ownerId: true } as const;

export interface ProposeVisitInput {
  slots?: string[];
  windows?: VisitWindowInput[];
  note?: string;
  mode?: PhysicalVerificationMode;
  meetingUrl?: string;
}

export interface BrandVisitReplyInput {
  response: PhysicalVerificationBrandResponse;
  selectedSlot?: string;
  alternatives?: VisitWindowInput[];
  offerVersion?: string;
  note?: string;
}

export interface RecordProofInput {
  replaceProofId?: string;
  expectedFileKey?: string;
  kind?: PhysicalVerificationProofKind;
  fileKey: string;
  fileName?: string;
  mimeType?: string;
  sizeBytes?: number;
  caption?: string;
}

export interface AdminActionContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface VisitAgent {
  id: string;
  displayName: string;
  username: string | null;
  role: Role;
}

type VisitRow = Prisma.BrandPhysicalVerificationGetPayload<{
  include: { brand: { select: typeof BRAND_SUMMARY_SELECT } };
}> & { _count?: { proofs: number } };

const cleanNote = (value: unknown): string | null =>
  String(value ?? '')
    .trim()
    .slice(0, 500) || null;

const toWindowJson = (windows: VisitWindow[]): Prisma.InputJsonValue =>
  windows.map((window) => ({
    startAt: window.startAt,
    endAt: window.endAt,
  })) as unknown as Prisma.InputJsonValue;

const displayNameOf = (user: {
  username?: string | null;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}): string =>
  [user.firstName, user.lastName]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(' ') ||
  user.username ||
  user.email ||
  'Administrator';

@Injectable()
export class PhysicalVerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly telegramEvents?: TelegramEventsService,
    @Optional() private readonly uploads?: UploadService,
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
        brand: { select: BRAND_SUMMARY_SELECT },
        _count: { select: { proofs: true } },
      },
    });
    const agents = await this.loadAgents(
      rows.map((row) => row.assignedAgentId),
    );
    return rows.map((row) =>
      this.toSummary(row, agents.get(row.assignedAgentId ?? '') ?? null),
    );
  }

  private qualifyingProofKeys(
    client: Prisma.TransactionClient, id: string, lock = false,
  ): Promise<Array<{ fileKey: string }>> {
    return client.$queryRaw<Array<{ fileKey: string }>>`
          SELECT p."fileKey" FROM "PhysicalVerificationProof" p
          JOIN "FileUpload" f ON f."s3Key" = p."fileKey" AND f."userId" = p."uploadedById"
          WHERE p."physicalVerificationId" = ${id}::uuid
            AND f."verificationVisitId" = ${id}::uuid AND f."fileType" = 'BRAND_VERIFICATION'
            AND f."processingStatus" = 'READY' AND f."originalDeletedAt" IS NULL
            AND f."scanStatus" <> 'REJECTED'
          ${lock ? Prisma.sql`FOR SHARE OF f` : Prisma.empty}
        `;
  }

  async getDetail(id: string) {
    const row = await this.prisma.brandPhysicalVerification.findUnique({
      where: { id },
      include: {
        brand: { select: BRAND_SUMMARY_SELECT },
        proofs: { orderBy: { createdAt: 'asc' } },
        _count: { select: { proofs: true } },
      },
    });
    if (!row) throw new NotFoundException('Physical verification not found');
    const open = OPEN_VISIT_STATUSES.includes(row.status);
    const [agents, videoCallAllowed, qualified] = await Promise.all([
      this.loadAgents([row.assignedAgentId]),
      this.videoCallAllowed(row.brandId),
      open && row.proofs.length ? this.qualifyingProofKeys(this.prisma, id) : [],
    ]);
    const verified = new Set(qualified.map(({ fileKey }) => fileKey));
    return {
      ...this.toSummary(row, agents.get(row.assignedAgentId ?? '') ?? null),
      proofs: row.proofs.map((proof) => ({
        ...proof,
        evidenceStatus: !open ? 'HISTORICAL' : verified.has(proof.fileKey)
          ? 'VERIFIED' : 'REUPLOAD_REQUIRED',
      })),
      proofEvidence: open ? {
        supportsReplacement: true,
        required: MIN_PROOFS_FOR_DECISION,
        verified: verified.size,
        requiresReupload: row.proofs.some(({ fileKey }) => !verified.has(fileKey)),
      } : null,
      videoCallAllowed,
    };
  }

  async getForBrandOwner(ownerId: string) {
    const row = await this.prisma.brandPhysicalVerification.findFirst({
      where: { brand: { ownerId } },
      orderBy: { createdAt: 'desc' },
      include: {
        brand: { select: BRAND_SUMMARY_SELECT },
        _count: { select: { proofs: true } },
      },
    });
    if (!row) return null;
    const now = new Date();
    const summary = this.toSummary(row, null);
    const offered = parseStoredWindows(row.proposedSlots);
    const upcoming = upcomingWindows(offered, now);
    const awaitingBrand =
      row.status === PhysicalVerificationStatus.SCHEDULE_PROPOSED;
    const remainingReschedules = Math.max(
      0,
      MAX_RESCHEDULES - row.rescheduleCount,
    );
    const confirmedAhead =
      row.status === PhysicalVerificationStatus.SCHEDULE_CONFIRMED &&
      Boolean(row.selectedSlotAt && row.selectedSlotAt > now);
    const {
      assignedAgentId: _agentId,
      assignedAgent: _agent,
      ...brandView
    } = summary;
    const adminInitiated = hasAdminInitiatedVisit(row);
    const visibleWindows = !adminInitiated ? [] : awaitingBrand ? upcoming : offered;
    return {
      ...brandView,
      proposedWindows: visibleWindows,
      proposedSlots: visibleWindows.map((window) => window.startAt),
      adminInitiated,
      canRespond: adminInitiated && awaitingBrand && upcoming.length > 0,
      offerExpired:
        awaitingBrand && offered.length > 0 && upcoming.length === 0,
      canRequestChange:
        adminInitiated && remainingReschedules > 0 &&
        ((awaitingBrand && upcoming.length > 0) || confirmedAhead),
      canDecline: adminInitiated && BRAND_DECLINABLE_STATUSES.includes(row.status),
      remainingReschedules,
      maxAlternatives: MAX_BRAND_ALTERNATIVES,
      canRequestVideoCall:
        adminInitiated && row.mode !== VIDEO_CALL &&
        VIDEO_CALL_REQUEST_STATUSES.includes(row.status) &&
        (await this.videoCallAllowed(row.brandId)),
    };
  }

  async listEligibleAgents() {
    const users = await this.prisma.user.findMany({
      where: this.eligibleAgentWhere(),
      select: adminUserDisplaySelect,
      orderBy: [{ role: 'asc' }, { username: 'asc' }],
      take: MAX_AGENT_DIRECTORY,
    });
    const ids = users.map((user) => user.id);
    const workload = ids.length
      ? await this.prisma.brandPhysicalVerification.groupBy({
          by: ['assignedAgentId'],
          where: {
            assignedAgentId: { in: ids },
            status: { in: OPEN_VISIT_STATUSES },
          },
          _count: { _all: true },
        })
      : [];
    const openCount = new Map(
      workload.map((entry) => [entry.assignedAgentId ?? '', entry._count._all]),
    );
    return users.map((user) => {
      const display = mapAdminUserDisplay(user) as any;
      return {
        id: user.id,
        displayName: displayNameOf(display),
        username: user.username ?? null,
        role: user.role,
        openVisits: openCount.get(user.id) ?? 0,
      };
    });
  }

  async assign(
    id: string,
    agentId: string,
    assignedById: string,
    options: {
      expectedAgentId?: string | null;
      context?: AdminActionContext;
    } = {},
  ) {
    const result = await this.visitTransaction(id, async (tx) => {
      const current = await this.mustBeInStatus(
        id,
        ASSIGNABLE_VISIT_STATUSES,
        tx,
      );
      this.mustMatchExpectedAgent(
        current.assignedAgentId,
        options.expectedAgentId,
      );
      if (current.assignedAgentId === agentId) {
        return { changed: false as const };
      }
      const agent = await tx.user.findFirst({
        where: { id: agentId, ...this.eligibleAgentWhere() },
        select: { id: true },
      });
      if (!agent) {
        throw new BadRequestException(
          'Choose an active administrator who can schedule and record verification visits.',
        );
      }
      const nextStatus =
        current.status === PhysicalVerificationStatus.PENDING_ASSIGNMENT
          ? PhysicalVerificationStatus.ASSIGNED
          : current.status;
      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          assignedAgentId: agentId,
          assignedById,
          assignedAt: new Date(),
          claimedAt: null,
          status: nextStatus,
        },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      await this.recordAudit(tx, {
        actorUserId: assignedById,
        action: current.assignedAgentId
          ? AUDIT_VISIT_REASSIGN
          : AUDIT_VISIT_ASSIGN,
        visitId: id,
        brandId: current.brandId,
        previousState: {
          assignedAgentId: current.assignedAgentId,
          status: current.status,
        },
        newState: { assignedAgentId: agentId, status: nextStatus },
        context: options.context,
      });
      return {
        changed: true as const,
        previousAgentId: current.assignedAgentId,
        updated,
      };
    });

    if (result.changed) {
      const { updated, previousAgentId } = result;
      await this.notifications.create(
        agentId,
        NotificationType.VERIFICATION_VISIT_ASSIGNED,
        {
          payload: {
            physicalVerificationId: id,
            brandId: updated.brandId,
            brandName: updated.brand.name,
            reassigned: Boolean(previousAgentId),
            targetUrl: adminVisitPath(id),
          },
        },
      );
      if (previousAgentId && previousAgentId !== agentId) {
        await this.notifications.create(previousAgentId, NT_VISIT_UNASSIGNED, {
          payload: {
            physicalVerificationId: id,
            brandId: updated.brandId,
            brandName: updated.brand.name,
            targetUrl: '/admin/verification/visits',
          },
        });
      }
    }

    return this.getDetail(id);
  }

  async unassign(
    id: string,
    actorId: string,
    options: {
      expectedAgentId?: string | null;
      context?: AdminActionContext;
    } = {},
  ) {
    const result = await this.visitTransaction(id, async (tx) => {
      const current = await this.mustBeInStatus(
        id,
        ASSIGNABLE_VISIT_STATUSES,
        tx,
      );
      this.mustMatchExpectedAgent(
        current.assignedAgentId,
        options.expectedAgentId,
      );
      if (!current.assignedAgentId) {
        throw new ConflictException('This visit is already unassigned');
      }
      const nextStatus =
        current.status === PhysicalVerificationStatus.ASSIGNED
          ? PhysicalVerificationStatus.PENDING_ASSIGNMENT
          : current.status;
      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          assignedAgentId: null,
          assignedById: null,
          assignedAt: null,
          claimedAt: null,
          status: nextStatus,
        },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      await this.recordAudit(tx, {
        actorUserId: actorId,
        action: AUDIT_VISIT_UNASSIGN,
        visitId: id,
        brandId: current.brandId,
        previousState: {
          assignedAgentId: current.assignedAgentId,
          status: current.status,
        },
        newState: { assignedAgentId: null, status: nextStatus },
        context: options.context,
      });
      return { previousAgentId: current.assignedAgentId, updated };
    });

    await this.notifications.create(
      result.previousAgentId,
      NT_VISIT_UNASSIGNED,
      {
        payload: {
          physicalVerificationId: id,
          brandId: result.updated.brandId,
          brandName: result.updated.brand.name,
          targetUrl: '/admin/verification/visits',
        },
      },
    );

    return this.getDetail(id);
  }

  async claim(id: string, agentId: string) {
    await this.visitTransaction(id, async (tx) => {
      const current = await tx.brandPhysicalVerification.findUnique({
        where: { id },
        select: { status: true, assignedAgentId: true },
      });
      if (!current) {
        throw new NotFoundException('Physical verification not found');
      }
      if (
        current.assignedAgentId ||
        !OPEN_VISIT_STATUSES.includes(current.status)
      ) {
        throw new ConflictException(
          'This visit has already been assigned to someone else',
        );
      }
      await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          assignedAgentId: agentId,
          assignedById: null,
          claimedAt: new Date(),
          assignedAt: new Date(),
          status:
            current.status === PhysicalVerificationStatus.PENDING_ASSIGNMENT
              ? PhysicalVerificationStatus.ASSIGNED
              : current.status,
        },
      });
    });
    return this.getDetail(id);
  }

  async proposeVisit(id: string, agentId: string, input: ProposeVisitInput) {
    const { updated, mode, meetingUrl, windows, rescheduled } =
      await this.visitTransaction(id, async (tx) => {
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
        const rawWindows: VisitWindowInput[] = Array.isArray(input.windows)
          ? input.windows
          : (input.slots ?? []).map((startAt) => ({ startAt }));
        const windows = normalizeWindowInput(rawWindows, {
          requireEnd: mode === VIDEO_CALL && Array.isArray(input.windows),
          min: MIN_OFFERED_WINDOWS,
          max: MAX_OFFERED_WINDOWS,
          subject: mode === VIDEO_CALL ? 'call times' : 'visit times',
        });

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
              'Enter a valid video call link beginning with https://',
            );
          }
        }

        const updated = await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            proposedSlots: toWindowJson(windows),
            scheduleProposedAt: new Date(),
            scheduleProposedById: agentId,
            status: PhysicalVerificationStatus.SCHEDULE_PROPOSED,
            mode,
            meetingUrl,
            brandResponse: null,
            brandRespondedAt: null,
            selectedSlotAt: null,
            selectedSlotEndAt: null,
            brandProposedSlots: Prisma.DbNull,
            ...REMINDER_RESET,
          },
          include: { brand: { select: BRAND_SUMMARY_SELECT } },
        });
        return {
          updated,
          mode,
          meetingUrl,
          windows,
          rescheduled:
            current.status === PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
        };
      });

    await this.notifications.create(
      updated.brand.ownerId,
      NotificationType.VERIFICATION_VISIT_PROPOSED,
      {
        payload: {
          physicalVerificationId: id,
          brandId: updated.brandId,
          brandName: updated.brand.name,
          slots: windows.map((window) => window.startAt),
          windows,
          note: cleanNote(input.note),
          mode,
          meetingUrl,
          rescheduled,
          targetUrl: BRAND_VERIFICATION_PATH,
        },
      },
    );

    return this.getDetail(id);
  }

  async withdrawSchedule(id: string, agentId: string, note?: string) {
    const { updated, wasConfirmed } = await this.visitTransaction(
      id,
      async (tx) => {
        const current = await this.mustBeInStatus(
          id,
          [
            PhysicalVerificationStatus.SCHEDULE_PROPOSED,
            PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
            PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
          ],
          tx,
        );
        this.mustOwnVisit(current, agentId);
        const updated = await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            status: PhysicalVerificationStatus.ON_HOLD,
            proposedSlots: Prisma.DbNull,
            brandProposedSlots: Prisma.DbNull,
            selectedSlotAt: null,
            selectedSlotEndAt: null,
            brandResponse: null,
            brandRespondedAt: null,
            decisionNotes: cleanNote(note) ?? current.decisionNotes,
            ...REMINDER_RESET,
          },
          include: { brand: { select: BRAND_SUMMARY_SELECT } },
        });
        return {
          updated,
          wasConfirmed:
            current.status === PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
        };
      },
    );

    await this.notifications.create(updated.brand.ownerId, NT_VISIT_WITHDRAWN, {
      payload: {
        physicalVerificationId: id,
        brandId: updated.brandId,
        mode: updated.mode,
        wasConfirmed,
        note: cleanNote(note),
        targetUrl: BRAND_VERIFICATION_PATH,
      },
    });

    return this.getDetail(id);
  }

  async submitBrandReply(
    ownerId: string,
    id: string,
    input: BrandVisitReplyInput,
  ) {
    const note = cleanNote(input.note);
    const result = await this.visitTransaction(id, async (tx) => {
      const row = await tx.brandPhysicalVerification.findUnique({
        where: { id },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      if (!row) throw new NotFoundException('Physical verification not found');
      if (row.brand.ownerId !== ownerId) {
        throw new ForbiddenException('This visit belongs to another brand');
      }

      assertAdminInitiatedVisit(row);
      const now = new Date();

      if (input.response === PhysicalVerificationBrandResponse.DECLINED) {
        if (!BRAND_DECLINABLE_STATUSES.includes(row.status)) {
          throw new ConflictException(
            'This verification can no longer be declined',
          );
        }
        await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            brandResponse: PhysicalVerificationBrandResponse.DECLINED,
            brandRespondedAt: now,
            declineReason: note,
            status: PhysicalVerificationStatus.DECLINED,
            decidedAt: now,
            ...REMINDER_RESET,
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
        await tx.brandVerificationAttempt.updateMany({
          where: {
            id: row.attemptId,
            status: BrandVerificationStatus.PHYSICAL_PENDING,
          },
          data: {
            status: BrandVerificationStatus.REJECTED,
            reviewedAt: now,
          },
        });
        return { kind: 'declined' as const, row };
      }

      if (
        input.offerVersion &&
        row.scheduleProposedAt &&
        !sameInstant(input.offerVersion, row.scheduleProposedAt)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: 'VISIT_OFFER_SUPERSEDED',
          message:
            'These times were updated. Review the latest options and answer again.',
        });
      }

      const offered = parseStoredWindows(row.proposedSlots);

      if (input.response === PhysicalVerificationBrandResponse.AGREED) {
        if (row.status !== PhysicalVerificationStatus.SCHEDULE_PROPOSED) {
          throw new ConflictException(
            row.status === PhysicalVerificationStatus.SCHEDULE_CONFIRMED
              ? 'This time is already booked'
              : 'There is no visit request waiting for an answer right now',
          );
        }
        if (!String(input.selectedSlot ?? '').trim()) {
          throw new BadRequestException('Choose one of the times offered');
        }
        const picked = findWindow(offered, input.selectedSlot);
        if (!picked) {
          throw new BadRequestException(
            'That time was not one of the options offered. Choose from the list.',
          );
        }
        if (new Date(picked.startAt).getTime() <= now.getTime()) {
          throw new BadRequestException(
            'That time has already passed. Choose another option, or ask for a different time.',
          );
        }
        const updated = await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            brandResponse: PhysicalVerificationBrandResponse.AGREED,
            brandRespondedAt: now,
            brandResponseNote: note ?? row.brandResponseNote,
            selectedSlotAt: new Date(picked.startAt),
            selectedSlotEndAt: picked.endAt ? new Date(picked.endAt) : null,
            brandProposedSlots: Prisma.DbNull,
            status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
            ...REMINDER_RESET,
          },
          include: { brand: { select: BRAND_SUMMARY_SELECT } },
        });
        return { kind: 'confirmed' as const, updated, window: picked };
      }

      const changingConfirmed =
        row.status === PhysicalVerificationStatus.SCHEDULE_CONFIRMED &&
        Boolean(row.selectedSlotAt && row.selectedSlotAt > now);
      if (
        row.status !== PhysicalVerificationStatus.SCHEDULE_PROPOSED &&
        !changingConfirmed
      ) {
        throw new ConflictException(
          'There is no visit time you can change right now',
        );
      }
      if (row.rescheduleCount >= MAX_RESCHEDULES) {
        throw new ConflictException(
          changingConfirmed
            ? 'No reschedules remain on this verification. Keep the booked time, or decline verification.'
            : 'No reschedules remain on this verification. Choose one of the offered times, or decline verification.',
        );
      }
      const legacyPick =
        !input.alternatives?.length && input.selectedSlot
          ? findWindow(offered, input.selectedSlot)
          : undefined;
      const alternatives = legacyPick
        ? [legacyPick]
        : normalizeWindowInput(input.alternatives ?? [], {
            requireEnd: false,
            min: 0,
            max: MAX_BRAND_ALTERNATIVES,
            subject: 'suggested times',
            now,
          });
      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          brandResponse: PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
          brandRespondedAt: now,
          brandResponseNote: note,
          brandProposedSlots: alternatives.length
            ? toWindowJson(alternatives)
            : Prisma.DbNull,
          selectedSlotAt: null,
          selectedSlotEndAt: null,
          rescheduleCount: { increment: 1 },
          status: PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
          ...REMINDER_RESET,
        },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      return {
        kind: 'reschedule' as const,
        updated,
        alternatives,
        changingConfirmed,
      };
    });

    if (result.kind === 'declined') {
      const { row } = result;
      await this.notifications.create(
        row.brand.ownerId,
        NotificationType.VERIFICATION_VISIT_DECLINED,
        {
          payload: {
            physicalVerificationId: id,
            brandId: row.brandId,
            audience: 'BRAND',
            targetUrl: BRAND_VERIFICATION_PATH,
          },
        },
      );
      await this.notifyVisitStaff(
        row,
        NotificationType.VERIFICATION_VISIT_DECLINED,
        {
          physicalVerificationId: id,
          brandId: row.brandId,
          brandName: row.brand.name,
          audience: 'AGENT',
          note,
          targetUrl: adminVisitPath(id),
        },
        ownerId,
      );
    } else if (result.kind === 'confirmed') {
      const { updated, window } = result;
      await this.notifications.create(
        updated.brand.ownerId,
        NotificationType.VERIFICATION_VISIT_CONFIRMED,
        {
          payload: {
            physicalVerificationId: id,
            brandId: updated.brandId,
            audience: 'BRAND',
            selectedSlot: window.startAt,
            selectedSlotEnd: window.endAt,
            mode: updated.mode,
            meetingUrl: updated.meetingUrl,
            targetUrl: BRAND_VERIFICATION_PATH,
          },
        },
      );
      await this.notifyVisitStaff(
        updated,
        NotificationType.VERIFICATION_VISIT_CONFIRMED,
        {
          physicalVerificationId: id,
          brandId: updated.brandId,
          brandName: updated.brand.name,
          audience: 'AGENT',
          selectedSlot: window.startAt,
          selectedSlotEnd: window.endAt,
          mode: updated.mode,
          targetUrl: adminVisitPath(id),
        },
        ownerId,
      );
    } else if (result.kind === 'reschedule') {
      const { updated, alternatives, changingConfirmed } = result;
      await this.notifyVisitStaff(
        updated,
        NotificationType.VERIFICATION_VISIT_RESCHEDULE_REQUESTED,
        {
          physicalVerificationId: id,
          brandId: updated.brandId,
          brandName: updated.brand.name,
          alternatives,
          changingConfirmed,
          note,
          mode: updated.mode,
          targetUrl: adminVisitPath(id),
        },
        ownerId,
      );
    }

    return this.getForBrandOwner(ownerId);
  }

  async requestVideoCall(ownerId: string, id: string, note?: string) {
    const cleaned = cleanNote(note);
    const row = await this.visitTransaction(id, async (tx) => {
      const row = await tx.brandPhysicalVerification.findUnique({
        where: { id },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      if (!row) throw new NotFoundException('Physical verification not found');
      if (row.brand.ownerId !== ownerId) {
        throw new ForbiddenException('This visit belongs to another brand');
      }
      assertAdminInitiatedVisit(row);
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
          brandResponseNote: cleaned ?? row.brandResponseNote,
          proposedSlots: Prisma.DbNull,
          brandProposedSlots: Prisma.DbNull,
          selectedSlotAt: null,
          selectedSlotEndAt: null,
          brandResponse: null,
          brandRespondedAt: null,
          ...REMINDER_RESET,
          status: row.assignedAgentId
            ? PhysicalVerificationStatus.ASSIGNED
            : PhysicalVerificationStatus.PENDING_ASSIGNMENT,
        },
      });
      return row;
    });

    await this.notifyVisitStaff(
      row,
      NT_VIDEO_CALL_REQUESTED,
      {
        physicalVerificationId: id,
        brandId: row.brandId,
        brandName: row.brand.name,
        note: cleaned,
        targetUrl: adminVisitPath(id),
      },
      ownerId,
    );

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
    input: {
      decision: 'ACCEPTED' | 'DECLINED';
      selectedSlot?: string;
      note?: string;
    },
  ) {
    const accepted = input.decision === 'ACCEPTED';
    const note = cleanNote(input.note);
    const { updated, chosen } = await this.visitTransaction(id, async (tx) => {
      const current = await this.mustBeInStatus(
        id,
        [PhysicalVerificationStatus.RESCHEDULE_REQUESTED],
        tx,
      );
      this.mustOwnVisit(current, agentId);

      if (!accepted) {
        const updated = await tx.brandPhysicalVerification.update({
          where: { id },
          data: {
            status: PhysicalVerificationStatus.ON_HOLD,
            selectedSlotAt: null,
            selectedSlotEndAt: null,
            proposedSlots: Prisma.DbNull,
            brandProposedSlots: Prisma.DbNull,
            decisionNotes: note ?? current.decisionNotes,
            ...REMINDER_RESET,
          },
          include: { brand: { select: BRAND_SUMMARY_SELECT } },
        });
        return { updated, chosen: null };
      }

      const suggestions = parseStoredWindows(current.brandProposedSlots);
      let chosen: VisitWindow | undefined;
      if (suggestions.length) {
        chosen = input.selectedSlot
          ? findWindow(suggestions, input.selectedSlot)
          : suggestions.length === 1
            ? suggestions[0]
            : undefined;
        if (!chosen) {
          throw new BadRequestException(
            'Choose which of the brand’s suggested times to accept.',
          );
        }
      } else if (current.selectedSlotAt) {
        chosen = {
          startAt: current.selectedSlotAt.toISOString(),
          endAt: current.selectedSlotEndAt?.toISOString() ?? null,
        };
      } else {
        throw new BadRequestException(
          'The brand did not suggest a time. Offer new times instead.',
        );
      }
      if (new Date(chosen.startAt).getTime() <= Date.now()) {
        throw new BadRequestException(
          'That suggested time has already passed. Offer new times instead.',
        );
      }
      if (current.mode === VIDEO_CALL && !current.meetingUrl) {
        throw new BadRequestException(
          'Offer call times with a call link so the brand can join.',
        );
      }
      const updated = await tx.brandPhysicalVerification.update({
        where: { id },
        data: {
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          selectedSlotAt: new Date(chosen.startAt),
          selectedSlotEndAt: chosen.endAt ? new Date(chosen.endAt) : null,
          brandProposedSlots: Prisma.DbNull,
          decisionNotes: note ?? current.decisionNotes,
          ...REMINDER_RESET,
        },
        include: { brand: { select: BRAND_SUMMARY_SELECT } },
      });
      return { updated, chosen };
    });

    await this.notifications.create(
      updated.brand.ownerId,
      chosen
        ? NotificationType.VERIFICATION_VISIT_RESCHEDULE_ACCEPTED
        : NotificationType.VERIFICATION_VISIT_RESCHEDULE_DECLINED,
      {
        payload: {
          physicalVerificationId: id,
          brandId: updated.brandId,
          selectedSlot: chosen?.startAt ?? null,
          selectedSlotEnd: chosen?.endAt ?? null,
          mode: updated.mode,
          meetingUrl: chosen ? updated.meetingUrl : null,
          note,
          targetUrl: BRAND_VERIFICATION_PATH,
        },
      },
    );

    return this.getDetail(id);
  }

  async presignProofUpload(
    id: string,
    agentId: string,
    input: ProofUploadPresignInput,
  ) {
    const uploads = this.requireUploads();
    const current = await this.mustBeInStatus(id, PROOF_WRITABLE_STATUSES);
    this.mustOwnVisit(current, agentId);
    const presign = await uploads.createPresignedUpload(
      agentId,
      `visit-evidence-${input.fileName}`,
      FileType.BRAND_VERIFICATION,
      input.contentType,
      { verificationVisitId: id },
    );
    return {
      fileId: presign.fileId,
      expectedKey: presign.key,
      uploadUrl: presign.url,
      uploadFields: presign.fields ?? null,
      method: presign.method,
      uploadHeaders: presign.uploadHeaders ?? null,
      expiresIn: presign.expiresIn,
    };
  }

  async finalizeProofUpload(
    id: string,
    agentId: string,
    input: ProofUploadFinalizeInput,
  ) {
    const uploads = this.requireUploads();
    const current = await this.mustBeInStatus(id, PROOF_WRITABLE_STATUSES);
    this.mustOwnVisit(current, agentId);
    const file = await uploads.createFileRecordFromPresign(
      input.fileId,
      agentId,
      input.key,
      input.actualMimeType,
      input.actualSize,
      undefined,
      { verificationVisitId: id },
    );
    return {
      fileId: file.id,
      s3Key: file.s3Key,
      fileName: file.originalName,
      mimeType: file.mimeType,
      size: file.size,
    };
  }

  private requireUploads(): UploadService {
    if (!this.uploads) {
      throw new ServiceUnavailableException('Evidence uploads are unavailable');
    }
    return this.uploads;
  }

  async addProof(
    id: string,
    agentId: string,
    input: RecordProofInput,
    context?: AdminActionContext,
  ) {
    const fileKey = String(input.fileKey ?? '').trim();
    if (!fileKey) throw new BadRequestException('A file is required');
    const replacing = input.replaceProofId != null;
    const expectedFileKey = input.expectedFileKey?.trim();
    if (replacing && (!expectedFileKey || !input.kind || expectedFileKey === fileKey)) {
      throw new BadRequestException('Choose a new file and an evidence category to replace this file');
    }
    if (!replacing && input.expectedFileKey != null) {
      throw new BadRequestException('A replacement slot is required');
    }

    await withSecurityTransaction(this.prisma, async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT "_id" FROM "BrandPhysicalVerification"
        WHERE "_id" = ${id}::uuid FOR UPDATE
      `);
      const current = await this.mustBeInStatus(
        id,
        replacing ? [PhysicalVerificationStatus.VISIT_COMPLETED] : PROOF_WRITABLE_STATUSES,
        tx,
      );
      this.mustOwnVisit(current, agentId);
      const proof = replacing
        ? await tx.physicalVerificationProof.findFirst({
          where: { id: input.replaceProofId, physicalVerificationId: id },
          select: { id: true, fileKey: true, kind: true, caption: true },
        })
        : null;
      if (replacing && !proof) throw new NotFoundException('Evidence slot not found');
      if (proof?.fileKey === fileKey && proof.kind === input.kind &&
          (input.caption === undefined || proof.caption === input.caption)) {
        return;
      }
      if (proof && proof.fileKey !== expectedFileKey) {
        throw new ConflictException('This evidence changed. Refresh the visit and try again.');
      }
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
          AND "verificationVisitId" = ${id}::uuid AND "fileType" = 'BRAND_VERIFICATION'
          AND "scanStatus" <> 'REJECTED'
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
      const attached = await tx.physicalVerificationProof.findFirst({
        where: { physicalVerificationId: id, fileKey },
        select: { id: true },
      });
      if (proof) {
        if (attached) throw new ConflictException('This file is already attached to the visit');
        const kind = input.kind!;
        await tx.physicalVerificationProof.update({
          where: { id: proof.id },
          data: {
            kind,
            fileKey,
            fileName: file.originalName,
            mimeType: file.mimeType,
            sizeBytes: file.size,
            caption: input.caption ?? proof.caption,
            uploadedById: agentId,
          },
        });
        await this.recordAudit(tx, {
          actorUserId: agentId,
          action: AdminAuditAction.ADMIN_BRAND_VERIFY,
          visitId: id,
          brandId: current.brandId,
          previousState: { operation: 'EVIDENCE_REPLACED', proofId: proof.id, kind: proof.kind },
          newState: { operation: 'EVIDENCE_REPLACED', proofId: proof.id, kind },
          context,
        });
        return;
      }
      if (attached) return;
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
        const evidence = await this.qualifyingProofKeys(tx, id, true);
        if (new Set(evidence.map((entry) => entry.fileKey)).size < MIN_PROOFS_FOR_DECISION) {
          throw new BadRequestException(
            `Attach at least ${MIN_PROOFS_FOR_DECISION} distinct verified uploads before recording a verdict`,
          );
        }
        const row = await tx.brandPhysicalVerification.findUniqueOrThrow({
          where: { id },
          include: { brand: { select: BRAND_SUMMARY_SELECT } },
        });
        await tx.$queryRaw`SELECT "_id" FROM "Brand" WHERE "_id" = ${row.brandId}::uuid FOR UPDATE`;
        await tx.$queryRaw`SELECT "_id" FROM "BrandVerificationAttempt" WHERE "_id" = ${row.attemptId}::uuid FOR UPDATE`;
        const [brand, attempt] = await Promise.all([
          tx.brand.findUnique({ where: { id: row.brandId },
            select: { verificationStatus: true, verificationAttemptNumber: true } }),
          tx.brandVerificationAttempt.findUnique({ where: { id: row.attemptId },
            select: { brandId: true, attemptNumber: true, status: true } }),
        ]);
        if (!brand || !attempt || attempt.brandId !== row.brandId ||
            attempt.attemptNumber !== brand.verificationAttemptNumber ||
            brand.verificationStatus !== BrandVerificationStatus.PHYSICAL_PENDING ||
            attempt.status !== BrandVerificationStatus.PHYSICAL_PENDING) {
          throw new ConflictException('This visit is no longer for the current verification attempt');
        }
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
        await this.recordAudit(tx, {
          actorUserId: agentId,
          action: AdminAuditAction.ADMIN_BRAND_VERIFY,
          visitId: id,
          brandId: row.brandId,
          previousState: { status: current.status },
          newState: { status: passed ? 'PASSED' : 'FAILED', attemptId: row.attemptId },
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
        payload: {
          physicalVerificationId: id,
          brandId: row.brandId,
          decidedAt: now.toISOString(),
          reason: passed ? null : (input.failureReason ?? null),
          targetUrl: BRAND_VERIFICATION_PATH,
        },
      },
    );

    return this.getDetail(id);
  }

  private eligibleAgentWhere(): Prisma.UserWhereInput {
    return {
      status: 'ACTIVE',
      OR: [
        { role: Role.SuperAdmin },
        {
          role: Role.Admin,
          AND: VISIT_AGENT_PERMISSIONS.map((permissionCode) => ({
            adminPermissionGrants: { some: { permissionCode } },
          })),
        },
      ],
    };
  }

  private async loadAgents(
    ids: Array<string | null | undefined>,
  ): Promise<Map<string, VisitAgent>> {
    const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (!unique.length) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: unique } },
      select: adminUserDisplaySelect,
    });
    return new Map(
      users.map((user) => {
        const display = mapAdminUserDisplay(user) as any;
        return [
          user.id,
          {
            id: user.id,
            displayName: displayNameOf(display),
            username: user.username ?? null,
            role: user.role,
          },
        ];
      }),
    );
  }

  private async notifyVisitStaff(
    row: { assignedAgentId: string | null },
    type: NotificationType,
    payload: Record<string, unknown>,
    actorId?: string,
  ) {
    const recipients = row.assignedAgentId
      ? [row.assignedAgentId]
      : (
          await this.prisma.user.findMany({
            where: { role: Role.SuperAdmin, status: 'ACTIVE' },
            select: { id: true },
            take: STAFF_FALLBACK_LIMIT,
          })
        ).map((user) => user.id);
    if (!recipients.length) return;
    await this.notifications.createForRecipients(recipients, type, {
      ...(actorId ? { actorId } : {}),
      payload,
    });
  }

  private async recordAudit(
    tx: Prisma.TransactionClient,
    input: {
      actorUserId: string;
      action: AdminAuditAction;
      visitId: string;
      brandId: string;
      previousState: Record<string, unknown>;
      newState: Record<string, unknown>;
      context?: AdminActionContext;
    },
  ) {
    await tx.adminAuditLog.create({
      data: {
        id: randomUUID(),
        actorUserId: input.actorUserId,
        action: input.action,
        targetType: 'BrandPhysicalVerification',
        targetId: input.visitId,
        metadata: { brandId: input.brandId } as Prisma.InputJsonValue,
        ipAddress: input.context?.ipAddress ?? null,
        userAgent: input.context?.userAgent ?? null,
        previousState: input.previousState as Prisma.InputJsonValue,
        newState: input.newState as Prisma.InputJsonValue,
      },
    });
  }

  private mustMatchExpectedAgent(
    currentAgentId: string | null,
    expectedAgentId: string | null | undefined,
  ) {
    if (expectedAgentId === undefined) return;
    if ((currentAgentId ?? null) !== (expectedAgentId ?? null)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'VISIT_ASSIGNMENT_CHANGED',
        message:
          'Someone else changed who owns this visit. Refresh to see the current assignment.',
      });
    }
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

  private normalizeMeetingUrl(value: unknown): string | null {
    const raw = String(value ?? '').trim();
    if (!raw || raw.length > 500) return null;
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' && url.hostname ? url.toString() : null;
    } catch {
      return null;
    }
  }

  private toSummary(row: VisitRow, agent: VisitAgent | null) {
    const proposedWindows = parseStoredWindows(row.proposedSlots);
    return {
      id: row.id,
      brandId: row.brandId,
      brandName: row.brand.name,
      attemptId: row.attemptId,
      status: row.status,
      assignedAgentId: row.assignedAgentId,
      assignedAgent: agent,
      assignedAt: row.assignedAt?.toISOString() ?? null,
      claimedAt: row.claimedAt?.toISOString() ?? null,
      proposedSlots: proposedWindows.map((window) => window.startAt),
      proposedWindows,
      offerVersion: row.scheduleProposedAt?.toISOString() ?? null,
      selectedSlotAt: row.selectedSlotAt?.toISOString() ?? null,
      selectedSlotEndAt: row.selectedSlotEndAt?.toISOString() ?? null,
      brandProposedWindows: parseStoredWindows(row.brandProposedSlots),
      brandResponse: row.brandResponse,
      brandRespondedAt: row.brandRespondedAt?.toISOString() ?? null,
      brandResponseNote: row.brandResponseNote,
      rescheduleCount: row.rescheduleCount,
      maxReschedules: MAX_RESCHEDULES,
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
