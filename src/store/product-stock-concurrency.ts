import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';

type StockVariant = { id?: string; size?: string | null; color?: string | null; stock: number; sku?: string | null; price?: unknown; colorHex?: string | null };
type StockSnapshot = { totalStock: number; variants?: StockVariant[] };
const keyOf = (v: StockVariant) => JSON.stringify([v.size ?? null, v.color ?? null]);
export const productStockVersion = (product: StockSnapshot): string => createHash('sha256').update(JSON.stringify([
  product.totalStock,
  (product.variants ?? []).map((v) => [v.id ?? null, keyOf(v), v.stock]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
])).digest('hex');

export async function lockProductInventory(tx: Prisma.TransactionClient, productId: string, expected: string): Promise<void> {
  await tx.$queryRaw`SELECT "_id" FROM "Product" WHERE "_id" = ${productId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT "_id" FROM "ProductVariant" WHERE "productId" = ${productId}::uuid ORDER BY "_id" FOR UPDATE`;
  const current = await tx.product.findUnique({ where: { id: productId }, include: { variants: true } });
  if (!current || productStockVersion(current) !== expected) throw new ConflictException({ code: 'PRODUCT_STOCK_CHANGED', message: 'Stock changed while you were editing. Reload the product before saving.' });
}

export async function replaceProductVariants(tx: Prisma.TransactionClient, productId: string, variants: StockVariant[]): Promise<void> {
  const current = await tx.productVariant.findMany({ where: { productId } });
  const byKey = new Map(current.map((v) => [keyOf(v), v]));
  const retained = new Set(variants.map(keyOf));
  const removed = current.filter((v) => !retained.has(keyOf(v))).map((v) => v.id);
  if (removed.length) {
    const reserved = await tx.inventoryReservation.count({ where: { productVariantId: { in: removed }, status: 'RESERVED' } });
    if (reserved) throw new ConflictException({ code: 'PRODUCT_VARIANT_RESERVED', message: 'A buyer is checking out this variant. Retry removing it after checkout finishes.' });
    await tx.productVariant.deleteMany({ where: { productId, id: { in: removed } } });
  }
  for (const variant of variants) {
    const existing = byKey.get(keyOf(variant));
    const data = { size: variant.size ?? null, color: variant.color ?? null, stock: variant.stock, sku: variant.sku ?? null, price: variant.price as Prisma.Decimal | null, colorHex: variant.colorHex ?? null };
    if (existing) await tx.productVariant.update({ where: { id: existing.id }, data });
    else await tx.productVariant.create({ data: { ...data, id: uuidv4(), productId } });
  }
}
