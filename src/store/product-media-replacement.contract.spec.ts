import { CollectionStatus } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { StoreService } from './store.service';
import { BRAND_PERMISSIONS } from '../brands/permissions/brand-permissions';

// Synthetic acceptance shape: six unique media roles and a selected cover.
// Replacement is one exact, conditional command, not DELETE then upload.
const actor = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const brandId = '33333333-3333-4333-8333-333333333333';
const oldFileId = '44444444-4444-4444-8444-444444444444';
const newFileId = '55555555-5555-4555-8555-555555555555';
const oldUrl = 'https://media.example.invalid/old-cover.jpg';
const newUrl = 'https://media.example.invalid/new-cover.jpg';
const slots = ['FRONT', 'BACK', 'LEFT_SIDE', 'RIGHT_SIDE', 'DETAIL', 'FABRIC_DETAIL'];
// Synthetic bytes used only behind the mocked upload boundary. A controller fixture
// must use valid distinct images and hash the actual validated multipart bytes.
const file = {
  originalname: 'replacement.jpg', mimetype: 'image/jpeg',
  buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), size: 4,
} as Express.Multer.File;
const staged = { mimeType: 'image/jpeg', size: file.size, processingLeaseToken: null, id: newFileId, userId: actor, s3Url: newUrl, processingStatus: 'READY', fileType: 'POST_IMAGE' };
const oldUploader = '77777777-7777-4777-8777-777777777777';

function fixture() {
  const initial = {
    id: productId,
    brandId,
    publicationStatus: CollectionStatus.DRAFT,
    images: [
      'https://media.example.invalid/front.jpg', oldUrl,
      'https://media.example.invalid/left.jpg', 'https://media.example.invalid/right.jpg',
      'https://media.example.invalid/detail.jpg', 'https://media.example.invalid/fabric.jpg',
    ],
    thumbnail: oldUrl,
  };
  const fileIds = [
    '60111111-1111-4111-8111-111111111111', oldFileId,
    '60222222-2222-4222-8222-222222222222', '60333333-3333-4333-8333-333333333333',
    '60444444-4444-4444-8444-444444444444', '60555555-5555-4555-8555-555555555555',
  ];
  const rows = slots.map((viewSlot, orderIndex) => ({
    id: `88888888-8888-4888-8888-${String(orderIndex).padStart(12, '0')}`, productId, brandId, fileUploadId: fileIds[orderIndex],
    viewSlot, orderIndex, mediaPurpose: orderIndex < 4 ? 'REQUIRED_VIEW' : 'OPTIONAL_VIEW', reviewStatus: 'APPROVED',
    file: { id: fileIds[orderIndex], userId: orderIndex === 1 ? oldUploader : actor, s3Url: initial.images[orderIndex], processingStatus: 'READY', fileType: 'POST_IMAGE' },
  }));
  const product = {
    findFirst: jest.fn().mockResolvedValue(initial),
    findUnique: jest.fn().mockResolvedValue(initial),
    findUniqueOrThrow: jest.fn().mockResolvedValue(initial),
    update: jest.fn().mockResolvedValue({}),
  };
  const productMedia = {
    findMany: jest.fn().mockResolvedValue(rows),
    findFirst: jest.fn().mockImplementation(({ where }) =>
      Promise.resolve(rows.find(row => (!where.fileUploadId || row.fileUploadId === where.fileUploadId)
        && (!where.viewSlot || row.viewSlot === where.viewSlot)) ?? null)),
    create: jest.fn().mockResolvedValue({}),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    delete: jest.fn().mockResolvedValue({}),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: productId }]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    product,
    productMedia,
    fileUpload: {
      findFirst: jest.fn().mockImplementation(({ where }) => Promise.resolve(
        where.id === newFileId ? staged : rows.find(row => row.fileUploadId === where.id)?.file ?? null,
      )),
      findUnique: jest.fn().mockImplementation(({ where }) => Promise.resolve(
        where.id === newFileId ? staged : rows.find(row => row.fileUploadId === where.id)?.file ?? null,
      )),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = { ...tx, $transaction: jest.fn(async work => work(tx)) };
  const uploadFile = jest.fn().mockResolvedValue({ id: newFileId, url: newUrl });
  const assertBrandOwnsProduct = jest.fn().mockResolvedValue(initial);
  const service = Object.assign(Object.create(StoreService.prototype), {
    prisma, assertBrandOwnsProduct, uploadService: { uploadFile }, maxProductMediaCount: 6,
    contentIntegrity: {
      normalizeViewSlot: jest.fn().mockImplementation((slot: string) => slot),
      mediaPurposeForSlot: jest.fn().mockReturnValue('REQUIRED_VIEW'),
    },
  }) as StoreService;
  // Proposed optional expected old file identity. Keep the existing upload
  // signature compatible for ordinary additions; no separate DELETE command.
  const replace = (expectedOldFileId: string = oldFileId, isPrimary = true, slot = 'BACK') =>
    (service.uploadProductMedia as (...args: any[]) => Promise<unknown>)(
      actor, productId, file, isPrimary, slot, expectedOldFileId,
    );
  return { initial, rows, tx, prisma, uploadFile, assertBrandOwnsProduct, replace };
}

