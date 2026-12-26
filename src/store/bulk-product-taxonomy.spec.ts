import { CategoriesService } from '../categories/categories.service';
import { StoreService } from './store.service';
import type { BulkProductTaxonomy } from '../collections/bulk-import-query';

describe('operation-local bulk product taxonomy', () => {
  const snapshot = (): BulkProductTaxonomy => ({
    requestedCategoryId: 'category',
    requestedCategoryTypeId: 'type',
    collectionId: 'collection',
    ownerId: 'owner',
    deletedAt: null,
    categoryId: 'category',
    categoryActive: true,
    categoryTypeId: 'type',
    categoryTypeActive: true,
    categoryTypeParentId: 'category',
  });
  const service: any = new StoreService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );

  it('validates joined taxonomy without reloading any delegates', async () => {
    await expect(
      service.assertProductTaxonomy({}, 'category', 'type', snapshot()),
    ).resolves.toBeUndefined();
  });

  const failures: Array<[Partial<BulkProductTaxonomy>, string]> = [
    [{ categoryId: null }, 'Category not found'],
    [{ categoryActive: false }, 'Category is not active'],
    [{ categoryTypeId: null }, 'Sub-category not found'],
    [{ categoryTypeActive: false }, 'Sub-category is not active'],
    [{ categoryTypeParentId: 'other' }, 'Sub-category does not belong'],
  ];
  it.each(failures)(
    'keeps canonical category errors for %p',
    async (patch, message) => {
      await expect(
        service.assertProductTaxonomy({}, 'category', 'type', {
          ...snapshot(),
          ...patch,
        }),
      ).rejects.toThrow(message);
    },
  );

  it('refuses accidentally reusing a snapshot for a different mutation', async () => {
    await expect(
      service.assertProductTaxonomy({}, 'other', 'type', snapshot()),
    ).rejects.toThrow('does not match this mutation');
  });

  it('does not let snapshot reuse bypass any of the remaining publish-readiness checks', async () => {
    const input = {
      name: 'Casual dress',
      description: 'Cotton',
      categoryId: 'category',
      categoryTypeId: 'type',
      gender: 'FEMALE',
      tags: ['casual'],
      price: 1000,
      images: ['front', 'left', 'right', 'back'],
      thumbnail: 'front',
      variants: [{ size: 'M', stock: 1 }],
      totalStock: 1,
      trackInventory: true,
    };
    await expect(
      service.assertProductPublishReady({}, input, snapshot()),
    ).resolves.toBeUndefined();
    for (const sizeLabels of [['M', 'L'], ['XXS', 'XS', 'S', 'M', 'L']]) {
      await expect(service.assertProductPublishReady({}, {
        ...input, variants: sizeLabels.map(size => ({ size, stock: 1 })), totalStock: sizeLabels.length,
      }, snapshot())).resolves.toBeUndefined();
    }
    const invalid: Array<[Partial<typeof input>, string]> = [
      [{ images: ['front'] }, 'Upload at least'],
      [{ variants: [] }, 'At least one size variant'],
      [{ variants: [{ size: '', stock: 1 }] }, 'supported size'],
      [{ variants: [{ size: 'unsupported', stock: 1 }] }, 'supported size'],
      [{ variants: [{ size: 'M', stock: 1 }, { size: 'm', stock: 1 }] }, 'Duplicate variant'],
      [{ variants: [{ size: 'M', stock: -1 }] }, 'Stock must be a nonnegative whole number'],
      [{ variants: [{ size: 'M', stock: 0.5 }] }, 'Stock must be a nonnegative whole number'],
      [{ price: 0 }, 'Price must be greater'],
      [{ tags: [] }, 'Add at least one hashtag'],
      [{ totalStock: 0 }, 'must have stock'],
      [{ thumbnail: 'other' }, 'one of the uploaded'],
    ];
    await expect(service.assertProductPublishReady({}, {
      ...input, variants: [{ size: 'M', stock: 1, price: -1 }],
    }, snapshot())).rejects.toThrow('Amount exceeds');
    // Optional price and SKU inherit the existing product price and tuple model;
    // a zero-stock custom-order product is not force-unpublished by this rule.
    await expect(service.assertProductPublishReady({}, {
      ...input, variants: [{ size: 'M', stock: 0 }], totalStock: 0, customOrderEnabled: true,
    }, snapshot())).resolves.toBeUndefined();
    for (const [patch, message] of invalid)
      await expect(
        service.assertProductPublishReady(
          {},
          { ...input, ...patch },
          snapshot(),
        ),
      ).rejects.toThrow(message);
  });
});

describe('transactional product style details', () => {
  it('validates and writes on the supplied transaction without opening a separate one', async () => {
    const id = '6b24da11-198b-45c5-9dd6-ab67d11f6f3a';
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(undefined),
      filterValue: { findMany: jest.fn().mockResolvedValue([{
        id, isActive: true, dimension: { isActive: true, appliesTo: ['PRODUCT'] },
      }]) },
      entityFilter: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }), createMany: jest.fn() },
    };
    const openTransaction = jest.fn();
    const service = Object.assign(Object.create(CategoriesService.prototype), {
      prisma: { $transaction: openTransaction },
    });
    await expect(service.setEntityFilters('PRODUCT', 'product', [id], tx)).resolves.toEqual([id]);
    expect(openTransaction).not.toHaveBeenCalled();
    expect(tx.entityFilter.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ productId: 'product', filterValueId: id })],
    });
  });
});
