import { ForbiddenException } from '@nestjs/common';
import { CollectionStatus, ContentSubmissionStatus } from '@prisma/client';
import { StoreService } from './store.service';
import { isEligibleProduct } from '../market/eligibility/market-eligibility';

const day = 86400000;
const ago = (days: number) => new Date(Date.now() - days * day);

function setup(patch: Record<string, unknown> = {}) {
  let row: any = {
    id: 'product-1', brandId: 'brand-1', brand: { ownerId: 'owner-1', name: 'Test brand' },
    name: 'Synthetic fabric', description: 'Original test description',
    tags: ['cotton'], price: 5000, totalStock: 3, images: ['https://example.test/cotton.jpg'],
    thumbnail: 'https://example.test/cotton.jpg', variants: [{ id: 'variant-1', size: 'M', stock: 3 }],
    collections: [{ collectionId: 'collection-1', orderIndex: 1 }],
    createdAt: ago(120), updatedAt: ago(2), firstPublishedAt: ago(119), publishNotifiedAt: ago(119),
    publicationStatus: CollectionStatus.PUBLISHED, isActive: false,
    archivedAt: ago(2), archiveExpiresAt: ago(-58), archiveLastReminder: null,
    deletedAt: null, publishAt: ago(119), ...patch,
  };
  const prisma: any = {
    $queryRaw: jest.fn(async (query) => {
      if (query.sql.includes('content-review-source-lock')) return [{ id: row.id }];
      if (query.sql.includes('wishlistUserIds')) return [{ collectionIds: ['collection-1'], collectionTitles: [], wishlistUserIds: [] }];
      return [{ ...row, brandOwnerId: row.brand.ownerId, brandName: row.brand.name }];
    }),
    product: {
      findFirst: jest.fn(async ({ where }) => where.archivedAt && !row.archivedAt ? null : row),
      update: jest.fn(async ({ data }) => row = { ...row, ...data, updatedAt: new Date() }),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    contentSubmission: { updateMany: jest.fn(async () => ({ count: 1 })) },
    adminAuditLog: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async work => work(prisma)),
  };
  const service: any = Object.assign(Object.create(StoreService.prototype), {
    prisma,
    attachProductMedia: jest.fn(async product => product),
    recalculateCollectionPriceRanges: jest.fn(async () => undefined),
  });
  return { service, prisma, get row() { return row; } };
}

