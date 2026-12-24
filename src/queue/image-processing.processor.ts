import { Prisma, type FileUpload } from '@prisma/client';
import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import * as crypto from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { UploadService } from 'src/upload/upload.service';
import { MediaProcessingService } from 'src/media-processing/media-processing.service';
import type { TinyImagePreview } from 'src/media-processing/tiny-image-preview';
import {
  IMAGE_PROCESSING_QUEUE,
  IMAGE_PROCESS_SINGLE_JOB,
  IMAGE_PROCESS_BATCH_JOB,
  IMAGE_REPROCESS_JOB,
} from './queue.constants';
import type {
  ImageProcessBatchJob,
  ImageProcessSingleJob,
} from './image-processing.queue.service';

const IMAGE_PROCESSING_CONCURRENCY = Math.max(
  1,
  Number(process.env.IMAGE_PROCESSING_CONCURRENCY ?? 2) || 2,
);

@Processor(IMAGE_PROCESSING_QUEUE, {
  concurrency: IMAGE_PROCESSING_CONCURRENCY,
})
export class ImageProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(ImageProcessingProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly mediaProcessing: MediaProcessingService,
  ) {
    super();
  }

  async process(
    job: Job<ImageProcessSingleJob | ImageProcessBatchJob>,
  ): Promise<void> {
    if (
      job.name === IMAGE_PROCESS_SINGLE_JOB ||
      job.name === IMAGE_REPROCESS_JOB
    ) {
      const data = job.data as ImageProcessSingleJob;
      await this.processOne(
        data.fileId,
        Boolean(data.force),
        Boolean(data.newVersion),
      );
      return;
    }

    if (job.name === IMAGE_PROCESS_BATCH_JOB) {
      const data = job.data as ImageProcessBatchJob;
      const failures: unknown[] = [];
      for (const fileId of data.fileIds || []) {
        try {
          await this.processOne(fileId, Boolean(data.force), Boolean(data.newVersion));
        } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'Some legacy batch images failed; retained for retry');
    }
  }

  private async processOne(fileId: string, force: boolean, newVersion = false): Promise<void> {
    const token = crypto.randomUUID();
    const claim = await this.prisma.fileUpload.updateMany({
      where: {
        id: fileId,
        ...(!force && !newVersion ? { processingStatus: { not: 'READY' as const } } : {}),
        OR: [{ processingLeaseUntil: null }, { processingLeaseUntil: { lte: new Date() } }],
      },
      data: { processingLeaseToken: token, processingLeaseUntil: new Date(Date.now() + 10 * 60_000) },
    });
    if (!claim.count) return;
    let renewal: Promise<void> | undefined;
    let lostLease = false;
    const heartbeat = setInterval(() => {
      if (renewal) return;
      renewal = this.prisma.fileUpload.updateMany({
        where: { id: fileId, processingLeaseToken: token },
        data: { processingLeaseUntil: new Date(Date.now() + 10 * 60_000) },
      }).then((result) => { if (!result.count) lostLease = true; })
        .catch(() => { lostLease = true; })
        .finally(() => { renewal = undefined; });
    }, 30_000);
    heartbeat.unref();
    try {
      const file = await this.prisma.fileUpload.findUnique({ where: { id: fileId } });
      if (file?.processingLeaseToken === token) {
        await this.processOwnedFile(file, token, force, newVersion, () => lostLease);
      }
    } finally {
      clearInterval(heartbeat);
      await renewal;
      await this.prisma.fileUpload.updateMany({
        where: { id: fileId, processingLeaseToken: token },
        data: { processingLeaseToken: null, processingLeaseUntil: null },
      });
    }
  }

  private async processOwnedFile(file: FileUpload, token: string, force: boolean, newVersion: boolean, lostLease: () => boolean): Promise<void> {
    const fileId = file.id;
    if (!this.mediaProcessing.isSupportedImageMime(file.mimeType)) {
      await this.prisma.fileUpload.updateMany({
        where: { id: fileId, processingLeaseToken: token },
        data: { processingStatus: 'READY', processingError: null },
      });
      return;
    }
    const reencode = file.processingStatus === 'READY' && Boolean(file.lastProcessedAt) && (force || newVersion);
    const uploadedKeys: string[] = [];
    let published = false;
    try {
      const originalBuffer = await this.uploadService.getObjectBufferByKey(file.s3Key);
      const probe = await this.mediaProcessing.probeImage(originalBuffer);
      const variants = this.mediaProcessing.generateVariantsIter(originalBuffer, { mimeType: file.mimeType });
      const nextVersion = file.assetVersion + (reencode ? 1 : 0);
      const encoded: Prisma.FileVariantUncheckedCreateInput[] = [];
      let preview: TinyImagePreview | null = null;
      let previewAttempted = false;
      for await (const variant of variants) {
        if (lostLease()) throw new Error('Image processing lease lost');
        if (!previewAttempted && file.fileType === 'POST_IMAGE' && !probe.hasAlpha &&
            !probe.isAnimated && variant.kind === 'THUMB') {
          previewAttempted = true;
          try {
            preview = await this.mediaProcessing.buildTinyImagePreview(variant.buffer);
          } catch {
            // Optional placeholder must never make an otherwise valid upload fail.
          }
        }
        const baseKey = this.uploadService.buildVariantS3Key({ variantKind: variant.kind, fileId, assetVersion: nextVersion, ext: variant.ext });
        const key = baseKey.replace(/\/([^/]+)$/, `/${token}/$1`);
        await this.prisma.storageObjectDeletion.createMany({ data: [{ s3Key: key,
          processingFileId: fileId, processingLeaseToken: token,
          nextAttemptAt: new Date(Date.now() + 86_400_000),
        }], skipDuplicates: true });
        const uploaded = await this.uploadService.putObjectBuffer({ key, body: variant.buffer, contentType: variant.mimeType });
        uploadedKeys.push(key);
        encoded.push({
          id: crypto.randomUUID(), fileUploadId: fileId, variantKind: variant.kind as any,
          format: variant.format as any, width: variant.width, height: variant.height,
          sizeBytes: variant.buffer.length, quality: variant.quality, s3Key: key, s3Url: uploaded.url,
          assetVersion: nextVersion,
        });
      }
      if (lostLease()) throw new Error('Image processing lease lost');
      published = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "_id" FROM "FileUpload" WHERE "_id"=${fileId}::uuid FOR UPDATE`;
        const owned = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "_id" AS id FROM "FileUpload" WHERE "_id"=${fileId}::uuid
          AND "processingLeaseToken"=${token}::uuid AND "processingLeaseUntil">(clock_timestamp() AT TIME ZONE 'UTC')
          AND "assetVersion"=${file.assetVersion}
        `;
        if (!owned.length) return false;
        for (const variant of encoded) {
          await tx.fileVariant.upsert({
            where: { fileUploadId_variantKind_format_assetVersion: {
              fileUploadId: fileId, variantKind: variant.variantKind, format: variant.format, assetVersion: nextVersion,
            } },
            create: variant,
            update: { width: variant.width, height: variant.height, sizeBytes: variant.sizeBytes, quality: variant.quality, s3Key: variant.s3Key, s3Url: variant.s3Url },
          });
        }
        await tx.fileUpload.update({
          where: { id: fileId },
          data: {
            processingStatus: 'READY', processingError: null, width: probe.width, height: probe.height,
            hasAlpha: probe.hasAlpha, isAnimated: probe.isAnimated, orientation: probe.orientation,
            colorSpace: probe.colorSpace, lastProcessedAt: new Date(), assetVersion: nextVersion,
            processingLeaseToken: null, processingLeaseUntil: null,
          },
        });
        if (preview) {
          await tx.fileImagePreview.upsert({
            where: { fileUploadId: fileId },
            create: { fileUploadId: fileId, assetVersion: nextVersion, ...preview },
            update: { assetVersion: nextVersion, ...preview },
          });
        } else if (file.fileType === 'POST_IMAGE') {
          await tx.fileImagePreview.deleteMany({ where: { fileUploadId: fileId } });
        }
        if (reencode) {
          await tx.$executeRaw`
            INSERT INTO "StorageObjectDeletion" ("s3Key", "nextAttemptAt")
            SELECT "s3Key", (clock_timestamp() AT TIME ZONE 'UTC') + INTERVAL '8 days' FROM "FileVariant"
            WHERE "fileUploadId"=${fileId}::uuid AND "assetVersion" < ${nextVersion}
            ON CONFLICT ("s3Key") DO NOTHING
          `;
          await tx.fileVariant.deleteMany({ where: { fileUploadId: fileId, assetVersion: { lt: nextVersion } } });
        }
        if (uploadedKeys.length) await tx.storageObjectDeletion.deleteMany({
          where: { s3Key: { in: uploadedKeys }, processingLeaseToken: token },
        });
        return true;
      });
      if (!published) throw new Error('Image processing publish lease expired');
    } catch (error) {
      if (reencode) {
        this.logger.warn(`Image re-encode skipped for ${fileId}; current version kept: ${String(error)}`);
        throw error;
      }
      await this.prisma.fileUpload.updateMany({
        where: { id: fileId, processingLeaseToken: token },
        data: { processingStatus: 'FAILED', processingError: String(error) },
      });
      throw error;
    }
  }
}
