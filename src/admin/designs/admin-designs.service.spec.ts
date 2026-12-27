import { CollectionStatus, ContentEntityType, ContentMediaReviewStatus, FileType, ContentSubmissionStatus } from '@prisma/client';
import { AdminDesignsService } from './admin-designs.service';
import { ContentIntegrityService } from '../../content-integrity/content-integrity.service';
import { buildSnapshot, fingerprintSnapshot } from '../../content-integrity/content-change-detection';
import { REQUIRED_CONTENT_MEDIA_VIEW_SLOTS } from '../../content-integrity/content-integrity.constants';

const id = '00000000-0000-4000-8000-000000000001';
const req = { socket: {}, headers: {} } as any;
const actor = 'review-admin';
const ownerId = 'owner';
const media = REQUIRED_CONTENT_MEDIA_VIEW_SLOTS.map((viewSlot, orderIndex) => ({
  fileUploadId: 'file-' + orderIndex, viewSlot, orderIndex,
  reviewStatus: ContentMediaReviewStatus.APPROVED,
  file: { s3Url: 'https://fixture.invalid/' + orderIndex, fileType: FileType.POST_IMAGE, processingStatus: 'READY', originalDeletedAt: null },
}));

function fixture(status: CollectionStatus, archivedFromStatus: CollectionStatus | null = null) {
  let row = { id, ownerId, title: 'Synthetic Design', description: 'Synthetic description',
    type: 'FEMALE', domain: 'DESIGN', deletedAt: null, status, archivedFromStatus, draftVersion: 1 };
  const approval = {
    status: ContentSubmissionStatus.APPROVED, targetStatus: CollectionStatus.PUBLISHED,
    submittedById: ownerId, reviewedById: 'prior-reviewer', reviewedAt: new Date(),
    contentFingerprint: fingerprintSnapshot(buildSnapshot({ title: row.title, description: row.description,
      audience: row.type, media, requiredSlots: REQUIRED_CONTENT_MEDIA_VIEW_SLOTS })),
  };
  const prisma: any = {
    collection: {
      findFirst: jest.fn(async () => row),
      findUnique: jest.fn(async () => row),
      update: jest.fn(async ({ data }) => { row = { ...row, ...data }; return { ...row, updatedAt: new Date() }; }),
    },
    collectionMedia: { findMany: jest.fn(async () => media), count: jest.fn(async () => 0) },
    contentSubmission: { findFirst: jest.fn(async () => approval) },
    adminAuditLog: { create: jest.fn(async () => ({})), findFirst: jest.fn(async () => null) },
    $queryRaw: jest.fn(async () => [{ id }]),
    $transaction: jest.fn(async (callback) => callback(prisma)),
  };
  const notifications = { create: jest.fn(async () => ({})) };
  const service = new AdminDesignsService(prisma, new ContentIntegrityService(prisma), notifications as any);
  return { service, prisma, notifications, approval, getRow: () => row, changeRow: (data: any) => { row = { ...row, ...data }; } };
}

