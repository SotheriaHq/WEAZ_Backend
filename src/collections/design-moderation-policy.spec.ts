import { CollectionStatus } from '@prisma/client';
import { CollectionsService } from './collections.service';

const id = '00000000-0000-4000-8000-000000000001';
const owner = 'owner';

function fixture() {
  const row = { id, ownerId: owner, domain: 'DESIGN', deletedAt: null, status: CollectionStatus.ARCHIVED,
    archivedFromStatus: CollectionStatus.PUBLISHED as CollectionStatus, visibility: 'PUBLIC', title: 'Synthetic', type: 'FEMALE', tags: ['synthetic'], draftVersion: 1 };
  const prisma: any = {
    collection: { findUnique: jest.fn(async () => row), update: jest.fn(async () => row) },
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