describe('archive and restore product lifecycle', () => {
  it('archives a live product and restores the same content privately as Draft, no scheduled reactivation', async () => {
    const f = setup({ archivedAt: null, isActive: true });
    const original = f.row;
    await f.service.archiveProduct('owner-1', original.id);
    expect(f.row).toMatchObject({ publicationStatus: CollectionStatus.PUBLISHED, isActive: false });
    expect(f.row.archivedAt).toBeInstanceOf(Date);
    const restored = await f.service.unarchiveProduct('owner-1', original.id);
    expect(restored).toMatchObject({
      id: original.id, name: original.name, description: original.description,
      price: original.price, totalStock: original.totalStock, tags: original.tags,
      variants: original.variants, collections: original.collections, images: original.images,
      firstPublishedAt: original.firstPublishedAt, publishNotifiedAt: original.publishNotifiedAt,
      createdAt: original.createdAt,
      publicationStatus: CollectionStatus.DRAFT, isActive: false, archivedAt: null,
      archiveExpiresAt: null, archiveLastReminder: null, publishAt: null,
    });
    expect(isEligibleProduct(restored)).toBe(false);
    expect(f.prisma.product.update.mock.calls[1][0].data).toEqual({
      archivedAt: null, archiveExpiresAt: null, archiveLastReminder: null,
      isActive: false, publicationStatus: CollectionStatus.DRAFT, publishAt: null,
    });
    expect(f.prisma.$queryRaw.mock.calls.some(([query]) => query.sql.includes('content-review-source-lock'))).toBe(true);
    expect(f.prisma.contentSubmission.updateMany).toHaveBeenCalledWith({
      where: { productId: original.id, entityType: 'PRODUCT', status: ContentSubmissionStatus.IN_REVIEW },
      data: { status: ContentSubmissionStatus.CANCELLED },
    });
    await f.service.handleScheduledProductPublishNotifications();
    expect(f.prisma.product.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ publicationStatus: CollectionStatus.PUBLISHED, publishAt: { lte: expect.any(Date) } }),
    }));
    expect(f.row.isActive).toBe(false);
  });

  it.each([CollectionStatus.IN_REVIEW, CollectionStatus.DRAFT, CollectionStatus.PROCESSING, CollectionStatus.FAILED])(
    'returns ordinary %s archives to private draft and scopes withdrawal of open reviews', async status => {
      const f = setup({ publicationStatus: status, createdAt: ago(3), firstPublishedAt: null, publishNotifiedAt: null });
      await expect(f.service.unarchiveProduct('owner-1', f.row.id)).resolves.toMatchObject({ publicationStatus: CollectionStatus.DRAFT, isActive: false, publishAt: null });
      expect(f.prisma.contentSubmission.updateMany).toHaveBeenCalledTimes(1);
    },
  );

  it.each([CollectionStatus.CHANGES_REQUESTED, CollectionStatus.REJECTED, CollectionStatus.REMOVED])(
    'preserves restricted %s rather than making it a draft or deleting prior review evidence', async status => {
      const f = setup({ publicationStatus: status });
      await expect(f.service.unarchiveProduct('owner-1', f.row.id)).resolves.toMatchObject({ publicationStatus: status, isActive: false, publishAt: null });
      expect(isEligibleProduct(f.row)).toBe(false);
      expect(f.prisma.contentSubmission.updateMany).not.toHaveBeenCalled();
    },
  );

  it('preserves admin-unpublish locked inactive Published state, without staff information or auto-publication', async () => {
    const f = setup();
    f.prisma.adminAuditLog.findMany.mockResolvedValue([{ newState: { action: 'UNPUBLISH', isActive: false } }]);
    const restored = await f.service.unarchiveProduct('owner-1', f.row.id);
    expect(restored).toMatchObject({ publicationStatus: CollectionStatus.PUBLISHED, isActive: false, archivedAt: null, publishAt: null, moderationLocked: true });
    expect(isEligibleProduct(restored)).toBe(false);
    expect(f.prisma.contentSubmission.updateMany).not.toHaveBeenCalled();
    expect(f.prisma.adminAuditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { action: 'ADMIN_PRODUCT_MODERATE', targetType: 'Product', targetId: f.row.id } }));
  });

  it('honors a newer explicit admin republish decision rather than an older unpublish log', async () => {
    const f = setup();
    f.prisma.adminAuditLog.findMany.mockResolvedValue([{ newState: { action: 'REPUBLISH', isActive: true } }, { newState: { action: 'UNPUBLISH', isActive: false } }]);
    await expect(f.service.unarchiveProduct('owner-1', f.row.id)).resolves.toMatchObject({ publicationStatus: CollectionStatus.DRAFT, isActive: false, moderationLocked: false });
  });

  it('direct submit-for-review honors the existing admin unpublish lock before any publication', async () => {
    const f = setup({ archivedAt: null });
    f.prisma.adminAuditLog.findMany.mockResolvedValue([{ newState: { action: 'UNPUBLISH', isActive: false } }]);
    f.service.assertProductPublishReady = jest.fn();
    await expect(f.service.submitProductForReview('owner-1', f.row.id)).rejects.toThrow('only be republished by admin');
    expect(f.prisma.product.update).not.toHaveBeenCalled();
    expect(f.service.assertProductPublishReady).not.toHaveBeenCalled();
  });

  it('rejects restoration by a different owner before any mutation', async () => {
    const f = setup();
    await expect(f.service.unarchiveProduct('other-owner', f.row.id)).rejects.toBeInstanceOf(ForbiddenException);
    expect(f.prisma.product.update).not.toHaveBeenCalled();
    expect(f.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([null, ago(-1)])('preserves an expired never-published archive rather than silently losing it', async firstPublishedAt => {
    const f = setup({ firstPublishedAt, publishNotifiedAt: null });
    await expect(f.service.unarchiveProduct('owner-1', f.row.id)).rejects.toThrow('cannot be safely restored');
    expect(f.row.archivedAt).not.toBeNull();
    expect(f.prisma.product.update).not.toHaveBeenCalled();
    expect(f.prisma.contentSubmission.updateMany).not.toHaveBeenCalled();
  });

  it('rechecks that the archive still exists inside the row lock', async () => {
    const f = setup();
    f.prisma.product.findFirst.mockResolvedValueOnce(f.row).mockResolvedValueOnce(null);
    await expect(f.service.unarchiveProduct('owner-1', f.row.id)).rejects.toThrow('Product changed while restoring');
    expect(f.prisma.product.update).not.toHaveBeenCalled();
  });

  it('retains a restored old listing during the existing 90-day window without extending never-published drafts', () => {
    const f = setup();
    const where = f.service.expiredProductDraftWhere();
    const cutoff = where.createdAt.lt;
    expect(where).toEqual({
      publicationStatus: CollectionStatus.DRAFT, isActive: false, archivedAt: null, deletedAt: null,
      createdAt: { lt: cutoff },
      OR: [{ firstPublishedAt: null, publishNotifiedAt: null }, { updatedAt: { lt: cutoff } }],
    });
    expect(f.row.createdAt < cutoff).toBe(true);
    expect(f.row.updatedAt < cutoff).toBe(false);
    expect(f.row.firstPublishedAt).not.toBeNull();
  });
});
