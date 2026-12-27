import { CollectionStatus } from '@prisma/client';
import { CollectionsService } from './collections.service';

const id = '00000000-0000-4000-8000-000000000001';
const owner = 'owner';

function fixture() {
  const row = { id, ownerId: owner, domain: 'DESIGN', deletedAt: null, status: CollectionStatus.ARCHIVED as CollectionStatus,
    archivedFromStatus: CollectionStatus.PUBLISHED as CollectionStatus, visibility: 'PUBLIC', title: 'Synthetic', type: 'FEMALE', categoryId: 'category', categoryTypeId: 'type', tags: ['synthetic'], draftVersion: 1 };
  const prisma: any = {
    collection: { findUnique: jest.fn(async () => row), update: jest.fn(async () => row) },
    contentSubmission: { updateMany: jest.fn(async () => ({ count: 1 })) },
    adminAuditLog: { findMany: jest.fn(async () => []) },
    brand: { findUnique: jest.fn(async () => ({ id: 'brand' })) },
    $queryRaw: jest.fn(async () => [{ id }]),
    $transaction: jest.fn(async callback => callback(prisma)),
  };
  const integrity = { resolvePublicationDecision: jest.fn(async () => ({ publicationStatus: CollectionStatus.PUBLISHED, requiresPreReview: false })) };
  const service = new CollectionsService(prisma, {} as any, {} as any, {} as any, {} as any,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, integrity as any);
  jest.spyOn(service as any, 'assertOwner').mockResolvedValue(row);
  return { prisma, service, row, integrity };
}
const adminHold = [{ newState: { action: 'UNPUBLISH', status: 'ARCHIVED' } }];

describe('owner restore must honor design and legacy admin moderation aliases', () => {
  it('does not restore an admin-unpublished design, checking both aliases inside the row lock', async () => {
    const { service, prisma } = fixture();
    prisma.adminAuditLog.findMany.mockResolvedValue(adminHold);
    await expect(service.unarchiveCollection(id, owner, 'design')).rejects.toThrow('unpublished by admin');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.adminAuditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: 'ADMIN_COLLECTION_MODERATE', targetType: { in: ['Collection', 'Design'] }, targetId: id },
    }));
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it('retains ordinary owner draft archive restoration when no admin moderation hold exists', async () => {
    const { service, prisma, row } = fixture();
    row.archivedFromStatus = CollectionStatus.DRAFT;
    await expect(service.unarchiveCollection(id, owner, 'design')).resolves.toEqual({ success: true, status: CollectionStatus.DRAFT });
    expect(prisma.collection.update).toHaveBeenCalledWith({
      where: { id }, data: { status: CollectionStatus.DRAFT, archivedFromStatus: null },
    });
  });
  it('blocks direct owner submit of an admin-held archive before evaluating auto-publish', async () => {
    const { service, prisma, integrity } = fixture();
    prisma.adminAuditLog.findMany.mockResolvedValue(adminHold);
    await expect(service.submitDesignForReview(id, owner)).rejects.toThrow('unpublished by admin');
    expect(integrity.resolvePublicationDecision).not.toHaveBeenCalled();
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it('rechecks a new moderation hold under the row lock before direct submit', async () => {
    const { service, prisma, integrity } = fixture();
    prisma.adminAuditLog.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(adminHold);
    await expect(service.submitDesignForReview(id, owner)).rejects.toThrow('unpublished by admin');
    expect(integrity.resolvePublicationDecision).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
});


describe('owner publication and withdrawal share the fresh moderation lock', () => {
  it('rejects stale withdrawal after independent review and admin archive', async () => {
    const { service, prisma, row } = fixture();
    prisma.collection.findUnique.mockResolvedValueOnce({ ...row, status: CollectionStatus.IN_REVIEW }).mockResolvedValueOnce(row);
    await expect(service.withdrawDesignFromReview(id, owner)).rejects.toThrow('This design changed');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.collection.update).not.toHaveBeenCalled();
    expect(prisma.contentSubmission.updateMany).not.toHaveBeenCalled();
  });
  it('withdraws a genuinely current in-review design and only cancels in-review submissions', async () => {
    const { service, prisma, row } = fixture();
    row.status = CollectionStatus.IN_REVIEW;
    await expect(service.withdrawDesignFromReview(id, owner)).resolves.toMatchObject({ publicationStatus: CollectionStatus.DRAFT });
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.collection.update.mock.invocationCallOrder[0]);
    expect(prisma.collection.update).toHaveBeenCalledWith({ where: { id }, data: { status: CollectionStatus.DRAFT } });
    expect(prisma.contentSubmission.updateMany).toHaveBeenCalledWith({ where: { OR: [{legacyCollectionId:id}, {designId:id}], entityType:'DESIGN', status:'IN_REVIEW' }, data:{status:'CANCELLED'} });
  });
  it('rejects a historical draft still held by admin before auto-publication', async () => {
    const { service, prisma, row, integrity } = fixture();
    row.status = CollectionStatus.DRAFT;
    prisma.adminAuditLog.findMany.mockResolvedValue(adminHold);
    await expect(service.submitDesignForReview(id, owner)).rejects.toThrow('unpublished by admin');
    expect(integrity.resolvePublicationDecision).not.toHaveBeenCalled();
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it.each([{}, {completions:[{fileId:'synthetic',s3Key:'synthetic'}]}])('rejects a held draft before finalize publication side effects (%j)', async extras => {
    const {service,prisma,row}=fixture();
    row.status=CollectionStatus.DRAFT;
    prisma.adminAuditLog.findMany.mockResolvedValue(adminHold);
    await expect(service.finalizeCollection(id,owner,{action:'publish',draftVersion:1,...extras} as any,'design')).rejects.toThrow('unpublished by admin');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
  it('rechecks a new admin hold under the metadata-only publish lock', async () => {
    const {service,prisma,row}=fixture();
    row.status=CollectionStatus.DRAFT;
    prisma.adminAuditLog.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce(adminHold);
    for(const method of ['assertDraftVersionUnchanged','enforceDraftSessionLock','assertActiveCategory','assertCategoryTypeMatchesCategory','assertStructuredFiltersForPublish','assertDesignCustomOrderPublishReady']) {
      jest.spyOn(service as any, method).mockResolvedValue(undefined);
    }
    await expect(service.finalizeCollection(id,owner,{action:'publish',draftVersion:1},'design')).rejects.toThrow('unpublished by admin');
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.collection.update).not.toHaveBeenCalled();
  });
});
