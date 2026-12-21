import { ConflictException } from '@nestjs/common';
import { CollectionStatus } from '@prisma/client';
import type { Request } from 'express';
import { AdminProductsService } from './admin-products.service';

jest.mock('../catalog-metadata.helper', () => ({
  emptyAdminCatalogFilterMetadata: () => ({}),
  loadAdminCatalogFilters: () => Promise.resolve(new Map()),
}));

const productId = '8e8eb87a-2f6d-4f3c-a68b-0ce37db78e63';
const req = { socket: {}, headers: {} } as unknown as Request;

function setup(status: CollectionStatus = CollectionStatus.PUBLISHED, extra: Record<string, unknown> = {}) {
  const events: string[] = [];
  const current = {
    id: productId, name: 'Product', isActive: false, publicationStatus: status,
    archivedAt: null, deletedAt: null, brand: { ownerId: 'owner' }, ...extra,
  };
  const tx = {
    $queryRaw: jest.fn(async () => { events.push('locked'); return [{ id: productId }]; }),
    product: {
      findUnique: jest.fn(async () => { events.push('read'); return current; }),
      update: jest.fn(async () => ({ ...current, isActive: true })),
    },
    adminAuditLog: { create: jest.fn() },
  };
  const db = {
    product: { findMany: jest.fn(async () => [current]) },
    $transaction: jest.fn((action) => action(tx)),
  };
  return { service: new AdminProductsService(db as any), db, tx, events };
}

describe('Admin Products publication boundaries', () => {
  it('excludes DRAFT in the inventory query and returns an explicit publication state', async () => {
    const { service, db } = setup(CollectionStatus.IN_REVIEW);
    const result = await service.list({ isActive: false, limit: 2, cursor: 'cursor' });
    expect(db.product.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { deletedAt: null, isActive: false, publicationStatus: { not: CollectionStatus.DRAFT } },
      select: expect.objectContaining({ publicationStatus: true, archivedAt: true }),
      take: 3,
    }));
    expect(result.items[0].publicationStatus).toBe(CollectionStatus.IN_REVIEW);
  });

  it.each([
    CollectionStatus.DRAFT,
    CollectionStatus.IN_REVIEW,
    CollectionStatus.CHANGES_REQUESTED,
    CollectionStatus.REJECTED,
  ])('blocks dedicated and legacy republish for %s without writing an audit', async (status) => {
    const { service, tx } = setup(status);
    await expect(service.moderate(productId, { action: 'REPUBLISH' }, 'admin', req))
      .rejects.toBeInstanceOf(ConflictException);
    await expect(service.moderate(productId, { isActive: true }, 'admin', req))
      .rejects.toBeInstanceOf(ConflictException);
    expect(tx.product.update).not.toHaveBeenCalled();
    expect(tx.adminAuditLog.create).not.toHaveBeenCalled();
  });

  it.each([{ archivedAt: new Date() }, { deletedAt: new Date() }, { isActive: true }])(
    'refuses a published product that is not eligible for restoration: %j',
    async (extra) => {
      const { service, tx } = setup(CollectionStatus.PUBLISHED, extra);
      await expect(service.moderate(productId, { action: 'REPUBLISH' }, 'admin', req))
        .rejects.toBeInstanceOf(ConflictException);
      expect(tx.product.update).not.toHaveBeenCalled();
    },
  );

  it('locks before reading current eligibility, then restores only active flag and audits', async () => {
    const { service, tx, events } = setup();
    const response = await service.moderate(productId, { isActive: true }, 'admin', req);
    expect(events).toEqual(['locked', 'read']);
    expect(tx.product.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: productId }, data: { isActive: true },
    }));
    expect(tx.adminAuditLog.create).toHaveBeenCalledTimes(1);
    expect(response).toEqual(expect.objectContaining({ isActive: true, publicationStatus: CollectionStatus.PUBLISHED }));
  });
});
