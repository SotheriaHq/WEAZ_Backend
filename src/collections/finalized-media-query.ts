import { FileUpload, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DESIGN_MAX_MEDIA_COUNT } from './dto/create-collection.dto';
import { assertMediaAdditionAllowed } from '../content-integrity/published-media-policy';

type FinalizedMedia = {
  file: Pick<FileUpload, 'id' | 'fileType'>;
  orderIndex: number | null;
  viewSlot: unknown;
};

export async function attachFinalizedMedia(
  tx: Prisma.TransactionClient,
  collection: { id: string; ownerId: string },
  userId: string,
  entries: FinalizedMedia[],
  integrity?: {
    normalizeViewSlot(value: any, index: number): any;
    mediaPurposeForSlot(slot: any): any;
  },
) {
  if (!entries.length) return;
  const [locked] = await tx.$queryRaw<Array<{ id: string; status: string }>>(Prisma.sql`
    SELECT "_id" AS id, status FROM "Collection"
    WHERE "_id" = ${collection.id}::uuid AND "deletedAt" IS NULL FOR UPDATE
  `);
  if (!locked) throw new NotFoundException('Collection not found');
  assertMediaAdditionAllowed(locked.status);
  const [existing, brand] = await Promise.all([
    tx.collectionMedia.findMany({
      where: { collectionId: collection.id },
      select: { fileUploadId: true },
    }),
    tx.brand.findUnique({
      where: { ownerId: collection.ownerId },
      select: { id: true },
    }),
  ]);
  const attached = new Set(existing.map((entry) => entry.fileUploadId));
  const data: Prisma.CollectionMediaCreateManyInput[] = [];
  for (const [index, entry] of entries.entries()) {
    if (attached.has(entry.file.id)) continue;
    attached.add(entry.file.id);
    const orderIndex =
      typeof entry.orderIndex === 'number' ? entry.orderIndex : index;
    const viewSlot = integrity?.normalizeViewSlot(entry.viewSlot, orderIndex);
    data.push({
      id: randomUUID(),
      collectionId: collection.id,
      fileUploadId: entry.file.id,
      orderIndex,
      mediaType: entry.file.fileType,
      viewSlot,
      mediaPurpose: viewSlot
        ? integrity?.mediaPurposeForSlot(viewSlot)
        : undefined,
      reviewStatus: 'APPROVED',
      createdById: userId,
      brandId: brand?.id,
    });
  }
  if (!data.length) return;
  if (existing.length + data.length > DESIGN_MAX_MEDIA_COUNT) {
    throw new BadRequestException(
      `Maximum ${DESIGN_MAX_MEDIA_COUNT} files per design`,
    );
  }
  await tx.collectionMedia.createMany({ data });
}
