import { reconcileDesignMediaManifest } from './design-media-manifest';

describe('atomic Design media manifest', () => {
  const current = { id: 'design', ownerId: 'owner', status: 'CHANGES_REQUESTED' };
  const ids = ['front','back','left','right'];
  const rows = ids.map(id => ({ id }));
  const tx = {
    collectionMedia: {
      findMany: jest.fn().mockResolvedValue(rows),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 4 }),
      create: jest.fn().mockResolvedValue({}),
    },
    brand: { findUnique: jest.fn().mockResolvedValue({ id: 'brand' }) },
  };
  const integrity = { normalizeViewSlot: (s: string) => s, mediaPurposeForSlot: () => 'PRODUCT' };
  const items = ids.map((id, i) => ({ mediaId: id, viewSlot: ['FRONT','BACK','LEFT','RIGHT'][i] })) as any;
  const uploaded = [{ uploadId: 'detail-upload', file: { id: 'detail-file', fileType: 'POST_IMAGE' as any } }];
  beforeEach(() => jest.clearAllMocks());
  it('keeps all four originals and adds DETAIL before review', async () => {
    const cover = await reconcileDesignMediaManifest(tx as any, current, 'owner', uploaded,
      { baseMediaIds: ids, items: [...items, { uploadId: 'detail-upload', viewSlot: 'DETAIL' }] }, 0, integrity);
    expect(cover).toBe('front');
    expect(tx.collectionMedia.deleteMany).toHaveBeenCalledWith({ where: { collectionId: 'design', id: { notIn: ids } } });
    expect(tx.collectionMedia.create).toHaveBeenCalledWith({ data: expect.objectContaining({ fileUploadId: 'detail-file', viewSlot: 'DETAIL', orderIndex: 4 }) });
  });
  it('refuses stale originals, foreign upload and published changes before touching media', async () => {
    await expect(reconcileDesignMediaManifest(tx as any, current, 'owner', [], { baseMediaIds: ['other'], items }, 0, integrity)).rejects.toThrow();
    await expect(reconcileDesignMediaManifest(tx as any, current, 'owner', [], { baseMediaIds: ids, items: [...items, { uploadId: 'foreign', viewSlot: 'DETAIL' }] }, 0, integrity)).rejects.toThrow();
    await expect(reconcileDesignMediaManifest(tx as any, { ...current, status: 'PUBLISHED' }, 'owner', [], { baseMediaIds: ids, items }, 0, integrity)).rejects.toThrow();
    expect(tx.collectionMedia.deleteMany).not.toHaveBeenCalled();
  });
  it('supports replacement and order/cover changes only after upload exists', async () => {
    const next = [{ uploadId: 'detail-upload', viewSlot: 'FRONT' }, ...items.slice(1)];
    const cover = await reconcileDesignMediaManifest(tx as any, current, 'owner', uploaded, { baseMediaIds: ids, items: next }, 1, integrity);
    expect(cover).toBe('back');
    expect(tx.collectionMedia.deleteMany).toHaveBeenCalledWith({ where: { collectionId: 'design', id: { notIn: ids.slice(1) } } });
  });
});
