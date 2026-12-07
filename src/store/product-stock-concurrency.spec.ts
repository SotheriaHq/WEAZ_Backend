import { ConflictException } from '@nestjs/common';
import { lockProductInventory, productStockVersion, replaceProductVariants } from './product-stock-concurrency';

describe('inventory edits preserve checkout reservations', () => {
  const product = { totalStock: 2, variants: [{ id: 'variant', size: 'M', color: 'red', stock: 2 }] };
  it('rejects an editor snapshot after a reservation changes stock', async () => {
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]), product: { findUnique: jest.fn().mockResolvedValue({ ...product, totalStock: 1 }) } };
    await expect(lockProductInventory(tx, 'product', productStockVersion(product))).rejects.toBeInstanceOf(ConflictException);
  });
  it('locks and accepts unchanged stock', async () => {
    const tx: any = { $queryRaw: jest.fn().mockResolvedValue([]), product: { findUnique: jest.fn().mockResolvedValue(product) } };
    await lockProductInventory(tx, 'product', productStockVersion(product));
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });
  it('updates an existing variant in place so reservation references survive', async () => {
    const tx: any = { productVariant: { findMany: jest.fn().mockResolvedValue(product.variants), update: jest.fn(), create: jest.fn(), deleteMany: jest.fn() } };
    await replaceProductVariants(tx, 'product', [{ size: 'M', color: 'red', stock: 4 }]);
    expect(tx.productVariant.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'variant' }, data: expect.objectContaining({ stock: 4 }) }));
    expect(tx.productVariant.deleteMany).not.toHaveBeenCalled();
    expect(tx.productVariant.create).not.toHaveBeenCalled();
  });
  it('refuses to delete a variant while its reservation can still be released', async () => {
    const tx: any = { productVariant: { findMany: jest.fn().mockResolvedValue(product.variants), deleteMany: jest.fn() }, inventoryReservation: { count: jest.fn().mockResolvedValue(1) } };
    await expect(replaceProductVariants(tx, 'product', [])).rejects.toBeInstanceOf(ConflictException);
    expect(tx.productVariant.deleteMany).not.toHaveBeenCalled();
  });
});