describe('Admin design moderation requires an existing approved, unchanged design', () => {
  it.each([CollectionStatus.DRAFT, CollectionStatus.IN_REVIEW, CollectionStatus.REJECTED, CollectionStatus.REMOVED])(
    'does not unpublish or publish a %s design through moderation', async status => {
      const { service, prisma, notifications } = fixture(status);
      await expect(service.moderate(id, { action: 'UNPUBLISH' }, actor, req)).rejects.toThrow('Only a published design');
      await expect(service.moderate(id, { status: CollectionStatus.PUBLISHED }, actor, req)).rejects.toThrow('previously published archived');
      expect(prisma.collection.update).not.toHaveBeenCalled();
      expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  it('rejects arbitrary status and conflicting action aliases', async () => {
    const { service, prisma } = fixture(CollectionStatus.DRAFT);
    await expect(service.moderate(id, { status: CollectionStatus.IN_REVIEW }, actor, req)).rejects.toThrow('First publication uses content review');
    await expect(service.moderate(id, { action: 'UNPUBLISH', status: CollectionStatus.PUBLISHED }, actor, req)).rejects.toThrow('First publication uses content review');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it.each([null, CollectionStatus.DRAFT, CollectionStatus.IN_REVIEW, CollectionStatus.REJECTED])(
    'rejects archived previous status %s even with an approved record', async previous => {
      const { service, prisma } = fixture(CollectionStatus.ARCHIVED, previous);
      await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('previously published archived');
      expect(prisma.contentSubmission.findFirst).not.toHaveBeenCalled();
      expect(prisma.collection.update).not.toHaveBeenCalled();
    });
  it('round-trips the same independently approved published design with unchanged media', async () => {
    const { service, prisma, getRow, notifications } = fixture(CollectionStatus.PUBLISHED);
    await expect(service.moderate(id, { action: 'UNPUBLISH' }, actor, req)).resolves.toMatchObject({ status: CollectionStatus.ARCHIVED });
    expect(getRow().archivedFromStatus).toBe(CollectionStatus.PUBLISHED);
    const audit = prisma.adminAuditLog.create.mock.calls[0][0].data;
    expect(audit.previousState.draftVersion).toBe(1);
    prisma.adminAuditLog.findFirst.mockResolvedValue(audit);
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).resolves.toMatchObject({ status: CollectionStatus.PUBLISHED });
    expect(getRow().archivedFromStatus).toBeNull();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.contentSubmission.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { entityType: ContentEntityType.DESIGN, OR: [{ legacyCollectionId: id }, { designId: id }] },
    }));
    expect(prisma.adminAuditLog.create).toHaveBeenCalledTimes(2);
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });
  it('holds a changed archived draft version even when legacy review fields match', async () => {
    const { service, prisma, changeRow } = fixture(CollectionStatus.ARCHIVED, CollectionStatus.PUBLISHED);
    prisma.adminAuditLog.findFirst.mockResolvedValue({ newState: { action: 'UNPUBLISH' }, previousState: { draftVersion: 1 } });
    changeRow({ draftVersion: 2 });
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('changed after it was unpublished');
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it('keeps an archived design held when the reviewer fingerprint is missing or changed', async () => {
    const { service, prisma, changeRow } = fixture(CollectionStatus.ARCHIVED, CollectionStatus.PUBLISHED);
    prisma.contentSubmission.findFirst.mockResolvedValueOnce(null);
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('approval cannot be verified');
    changeRow({ description: 'changed since review' });
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('changed after approval');
    expect(prisma.collection.update).not.toHaveBeenCalled();
    expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
  });
  it('does not restore a design with current media no longer approved, even if the old fingerprint matches', async () => {
    const { service, prisma } = fixture(CollectionStatus.ARCHIVED, CollectionStatus.PUBLISHED);
    prisma.collectionMedia.count.mockResolvedValue(1);
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('media approval cannot be verified');
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it('rejects a later unresolved review or a rejected required current media file', async () => {
    const { service, prisma, approval } = fixture(CollectionStatus.ARCHIVED, CollectionStatus.PUBLISHED);
    prisma.contentSubmission.findFirst.mockResolvedValueOnce({ ...approval, status: ContentSubmissionStatus.IN_REVIEW });
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('approval cannot be verified');
    prisma.collectionMedia.findMany.mockResolvedValueOnce(media).mockResolvedValueOnce(media.map((m,i) => i === 0 ? {...m,reviewStatus:ContentMediaReviewStatus.REJECTED}:m));
    await expect(service.moderate(id, { action: 'REPUBLISH' }, actor, req)).rejects.toThrow('rejected or removed');
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
});


describe('moderation audits follow locked transition order', () => {
  it('keeps each audit strictly after the prior locked moderation even with an earlier clock', async () => {
    const {service,prisma}=fixture(CollectionStatus.PUBLISHED);
    const fixed=Date.parse('2026-12-26T12:00:00Z');
    const clock=jest.spyOn(Date,'now').mockReturnValue(fixed);
    try {
      const prior={newState:{action:'REPUBLISH'},createdAt:new Date(fixed+100)};
      prisma.adminAuditLog.findFirst.mockResolvedValue(prior);
      await service.moderate(id,{action:'UNPUBLISH'},actor,req);
      const first=prisma.adminAuditLog.create.mock.calls[0][0].data;
      expect(first.createdAt.getTime()).toBe(prior.createdAt.getTime()+1);
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.adminAuditLog.findFirst.mock.invocationCallOrder[0]);
      prisma.adminAuditLog.findFirst.mockResolvedValue(first);
      await service.moderate(id,{action:'REPUBLISH'},actor,req);
      const second=prisma.adminAuditLog.create.mock.calls[1][0].data;
      expect(second.createdAt.getTime()).toBe(first.createdAt.getTime()+1);
      expect(prisma.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(prisma.adminAuditLog.findFirst.mock.invocationCallOrder[1]);
    } finally { clock.mockRestore(); }
  });
});
