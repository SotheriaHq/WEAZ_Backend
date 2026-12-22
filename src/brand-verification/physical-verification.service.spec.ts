import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import {
  BrandVerificationStatus,
  NotificationType,
  PhysicalVerificationBrandResponse,
  PhysicalVerificationStatus,
  PhysicalVerificationProofKind,
} from '@prisma/client';

import {
  MAX_RESCHEDULES,
  MIN_PROOFS_FOR_DECISION,
  PhysicalVerificationService,
} from './physical-verification.service';

describe('PhysicalVerificationService', () => {
  const futureSlot = (days: number) =>
    new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

  const buildService = (overrides: Record<string, any> = {}) => {
    const prisma: any = {
      brandPhysicalVerification: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(async () => ({
          id: 'pv_1',
          brandId: 'brand_1',
          assignedAgentId: 'agent_1',
          brand: { id: 'brand_1', name: 'Nuel', ownerId: 'owner_1' },
        })),
        updateMany: jest.fn(async () => ({ count: 1 })),
        create: jest.fn(),
      },
      physicalVerificationProof: {
        count: jest.fn(async () => MIN_PROOFS_FOR_DECISION),
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        deleteMany: jest.fn(),
      },
      brand: { update: jest.fn(), findUnique: jest.fn(async () => ({ verificationStatus: BrandVerificationStatus.PHYSICAL_PENDING, verificationAttemptNumber: 1 })) },
      brandVerificationAttempt: { update: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn(async () => ({ brandId: 'brand_1', attemptNumber: 1, status: BrandVerificationStatus.PHYSICAL_PENDING })) },
      brandSubscription: { count: jest.fn(async () => 0) },
      user: {
        findUnique: jest.fn(async () => ({
          id: 'agent_1',
          status: 'ACTIVE',
          role: 'Admin',
        })),
        findFirst: jest.fn(async () => ({ id: 'agent_2' })),
        findMany: jest.fn(async () => []),
      },
      adminAuditLog: { create: jest.fn() },
      $queryRaw: jest.fn(async () => []),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      ...overrides,
    };
    const notifications = {
      create: jest.fn(),
      createForRecipients: jest.fn(),
    };
    const service = new PhysicalVerificationService(
      prisma as any,
      notifications as any,
    );
    jest
      .spyOn(service, 'getDetail')
      .mockResolvedValue({ id: 'pv_1' } as any);
    return { service, prisma, notifications };
  };

  describe('visit evidence ownership', () => {
    const visit = {
      id: 'pv_1',
      status: PhysicalVerificationStatus.ASSIGNED,
      assignedAgentId: 'agent_1',
      visitCompletedAt: null,
    };

    it('rejects a missing or another uploader’s file key before creating evidence', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(visit);
      prisma.$queryRaw.mockResolvedValue([]);
      await expect(service.addProof('pv_1', 'agent_1', {
        fileKey: 'another-user/private.jpg',
      })).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.physicalVerificationProof.create).not.toHaveBeenCalled();
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
    });

    it.each([
      { processingStatus: 'PENDING', originalDeletedAt: null },
      { processingStatus: 'PROCESSING', originalDeletedAt: null },
      { processingStatus: 'FAILED', originalDeletedAt: null },
      { processingStatus: 'READY', originalDeletedAt: new Date() },
    ])('rejects unavailable evidence: %j', async (state) => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(visit);
      prisma.$queryRaw.mockResolvedValueOnce([{ id: visit.id }])
        .mockResolvedValueOnce([{ originalName: 'photo.jpg', mimeType: 'image/jpeg', size: 100, ...state }]);
      await expect(service.addProof('pv_1', 'agent_1', { fileKey: 'own/photo.jpg' }))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.physicalVerificationProof.create).not.toHaveBeenCalled();
    });

    it('uses stored metadata and locks the current visit and uploader-owned file', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(visit);
      prisma.$queryRaw.mockResolvedValueOnce([{ id: visit.id }])
        .mockResolvedValueOnce([{ originalName: 'photo.jpg', mimeType: 'image/jpeg', size: 100,
          processingStatus: 'READY', originalDeletedAt: null }]);
      await service.addProof('pv_1', 'agent_1', { fileKey: ' own/photo.jpg ',
        fileName: 'spoofed.html', mimeType: 'text/html', sizeBytes: 0, caption: 'Workspace' });
      const visitLock = prisma.$queryRaw.mock.calls[0][0];
      expect(visitLock.text).toContain('FOR UPDATE');
      expect(visitLock.values).toEqual(['pv_1']);
      const fileLock = prisma.$queryRaw.mock.calls[1][0];
      expect(fileLock.text).toContain('FOR UPDATE');
      expect(fileLock.values).toEqual(['own/photo.jpg', 'agent_1', 'pv_1']);
      expect(prisma.physicalVerificationProof.create).toHaveBeenCalledWith({ data: expect.objectContaining({
        physicalVerificationId: 'pv_1', fileKey: 'own/photo.jpg', uploadedById: 'agent_1',
        fileName: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 100, caption: 'Workspace',
      }) });
    });

    const replacement = {
      replaceProofId: 'proof_1',
      expectedFileKey: 'own/old.jpg',
      fileKey: 'own/new.jpg',
      kind: PhysicalVerificationProofKind.PACKAGING,
    };

    const setupReplacement = (storedKey = 'own/old.jpg', ready = true) => {
      const fixture = buildService();
      const { prisma } = fixture;
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        ...visit, brandId: 'brand_1', status: PhysicalVerificationStatus.VISIT_COMPLETED,
      });
      prisma.physicalVerificationProof.findFirst.mockResolvedValueOnce({
        id: 'proof_1', fileKey: storedKey, kind: PhysicalVerificationProofKind.PACKAGING, caption: null,
      });
      prisma.$queryRaw.mockResolvedValueOnce([{ id: visit.id }]).mockResolvedValueOnce(ready
        ? [{ originalName: 'new.jpg', mimeType: 'image/jpeg', size: 100, processingStatus: 'READY', originalDeletedAt: null }]
        : []);
      return fixture;
    };

    it('replaces the same evidence slot using stored file metadata and audits without file keys', async () => {
      const { service, prisma } = setupReplacement();
      await service.addProof('pv_1', 'agent_1', replacement);
      expect(prisma.physicalVerificationProof.update).toHaveBeenCalledWith({
        where: { id: 'proof_1' },
        data: expect.objectContaining({ fileKey: replacement.fileKey, fileName: 'new.jpg', kind: replacement.kind }),
      });
      expect(prisma.physicalVerificationProof.create).not.toHaveBeenCalled();
      expect(prisma.physicalVerificationProof.deleteMany).not.toHaveBeenCalled();
      const audit = prisma.adminAuditLog.create.mock.calls[0][0];
      expect(audit.data.newState).toEqual({ operation: 'EVIDENCE_REPLACED', proofId: 'proof_1', kind: replacement.kind });
      expect(JSON.stringify(audit)).not.toContain('own/');
    });

    it('treats the same committed replacement receipt as a no-op on retry', async () => {
      const { service, prisma } = setupReplacement(replacement.fileKey);
      await service.addProof('pv_1', 'agent_1', replacement);
      expect(prisma.physicalVerificationProof.update).not.toHaveBeenCalled();
      expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
    });

    it('leaves newer evidence untouched if a stale replacement is submitted', async () => {
      const { service, prisma } = setupReplacement('own/newer.jpg');
      await expect(service.addProof('pv_1', 'agent_1', replacement)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.physicalVerificationProof.update).not.toHaveBeenCalled();
    });

    it('leaves existing evidence untouched when the new upload is unavailable', async () => {
      const { service, prisma } = setupReplacement('own/old.jpg', false);
      await expect(service.addProof('pv_1', 'agent_1', replacement)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.physicalVerificationProof.update).not.toHaveBeenCalled();
      expect(prisma.physicalVerificationProof.deleteMany).not.toHaveBeenCalled();
    });

    it('checks the locked visit assignment before touching any file', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({ ...visit, assignedAgentId: 'another-agent' });
      await expect(service.addProof('pv_1', 'agent_1', { fileKey: 'own/photo.jpg' }))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prisma.physicalVerificationProof.create).not.toHaveBeenCalled();
    });
  });

  const proposedRow = (extra: Record<string, any> = {}) => ({
    id: 'pv_1',
    brandId: 'brand_1',
    attemptId: 'attempt_1',
    status: PhysicalVerificationStatus.SCHEDULE_PROPOSED,
    assignedAgentId: 'agent_1',
    proposedSlots: [futureSlot(3), futureSlot(5)],
    rescheduleCount: 0,
    brand: { id: 'brand_1', name: 'Nuel', ownerId: 'owner_1' },
    ...extra,
  });

  it('refuses a time the agent never offered', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
      proposedRow(),
    );

    await expect(
      service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.AGREED,
        selectedSlot: futureSlot(9),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
  });

  it('accepts a time that was offered and confirms the schedule', async () => {
    const { service, prisma, notifications } = buildService();
    const row = proposedRow();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(row);

    await service.submitBrandReply('owner_1', 'pv_1', {
      response: PhysicalVerificationBrandResponse.AGREED,
      selectedSlot: (row.proposedSlots as string[])[1],
    });

    const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
    expect(data.status).toBe(PhysicalVerificationStatus.SCHEDULE_CONFIRMED);
    expect(notifications.createForRecipients).toHaveBeenCalledWith(
      ['agent_1'],
      NotificationType.VERIFICATION_VISIT_CONFIRMED,
      expect.objectContaining({
        payload: expect.objectContaining({ audience: 'AGENT' }),
      }),
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'owner_1',
      NotificationType.VERIFICATION_VISIT_CONFIRMED,
      expect.objectContaining({
        payload: expect.objectContaining({ audience: 'BRAND' }),
      }),
    );
    expect(notifications.create.mock.calls[0][2].actorId).toBeUndefined();
  });

  it('returns the canonical brand projection without agent identity or private evidence after a reply', async () => {
    const { service, prisma } = buildService();
    const row = proposedRow();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(row);
    prisma.brandPhysicalVerification.findFirst.mockResolvedValue({ ...row,
      status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED, createdAt: new Date(), _count: { proofs: 0 } });
    const result = await service.submitBrandReply('owner_1', 'pv_1', {
      response: PhysicalVerificationBrandResponse.AGREED, selectedSlot: row.proposedSlots[0],
    });
    expect(result).toMatchObject({ canRespond: false, remainingReschedules: MAX_RESCHEDULES });
    const body = JSON.parse(JSON.stringify(result));
    expect(body).not.toHaveProperty('assignedAgentId');
    expect(body).not.toHaveProperty('proofs');
    expect(service.getDetail).not.toHaveBeenCalled();
  });

  it('counts a reschedule and stops at the budget', async () => {
    const { service, prisma } = buildService();
    const row = proposedRow({ rescheduleCount: MAX_RESCHEDULES });
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(row);

    await expect(
      service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
        selectedSlot: (row.proposedSlots as string[])[0],
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('declining the visit fails the whole attempt', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
      proposedRow(),
    );

    await service.submitBrandReply('owner_1', 'pv_1', {
      response: PhysicalVerificationBrandResponse.DECLINED,
      note: 'Not interested',
    });

    const brandUpdate = prisma.brand.update.mock.calls[0][0];
    expect(brandUpdate.data.verificationStatus).toBe(
      BrandVerificationStatus.REJECTED,
    );
    expect(prisma.brandVerificationAttempt.updateMany).toHaveBeenCalledWith({
      where: {
        id: proposedRow().attemptId,
        status: BrandVerificationStatus.PHYSICAL_PENDING,
      },
      data: {
        status: BrandVerificationStatus.REJECTED,
        reviewedAt: expect.any(Date),
      },
    });
  });

  it('refuses a reply from another brand’s owner', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
      proposedRow(),
    );

    await expect(
      service.submitBrandReply('someone_else', 'pv_1', {
        response: PhysicalVerificationBrandResponse.AGREED,
        selectedSlot: futureSlot(3),
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('will not record a verdict without enough evidence', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.VISIT_COMPLETED,
      assignedAgentId: 'agent_1',
    });
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { fileKey: 'evidence-a' }, { fileKey: 'evidence-b' }, { fileKey: 'evidence-a' },
    ]);

    await expect(
      service.decide('pv_1', 'agent_1', { outcome: 'PASSED' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.brand.update).not.toHaveBeenCalled();
  });

  it('a passed visit is what grants the badge', async () => {
    const { service, prisma, notifications } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.VISIT_COMPLETED,
      assignedAgentId: 'agent_1',
    });
    prisma.brandPhysicalVerification.findUniqueOrThrow.mockResolvedValue({
      id: 'pv_1',
      brandId: 'brand_1',
      attemptId: 'attempt_1',
      brand: { id: 'brand_1', name: 'Nuel', ownerId: 'owner_1' },
    });

    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(
      ['evidence-a', 'evidence-b', 'evidence-c'].map(fileKey => ({ fileKey })) as any,
    );
    await service.decide('pv_1', 'agent_1', { outcome: 'PASSED' });

    expect(prisma.brand.update.mock.calls[0][0].data.verificationStatus).toBe(
      BrandVerificationStatus.APPROVED,
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'owner_1',
      NotificationType.VERIFICATION_PHYSICAL_PASSED,
      expect.anything(),
    );
  });

  it('does not write a verdict for a superseded attempt', async () => {
    const { service, prisma, notifications } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      status: PhysicalVerificationStatus.VISIT_COMPLETED, assignedAgentId: 'agent_1',
    });
    prisma.brandPhysicalVerification.findUniqueOrThrow.mockResolvedValue({
      brandId: 'brand_1', attemptId: 'attempt_1',
    });
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce(
      ['evidence-a', 'evidence-b', 'evidence-c'].map(fileKey => ({ fileKey })) as any,
    );
    prisma.brandVerificationAttempt.findUnique.mockResolvedValue({
      brandId: 'brand_1', attemptNumber: 0, status: BrandVerificationStatus.PHYSICAL_PENDING,
    });
    await expect(service.decide('pv_1', 'agent_1', { outcome: 'PASSED' })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.brand.update).not.toHaveBeenCalled();
    expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('a failed visit needs a reason the brand can read', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.VISIT_COMPLETED,
      assignedAgentId: 'agent_1',
    });

    await expect(
      service.decide('pv_1', 'agent_1', { outcome: 'FAILED' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only the assigned agent may work on a visit', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.VISIT_COMPLETED,
      assignedAgentId: 'agent_1',
    });

    await expect(
      service.decide('pv_1', 'a_different_agent', { outcome: 'PASSED' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('two agents cannot both claim the same visit', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      status: PhysicalVerificationStatus.ASSIGNED,
      assignedAgentId: 'agent_1',
    });

    await expect(service.claim('pv_1', 'agent_2')).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
  });

  describe('answering a reschedule request', () => {
    const rescheduleRow = () => ({
      id: 'pv_1',
      brandId: 'brand_1',
      status: PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
      assignedAgentId: 'agent_1',
      selectedSlotAt: new Date(Date.now() + 3 * 86400000),
      proposedSlots: [futureSlot(3), futureSlot(5)],
      decisionNotes: null,
    });

    it('accepting takes the slot the brand picked and tells them', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        rescheduleRow(),
      );

      await service.respondToReschedule('pv_1', 'agent_1', {
        decision: 'ACCEPTED',
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.status).toBe(PhysicalVerificationStatus.SCHEDULE_CONFIRMED);
      expect(notifications.create).toHaveBeenCalledWith(
        'owner_1',
        NotificationType.VERIFICATION_VISIT_RESCHEDULE_ACCEPTED,
        expect.anything(),
      );
    });

    it('declining postpones with NO date rather than leaving a fake appointment', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        rescheduleRow(),
      );

      await service.respondToReschedule('pv_1', 'agent_1', {
        decision: 'DECLINED',
        note: 'Team travelling',
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.status).toBe(PhysicalVerificationStatus.ON_HOLD);
      expect(data.selectedSlotAt).toBeNull();
      expect(notifications.create).toHaveBeenCalledWith(
        'owner_1',
        NotificationType.VERIFICATION_VISIT_RESCHEDULE_DECLINED,
        expect.anything(),
      );
    });

    it('only answers a request that is actually open', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        ...rescheduleRow(),
        status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
      });

      await expect(
        service.respondToReschedule('pv_1', 'agent_1', { decision: 'ACCEPTED' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('a postponed visit can be revived by proposing again', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        status: PhysicalVerificationStatus.ON_HOLD,
        assignedAgentId: 'agent_1',
      });

      await expect(
        service.proposeVisit('pv_1', 'agent_1', {
          slots: [futureSlot(6), futureSlot(7)],
        }),
      ).resolves.toBeDefined();
    });
  });

  it('offers must give the brand something to choose between', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.ASSIGNED,
      assignedAgentId: 'agent_1',
    });

    await expect(
      service.proposeVisit('pv_1', 'agent_1', { slots: [futureSlot(2)] }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('drops times that have already passed from an offer', async () => {
    const { service, prisma } = buildService();
    prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
      id: 'pv_1',
      status: PhysicalVerificationStatus.ASSIGNED,
      assignedAgentId: 'agent_1',
    });

    await expect(
      service.proposeVisit('pv_1', 'agent_1', {
        slots: [futureSlot(-2), futureSlot(-1), futureSlot(4)],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('video call (free plan)', () => {
    const freePlan = () => ({ brandSubscription: { count: jest.fn(async () => 0) } });
    const paidPlan = () => ({ brandSubscription: { count: jest.fn(async () => 1) } });
    const callTimes = () => [futureSlot(2), futureSlot(3)];

    it.each([
      PhysicalVerificationStatus.PENDING_ASSIGNMENT,
      PhysicalVerificationStatus.ASSIGNED,
    ])('keeps a new %s visit read-only until the team sends an offer', async (status) => {
      const { service, prisma, notifications } = buildService(freePlan());
      const row = proposedRow({ status, scheduleProposedAt: null, proposedSlots: null,
        assignedAgentId: status === PhysicalVerificationStatus.ASSIGNED ? 'agent_1' : null,
        createdAt: new Date(), mode: 'IN_PERSON' });
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(row);
      prisma.brandPhysicalVerification.findFirst.mockResolvedValue(row);
      expect(await service.getForBrandOwner('owner_1')).toMatchObject({
        adminInitiated: false, canRespond: false, canDecline: false,
        canRequestChange: false, canRequestVideoCall: false,
      });
      await expect(service.requestVideoCall('owner_1', 'pv_1')).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'VISIT_NOT_INITIATED' }),
      });
      for (const response of [
        PhysicalVerificationBrandResponse.AGREED,
        PhysicalVerificationBrandResponse.DECLINED,
        PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
      ]) {
        await expect(service.submitBrandReply('owner_1', 'pv_1', { response })).rejects.toMatchObject({
          response: expect.objectContaining({ code: 'VISIT_NOT_INITIATED' }),
        });
      }
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
      expect(prisma.brand.update).not.toHaveBeenCalled();
      expect(notifications.createForRecipients).not.toHaveBeenCalled();
    });

    it('preserves a prior admin offer across reassignment and the video preference reset', async () => {
      const { service, prisma } = buildService(freePlan());
      prisma.brandPhysicalVerification.findFirst.mockResolvedValue(proposedRow({
        status: PhysicalVerificationStatus.ASSIGNED, scheduleProposedAt: new Date(),
        proposedSlots: null, mode: 'VIDEO_CALL', createdAt: new Date(),
      }));
      expect(await service.getForBrandOwner('owner_1')).toMatchObject({
        adminInitiated: true, canRespond: false, canDecline: true,
        canRequestVideoCall: false,
      });
    });

    it('a free brand can swap the visit for a video call: times cleared, agent told', async () => {
      const { service, prisma, notifications } = buildService(freePlan());
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ mode: 'IN_PERSON' }),
      );
      jest.spyOn(service, 'getForBrandOwner').mockResolvedValue({ id: 'pv_1' } as any);

      await service.requestVideoCall('owner_1', 'pv_1', 'No day works for me');

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data).toMatchObject({
        mode: 'VIDEO_CALL',
        selectedSlotAt: null,
        brandResponse: null,
        status: PhysicalVerificationStatus.ASSIGNED,
      });
      expect(data.videoCallRequestedAt).toBeInstanceOf(Date);
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['agent_1'],
        'VERIFICATION_VIDEO_CALL_REQUESTED',
        expect.objectContaining({
          payload: expect.objectContaining({
            physicalVerificationId: 'pv_1',
            note: 'No day works for me',
          }),
        }),
      );
    });

    it('a brand on a paid plan is visited in person', async () => {
      const { service, prisma } = buildService(paidPlan());
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ mode: 'IN_PERSON' }),
      );
      await expect(service.requestVideoCall('owner_1', 'pv_1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
    });

    it('no switch once the check has taken place', async () => {
      const { service, prisma } = buildService(freePlan());
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ mode: 'IN_PERSON', status: PhysicalVerificationStatus.VISIT_COMPLETED }),
      );
      await expect(service.requestVideoCall('owner_1', 'pv_1')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('another brand cannot switch it', async () => {
      const { service, prisma } = buildService(freePlan());
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ mode: 'IN_PERSON' }),
      );
      await expect(service.requestVideoCall('owner_2', 'pv_1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('call times need an https link and the free plan', async () => {
      const free = buildService(freePlan());
      free.prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ status: PhysicalVerificationStatus.ASSIGNED, mode: 'VIDEO_CALL' }),
      );
      await expect(
        free.service.proposeVisit('pv_1', 'agent_1', { slots: callTimes(), mode: 'VIDEO_CALL' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        free.service.proposeVisit('pv_1', 'agent_1', {
          slots: callTimes(),
          mode: 'VIDEO_CALL',
          meetingUrl: 'http://meet.example.com/abc',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await free.service.proposeVisit('pv_1', 'agent_1', {
        slots: callTimes(),
        mode: 'VIDEO_CALL',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
      });
      const data = free.prisma.brandPhysicalVerification.update.mock.calls.at(-1)[0].data;
      expect(data).toMatchObject({
        mode: 'VIDEO_CALL',
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
      });
      expect(free.notifications.create).toHaveBeenCalledWith(
        'owner_1',
        NotificationType.VERIFICATION_VISIT_PROPOSED,
        expect.objectContaining({
          payload: expect.objectContaining({
            mode: 'VIDEO_CALL',
            meetingUrl: 'https://meet.google.com/abc-defg-hij',
          }),
        }),
      );

      const paid = buildService(paidPlan());
      paid.prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ status: PhysicalVerificationStatus.ASSIGNED }),
      );
      await expect(
        paid.service.proposeVisit('pv_1', 'agent_1', {
          slots: callTimes(),
          mode: 'VIDEO_CALL',
          meetingUrl: 'https://meet.google.com/abc-defg-hij',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('a verdict on a video call still needs the proof floor', async () => {
      const { service, prisma } = buildService({
        ...freePlan(),
        physicalVerificationProof: {
          count: jest.fn(async () => MIN_PROOFS_FOR_DECISION - 1),
          create: jest.fn(),
          deleteMany: jest.fn(),
        },
      });
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ status: PhysicalVerificationStatus.VISIT_COMPLETED, mode: 'VIDEO_CALL' }),
      );
      await expect(
        service.decide('pv_1', 'agent_1', { outcome: 'PASSED' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('Super Admin assignment', () => {
    const openRow = (extra: Record<string, any> = {}) => ({
      id: 'pv_1',
      brandId: 'brand_1',
      status: PhysicalVerificationStatus.PENDING_ASSIGNMENT,
      assignedAgentId: null,
      ...extra,
    });

    it('assigns an eligible administrator, audits it and tells them', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(openRow());

      await service.assign('pv_1', 'agent_2', 'super_1', {
        context: { ipAddress: '10.0.0.1', userAgent: 'jest' },
      });

      const update = prisma.brandPhysicalVerification.update.mock.calls[0][0];
      expect(update.data).toMatchObject({
        assignedAgentId: 'agent_2',
        assignedById: 'super_1',
        status: PhysicalVerificationStatus.ASSIGNED,
      });
      const audit = prisma.adminAuditLog.create.mock.calls[0][0].data;
      expect(audit).toMatchObject({
        actorUserId: 'super_1',
        action: 'ADMIN_VERIFICATION_VISIT_ASSIGN',
        targetType: 'BrandPhysicalVerification',
        targetId: 'pv_1',
        ipAddress: '10.0.0.1',
      });
      expect(notifications.create).toHaveBeenCalledWith(
        'agent_2',
        NotificationType.VERIFICATION_VISIT_ASSIGNED,
        expect.anything(),
      );
    });

    it('reassigning keeps the schedule state and tells the previous administrator', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        openRow({
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          assignedAgentId: 'agent_1',
        }),
      );

      await service.assign('pv_1', 'agent_2', 'super_1', {
        expectedAgentId: 'agent_1',
      });

      const update = prisma.brandPhysicalVerification.update.mock.calls[0][0];
      expect(update.data.status).toBe(
        PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
      );
      expect(prisma.adminAuditLog.create.mock.calls[0][0].data.action).toBe(
        'ADMIN_VERIFICATION_VISIT_REASSIGN',
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'agent_1',
        'VERIFICATION_VISIT_UNASSIGNED',
        expect.anything(),
      );
    });

    it('refuses an inactive or ineligible administrator', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(openRow());
      prisma.user.findFirst.mockResolvedValue(null);

      await expect(
        service.assign('pv_1', 'buyer_1', 'super_1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
      expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
    });

    it('rejects a stale assignment made against an outdated view', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        openRow({
          status: PhysicalVerificationStatus.ASSIGNED,
          assignedAgentId: 'agent_3',
        }),
      );

      await expect(
        service.assign('pv_1', 'agent_2', 'super_1', { expectedAgentId: null }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
    });

    it('does not reassign a finished visit', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        openRow({
          status: PhysicalVerificationStatus.PASSED,
          assignedAgentId: 'agent_1',
        }),
      );

      await expect(
        service.assign('pv_1', 'agent_2', 'super_1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('assigning the current administrator again changes nothing', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        openRow({
          status: PhysicalVerificationStatus.ASSIGNED,
          assignedAgentId: 'agent_2',
        }),
      );

      await service.assign('pv_1', 'agent_2', 'super_1');

      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('unassigning returns the visit to the queue and audits it', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        openRow({
          status: PhysicalVerificationStatus.ASSIGNED,
          assignedAgentId: 'agent_1',
        }),
      );

      await service.unassign('pv_1', 'super_1');

      const update = prisma.brandPhysicalVerification.update.mock.calls[0][0];
      expect(update.data).toMatchObject({
        assignedAgentId: null,
        status: PhysicalVerificationStatus.PENDING_ASSIGNMENT,
      });
      expect(prisma.adminAuditLog.create.mock.calls[0][0].data.action).toBe(
        'ADMIN_VERIFICATION_VISIT_UNASSIGN',
      );
      expect(notifications.create).toHaveBeenCalledWith(
        'agent_1',
        'VERIFICATION_VISIT_UNASSIGNED',
        expect.anything(),
      );
    });

    it('unassigning an unassigned visit is refused', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(openRow());

      await expect(service.unassign('pv_1', 'super_1')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('lists eligible administrators with their open workload in one grouped query', async () => {
      const { service, prisma } = buildService();
      prisma.user.findMany.mockResolvedValue([
        { id: 'agent_1', username: 'ada', email: null, role: 'Admin', firstName: 'Ada', lastName: 'Obi' },
        { id: 'super_1', username: 'chief', email: null, role: 'SuperAdmin' },
      ]);
      prisma.brandPhysicalVerification.groupBy = jest.fn(async () => [
        { assignedAgentId: 'agent_1', _count: { _all: 4 } },
      ]);

      const agents = await service.listEligibleAgents();

      expect(prisma.brandPhysicalVerification.groupBy).toHaveBeenCalledTimes(1);
      const where = prisma.user.findMany.mock.calls[0][0].where;
      expect(where.status).toBe('ACTIVE');
      expect(agents.find((agent) => agent.id === 'agent_1')?.openVisits).toBe(4);
      expect(agents.find((agent) => agent.id === 'super_1')?.openVisits).toBe(0);
    });
  });

  describe('scheduling lifecycle', () => {
    const at = (hours: number) =>
      new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

    it('a video call offer needs an end time on every option', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.ASSIGNED,
        assignedAgentId: 'agent_1',
        mode: 'VIDEO_CALL',
      });

      await expect(
        service.proposeVisit('pv_1', 'agent_1', {
          mode: 'VIDEO_CALL',
          meetingUrl: 'https://meet.example.com/abc',
          windows: [{ startAt: at(30) }, { startAt: at(50), endAt: at(51) }],
        }),
      ).rejects.toThrow('Option 1: add an end time for the call.');
    });

    it('an end time before the start time is refused with the option number', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.ASSIGNED,
        assignedAgentId: 'agent_1',
        mode: 'VIDEO_CALL',
      });

      await expect(
        service.proposeVisit('pv_1', 'agent_1', {
          mode: 'VIDEO_CALL',
          meetingUrl: 'https://meet.example.com/abc',
          windows: [
            { startAt: at(30), endAt: at(31) },
            { startAt: at(50), endAt: at(49) },
          ],
        }),
      ).rejects.toThrow('Option 2: the end time must be later than the start time.');
    });

    it('a valid offer stores windows, resets reminders and hides the admin from the brand', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.ASSIGNED,
        assignedAgentId: 'agent_1',
        mode: 'VIDEO_CALL',
      });

      await service.proposeVisit('pv_1', 'agent_1', {
        mode: 'VIDEO_CALL',
        meetingUrl: 'https://meet.example.com/abc',
        windows: [
          { startAt: at(50), endAt: at(51) },
          { startAt: at(30), endAt: at(31) },
        ],
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.proposedSlots).toHaveLength(2);
      expect(new Date(data.proposedSlots[0].startAt).getTime()).toBeLessThan(
        new Date(data.proposedSlots[1].startAt).getTime(),
      );
      expect(data.reminderDayBeforeAt).toBeNull();
      expect(data.reminderHourBeforeAt).toBeNull();
      const options = notifications.create.mock.calls[0][2];
      expect(options.actorId).toBeUndefined();
      expect(options.payload.windows).toHaveLength(2);
    });

    it('withdrawing a booked time puts the visit on hold and tells the brand', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
        assignedAgentId: 'agent_1',
        decisionNotes: null,
      });

      await service.withdrawSchedule('pv_1', 'agent_1', 'Agent is unwell');

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data).toMatchObject({
        status: PhysicalVerificationStatus.ON_HOLD,
        selectedSlotAt: null,
        reminderHourBeforeAt: null,
      });
      expect(notifications.create).toHaveBeenCalledWith(
        'owner_1',
        'VERIFICATION_VISIT_WITHDRAWN',
        expect.objectContaining({
          payload: expect.objectContaining({ wasConfirmed: true }),
        }),
      );
    });

    it('a reply to times that were replaced is refused', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ scheduleProposedAt: new Date('2026-12-14T10:00:00Z') }),
      );

      await expect(
        service.submitBrandReply('owner_1', 'pv_1', {
          response: PhysicalVerificationBrandResponse.AGREED,
          selectedSlot: (proposedRow().proposedSlots as string[])[0],
          offerVersion: '2026-12-13T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
    });

    it('a second accept of a booked time is a conflict and changes nothing', async () => {
      const { service, prisma, notifications } = buildService();
      const slot = futureSlot(3);
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          selectedSlotAt: new Date(slot),
        }),
      );

      await expect(
        service.submitBrandReply('owner_1', 'pv_1', {
          response: PhysicalVerificationBrandResponse.AGREED,
          selectedSlot: slot,
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('a visit already completed by its agent cannot be reassigned or unassigned', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({
          status: PhysicalVerificationStatus.VISIT_COMPLETED,
          assignedAgentId: 'agent_1',
        }),
      );

      await expect(
        service.assign('pv_1', 'agent_2', 'super_1'),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        service.unassign('pv_1', 'super_1'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.brandPhysicalVerification.update).not.toHaveBeenCalled();
    });

    it('evidence uploads are limited to the assigned agent of a workable visit', async () => {
      const uploads = {
        createPresignedUpload: jest.fn().mockResolvedValue({
          fileId: 'file_1',
          key: 'k/visit-evidence.jpg',
          url: 'https://upload.invalid',
          method: 'PUT',
          expiresIn: 300,
        }),
        createFileRecordFromPresign: jest.fn().mockResolvedValue({
          id: 'file_1',
          s3Key: 'k/visit-evidence.jpg',
          originalName: 'visit.jpg',
          mimeType: 'image/jpeg',
          size: 10,
        }),
      };
      const { prisma, notifications } = buildService();
      const service = new PhysicalVerificationService(
        prisma as any,
        notifications as any,
        undefined,
        uploads as any,
      );
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          assignedAgentId: 'agent_1',
        }),
      );

      const presign = await service.presignProofUpload('pv_1', 'agent_1', {
        fileName: 'visit.jpg',
        contentType: 'image/jpeg',
      });
      expect(presign.expectedKey).toBe('k/visit-evidence.jpg');
      expect(uploads.createPresignedUpload).toHaveBeenCalledWith(
        'agent_1',
        'visit-evidence-visit.jpg',
        'BRAND_VERIFICATION',
        'image/jpeg',
        { verificationVisitId: 'pv_1' },
      );
      const done = await service.finalizeProofUpload('pv_1', 'agent_1', {
        fileId: 'file_1',
        key: 'k/visit-evidence.jpg',
        actualMimeType: 'image/jpeg',
        actualSize: 10,
      });
      expect(done.s3Key).toBe('k/visit-evidence.jpg');
      expect(uploads.createFileRecordFromPresign).toHaveBeenCalledWith('file_1', 'agent_1', 'k/visit-evidence.jpg', 'image/jpeg', 10, undefined, { verificationVisitId: 'pv_1' });

      await expect(
        service.presignProofUpload('pv_1', 'agent_2', {
          fileName: 'visit.jpg',
          contentType: 'image/jpeg',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({
          status: PhysicalVerificationStatus.PASSED,
          assignedAgentId: 'agent_1',
        }),
      );
      await expect(
        service.presignProofUpload('pv_1', 'agent_1', {
          fileName: 'visit.jpg',
          contentType: 'image/jpeg',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(uploads.createPresignedUpload).toHaveBeenCalledTimes(1);
    });

    it('a brand can suggest its own times, which reach the assigned administrator', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(proposedRow());
      jest.spyOn(service, 'getForBrandOwner').mockResolvedValue({ id: 'pv_1' } as any);

      await service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
        alternatives: [{ startAt: at(100) }, { startAt: at(130) }],
        note: 'Mornings are best',
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.status).toBe(PhysicalVerificationStatus.RESCHEDULE_REQUESTED);
      expect(data.brandProposedSlots).toHaveLength(2);
      expect(data.rescheduleCount).toEqual({ increment: 1 });
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['agent_1'],
        NotificationType.VERIFICATION_VISIT_RESCHEDULE_REQUESTED,
        expect.objectContaining({
          payload: expect.objectContaining({ note: 'Mornings are best' }),
        }),
      );
    });

    it('a suggested time in the past is refused', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(proposedRow());

      await expect(
        service.submitBrandReply('owner_1', 'pv_1', {
          response: PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
          alternatives: [{ startAt: at(-2) }],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a brand can ask to move an appointment that is already booked', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({
          status: PhysicalVerificationStatus.SCHEDULE_CONFIRMED,
          selectedSlotAt: new Date(futureSlot(2)),
        }),
      );
      jest.spyOn(service, 'getForBrandOwner').mockResolvedValue({ id: 'pv_1' } as any);

      await service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.RESCHEDULE_REQUESTED,
        alternatives: [],
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.status).toBe(PhysicalVerificationStatus.RESCHEDULE_REQUESTED);
      expect(data.selectedSlotAt).toBeNull();
    });

    it('declining verification tells the administrators, not only the brand', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(proposedRow());
      jest.spyOn(service, 'getForBrandOwner').mockResolvedValue(null as any);

      await service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.DECLINED,
        note: 'Not ready',
      });

      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['agent_1'],
        NotificationType.VERIFICATION_VISIT_DECLINED,
        expect.objectContaining({
          payload: expect.objectContaining({ audience: 'AGENT' }),
        }),
      );
    });

    it('an unassigned visit routes brand answers to active Super Admins', async () => {
      const { service, prisma, notifications } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue(
        proposedRow({ assignedAgentId: null }),
      );
      prisma.user.findMany.mockResolvedValue([{ id: 'super_1' }]);
      jest.spyOn(service, 'getForBrandOwner').mockResolvedValue(null as any);

      await service.submitBrandReply('owner_1', 'pv_1', {
        response: PhysicalVerificationBrandResponse.DECLINED,
      });

      expect(prisma.user.findMany.mock.calls[0][0].where).toMatchObject({
        role: 'SuperAdmin',
        status: 'ACTIVE',
      });
      expect(notifications.createForRecipients).toHaveBeenCalledWith(
        ['super_1'],
        NotificationType.VERIFICATION_VISIT_DECLINED,
        expect.anything(),
      );
    });

    it('the administrator can accept one of the brand’s suggested times', async () => {
      const { service, prisma, notifications } = buildService();
      const suggestion = { startAt: at(80), endAt: at(81) };
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
        assignedAgentId: 'agent_1',
        mode: 'VIDEO_CALL',
        meetingUrl: 'https://meet.example.com/abc',
        brandProposedSlots: [suggestion, { startAt: at(120), endAt: at(121) }],
      });

      await service.respondToReschedule('pv_1', 'agent_1', {
        decision: 'ACCEPTED',
        selectedSlot: suggestion.startAt,
      });

      const data = prisma.brandPhysicalVerification.update.mock.calls[0][0].data;
      expect(data.status).toBe(PhysicalVerificationStatus.SCHEDULE_CONFIRMED);
      expect(data.selectedSlotAt.toISOString()).toBe(suggestion.startAt);
      expect(data.selectedSlotEndAt.toISOString()).toBe(suggestion.endAt);
      expect(notifications.create).toHaveBeenCalledWith(
        'owner_1',
        NotificationType.VERIFICATION_VISIT_RESCHEDULE_ACCEPTED,
        expect.anything(),
      );
    });

    it('with several suggestions the administrator must say which one', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findUnique.mockResolvedValue({
        id: 'pv_1',
        brandId: 'brand_1',
        status: PhysicalVerificationStatus.RESCHEDULE_REQUESTED,
        assignedAgentId: 'agent_1',
        mode: 'IN_PERSON',
        brandProposedSlots: [{ startAt: at(80) }, { startAt: at(120) }],
      });

      await expect(
        service.respondToReschedule('pv_1', 'agent_1', { decision: 'ACCEPTED' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('the brand view shows only upcoming offered times and what it may do', async () => {
      const { service, prisma } = buildService();
      prisma.brandPhysicalVerification.findFirst.mockResolvedValue({
        ...proposedRow({
          proposedSlots: [
            { startAt: at(-5), endAt: null },
            { startAt: at(40), endAt: null },
          ],
          scheduleProposedAt: new Date(),
          mode: 'IN_PERSON',
        }),
        createdAt: new Date(),
        _count: { proofs: 0 },
      });

      const view: any = await service.getForBrandOwner('owner_1');

      expect(view.proposedWindows).toHaveLength(1);
      expect(view.canRespond).toBe(true);
      expect(view.canDecline).toBe(true);
      expect(view.assignedAgentId).toBeUndefined();
      expect(view.assignedAgent).toBeUndefined();
    });
  });
});
