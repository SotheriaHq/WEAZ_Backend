import { FileUpload, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DESIGN_MAX_MEDIA_COUNT, DesignMediaManifestDto } from './dto/create-collection.dto';
import { assertMediaAdditionAllowed } from '../content-integrity/published-media-policy';

type NewMedia = { uploadId: string; file: Pick<FileUpload, 'id' | 'fileType'> };
type Integrity = { normalizeViewSlot(value: any, index: number): any; mediaPurposeForSlot(slot: any): any };

export async function reconcileDesignMediaManifest(
  tx: Prisma.TransactionClient, current: { id: string; ownerId: string; status: string },
  userId: string, uploaded: NewMedia[], manifest: DesignMediaManifestDto,
  coverIndex: number | undefined, integrity?: Integrity,
): Promise<string | null> {
  assertMediaAdditionAllowed(current.status);
  if (!integrity) throw new Error('Content integrity service unavailable');
  const [existing, brand] = await Promise.all([
    tx.collectionMedia.findMany({ where: { collectionId: current.id }, orderBy: { orderIndex: 'asc' } }),
    tx.brand.findUnique({ where: { ownerId: current.ownerId }, select: { id: true } }),
  ]);
  if (existing.map(row => row.id).join('|') !== manifest.baseMediaIds.join('|')) {
    throw new ConflictException('Design media changed. Reopen the editor before retrying.');
  }
  const byId = new Map(existing.map(row => [row.id, row]));
  const byUpload = new Map(uploaded.map(row => [row.uploadId, row.file]));
  const used = new Set<string>();
  const usedSlots = new Set<string>();
  const retained = new Set<string>();
  if (manifest.items.length > DESIGN_MAX_MEDIA_COUNT || !Number.isInteger(coverIndex) && coverIndex !== undefined ||
      coverIndex !== undefined && (coverIndex < 0 || coverIndex >= manifest.items.length)) {
    throw new BadRequestException('Invalid media manifest or cover');
  }
  const plan = manifest.items.map((item, index) => {
    const ref = item.mediaId ?? item.uploadId;
    if (!ref || Boolean(item.mediaId) === Boolean(item.uploadId) || used.has(ref)) {
      throw new BadRequestException('Invalid or duplicate media reference');
    }
    used.add(ref);
    const saved = item.mediaId ? byId.get(item.mediaId) : undefined;
    const file = item.uploadId ? byUpload.get(item.uploadId) : undefined;
    if (!saved && !file) throw new BadRequestException('Manifest media does not belong to design');
    if (saved) retained.add(saved.id);
    const slot = integrity.normalizeViewSlot(item.viewSlot, index);
    if (usedSlots.has(slot)) throw new BadRequestException('Duplicate normalized media slot');
    usedSlots.add(slot);
    return { saved, file, index, slot, purpose: integrity.mediaPurposeForSlot(slot), id: saved?.id ?? randomUUID() };
  });
  if (uploaded.some(entry => !used.has(entry.uploadId))) throw new BadRequestException('Unused uploaded media');
  await tx.collectionMedia.deleteMany({ where: { collectionId: current.id, id: { notIn: [...retained] } } });
  if (retained.size) await tx.collectionMedia.updateMany({ where: { collectionId: current.id, id: { in: [...retained] } }, data: { viewSlot: null } });
  for (const row of plan) {
    const data = { orderIndex: row.index, viewSlot: row.slot, mediaPurpose: row.purpose };
    if (row.saved) {
      await tx.collectionMedia.update({ where: { id: row.id }, data });
    } else {
      await tx.collectionMedia.create({ data: {
        ...data, id: row.id, collectionId: current.id, fileUploadId: row.file!.id,
        mediaType: row.file!.fileType, reviewStatus: 'APPROVED', createdById: userId, brandId: brand?.id,
      } });
    }
  }
  return plan[coverIndex ?? 0]?.id ?? null;
}