describe('draft product occupied-slot replacement contract', () => {
  it('replaces the exact BACK cover at the six-media cap without a seventh image or changing order', async () => {
    const f = fixture();
    await expect(f.replace()).resolves.toMatchObject({ id: newFileId, url: newUrl });
    expect(f.uploadFile).toHaveBeenCalledTimes(1);
    expect(f.tx.product.update).toHaveBeenCalledWith({
      where: { id: productId },
      data: { images: f.initial.images.map(url => url === oldUrl ? newUrl : url), thumbnail: newUrl },
    });
    // The intended storage shape is an in-place structured compare-and-swap.
    expect(f.tx.productMedia.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: f.rows[1].id, productId, fileUploadId: oldFileId, viewSlot: 'BACK', orderIndex: 1 }),
      data: expect.objectContaining({ fileUploadId: newFileId }),
    });
    expect(f.tx.productMedia.create).not.toHaveBeenCalled();
    expect(f.tx.productMedia.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.productMedia.delete).not.toHaveBeenCalled();
    expect(f.assertBrandOwnsProduct.mock.calls.map(call => call[2]).filter(Boolean))
      .toContain(BRAND_PERMISSIONS.CATALOG_DELETE);
    expect(f.assertBrandOwnsProduct.mock.calls.some(call => call[2] === undefined || call[2] === BRAND_PERMISSIONS.CATALOG_WRITE)).toBe(true);
    // Authorization must be revalidated under the product lock. This provisional
    // fixture expects the same existing permission helper for both checks.
    expect(f.assertBrandOwnsProduct.mock.calls.filter(call => call[2] === BRAND_PERMISSIONS.CATALOG_DELETE).length).toBeGreaterThanOrEqual(2);
  });

  it('does not let isPrimary=true promote a non-cover replacement', async () => {
    const f = fixture();
    f.initial.thumbnail = f.initial.images[0];
    await expect(f.replace()).resolves.toMatchObject({ id: newFileId, url: newUrl });
    expect(f.tx.product.update).toHaveBeenCalledWith({
      where: { id: productId },
      data: { images: f.initial.images.map(url => url === oldUrl ? newUrl : url), thumbnail: f.initial.images[0] },
    });
  });

  it.each(['not-a-uuid', ''])('rejects malformed replacement identity %s before staging', async invalid => {
    const f = fixture();
    await expect(f.replace(invalid)).rejects.toThrow();
    expect(f.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a missing explicit slot for replacement before staging', async () => {
    const f = fixture();
    await expect(f.replace(oldFileId, true, '')).rejects.toThrow();
    expect(f.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a different slot from the expected identity before staging', async () => {
    const f = fixture();
    await expect(f.replace(oldFileId, true, 'FRONT')).rejects.toThrow();
    expect(f.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects published replacement before staging', async () => {
    const f = fixture();
    f.assertBrandOwnsProduct.mockResolvedValue({ ...f.initial, publicationStatus: CollectionStatus.PUBLISHED });
    await expect(f.replace()).rejects.toThrow();
    expect(f.uploadFile).not.toHaveBeenCalled();
  });

  it('rejects a valid but stale expected file identity before creating an upload', async () => {
    const f = fixture();
    await expect(f.replace('99999999-9999-4999-8999-999999999999')).rejects.toThrow();
    expect(f.uploadFile).not.toHaveBeenCalled();
    expect(f.tx.product.update).not.toHaveBeenCalled();
    expect(f.tx.productMedia.deleteMany).not.toHaveBeenCalled();
  });

  it('preserves the old cover, identities and storage references when staging the replacement fails', async () => {
    const f = fixture();
    f.uploadFile.mockRejectedValueOnce(Error('fixture upload failed'));
    await expect(f.replace()).rejects.toThrow('fixture upload failed');
    expect(f.tx.product.update).not.toHaveBeenCalled();
    expect(f.tx.productMedia.delete).not.toHaveBeenCalled();
    expect(f.tx.productMedia.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.fileUpload.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.$executeRaw).not.toHaveBeenCalled();
    expect(f.rows[1]).toMatchObject({ fileUploadId: oldFileId, viewSlot: 'BACK', orderIndex: 1 });
    expect(f.initial.thumbnail).toBe(oldUrl);
  });

  it('does not stage media when the actor lacks the existing catalog.delete authority', async () => {
    const f = fixture();
    f.assertBrandOwnsProduct.mockImplementation(async (...args) => {
      if (args[2] === BRAND_PERMISSIONS.CATALOG_DELETE) throw new ForbiddenException('fixture denied');
      return f.initial;
    });
    await expect(f.replace()).rejects.toThrow('fixture denied');
    expect(f.uploadFile).not.toHaveBeenCalled();
    expect(f.tx.product.update).not.toHaveBeenCalled();
  });
});

// Remaining contract cases require mocked repository interfaces or a real
// disposable database; see the PR acceptance matrix. These are not represented
// as passing tests and no runtime implementation is supplied by this draft.
