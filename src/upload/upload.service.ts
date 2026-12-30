import { malwareScanMode, requiresDocumentScan, scanDocumentStream, MalwareScanStatus } from './document-malware';
import { UploadReadAccess } from './upload-read-access';
import { currentPublicBrandLogoWhere, isPublicBrandLogoReference, matchesPublicBrandLogo, type PublicBrandLogoReference, type PublicBrandLogoAsset } from './public-brand-logo';
import { readResourceContext, rememberReadResource, type FileReadSource,
  type AuthorizedDisplayFile, type FileReadResource } from 'src/auth/access/read-resource-context';
import { getLiveSecurityContext } from 'src/auth/access/security-request-context';
import { loadActiveDisplayVariants } from './variant-display.util';
import { assertCompleteRasterImage } from '../media-processing/image-content-security';
import {
  deleteOwnedFile,
  deleteOrphanedMessageFiles,
} from './file-deletion-query';
import {
  resolveStorageProviderSettings,
  storageObjectUrl,
  signPublicGatewayUrl,
  type StorageProviderSettings,
} from './storage-provider.config';
import {
  Injectable,
  Logger,
  BadRequestException,
  ForbiddenException,
  Optional,
  ServiceUnavailableException,
  ConflictException,
  HttpException,
} from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { FileUpload, PresignedUpload, Prisma } from '@prisma/client';
import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  GetObjectCommand,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { Agent as HttpsAgent } from 'https';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';
import { GetFilesDto } from './dto/get-files.dto';
import { PaginatedResult } from './dto/pagination.dto';
import { ConfigService } from '@nestjs/config';
import { FileType } from './upload.enums';
import { createHash } from 'crypto';
import { createRequire } from 'node:module';
import { ImageProcessingQueueService } from 'src/queue/image-processing.queue.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import {
  assertAllowedUploadExtension,
  assertAllowedUploadMimeType,
  assertAllowedUploadType,
  DIRECT_UPLOAD_HARD_LIMIT_BYTES,
  formatUploadLimitMB,
  getUploadFileExtension,
  inferUploadContentType,
  normalizeUploadContentType,
} from './upload-policy';
import { MonitoringService } from 'src/monitoring/monitoring.service';
import { Readable } from 'stream';
import { BrandPermissionService } from 'src/brands/permissions/brand-permission.service';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';

type VariantView = {
  url: string;
  width: number;
  height: number;
  format: string;
};

type VariantsMap = {
  thumb?: VariantView;
  card?: VariantView;
  detail?: VariantView;
  zoom?: VariantView;
  avatar?: VariantView;
  banner?: VariantView;
};

export interface FileUploadResult {
  id: string;
  url: string;
  key: string;
  fileName: string;
  originalName: string;
  size: number;
  mimeType: string;
  fileType: FileType;
  processingStatus?: 'PENDING' | 'READY' | 'FAILED';
  createdAt: string;
  updatedAt: string;
}

export type UploadValidationOptions = {
  maxSizeConfigKey?: string;
  hardMaxSizeBytes?: number;
  presignSnapshot?: PresignedUpload;
  verificationVisitId?: string;
  /** Internal direct-product staging marker; cleared only by the attachment transaction. */
  productAttachmentPending?: boolean;
};

type S3ObjectMetadata = {
  exists: boolean;
  contentLength: number;
  contentType: string | null;
  etag?: string;
};

@Injectable()
export class UploadService {
  private readonly logger = new Logger(UploadService.name);
  private readonly s3: S3Client;
  private readonly bucketName: string;
  private readonly storageSettings: StorageProviderSettings;

  private static readonly PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS =
    7 * 24 * 60 * 60;

  private summarizeAwsError(error: unknown): {
    name?: string;
    message?: string;
    code?: string;
    httpStatusCode?: number;
    requestId?: string;
  } {
    const anyErr = error as any;
    return {
      name: typeof anyErr?.name === 'string' ? anyErr.name : undefined,
      message: typeof anyErr?.message === 'string' ? anyErr.message : undefined,
      code:
        typeof anyErr?.code === 'string'
          ? anyErr.code
          : typeof anyErr?.Code === 'string'
            ? anyErr.Code
            : undefined,
      httpStatusCode:
        typeof anyErr?.$metadata?.httpStatusCode === 'number'
          ? anyErr.$metadata.httpStatusCode
          : undefined,
      requestId:
        typeof anyErr?.$metadata?.requestId === 'string'
          ? anyErr.$metadata.requestId
          : undefined,
    };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly systemConfigService: SystemConfigService,
    @Optional()
    private readonly monitoring?: MonitoringService,
    @Optional()
    private readonly imageQueue?: ImageProcessingQueueService,
    @Optional()
    private readonly brandPermissions?: BrandPermissionService,
  ) {
    this.storageSettings = resolveStorageProviderSettings(this.configService);
    this.bucketName = this.storageSettings.bucket;
    const s3Config: any = {
      region: this.storageSettings.region,
      endpoint: this.storageSettings.endpoint,
      forcePathStyle: this.storageSettings.forcePathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: this.storageSettings.credentials,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 5_000,
        socketTimeout: 30_000,
        httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets: 64 }),
      }),
    };

    this.s3 = new S3Client(s3Config);
  }

  private buildS3ObjectUrl(key: string): string {
    return storageObjectUrl(this.storageSettings, key);
  }

  private getFileExtension(fileName: string): string {
    return getUploadFileExtension(fileName);
  }

  private assertAllowedExtension(
    originalName: string,
    fileType: FileType,
  ): void {
    assertAllowedUploadExtension(originalName, fileType);
  }

  private normalizeContentType(contentType?: string | null): string | null {
    return normalizeUploadContentType(contentType);
  }

  private inferContentType(fileName: string): string | null {
    return inferUploadContentType(fileName);
  }

  private assertAllowedMimeType(
    mimeType: string | null,
    fileType: FileType,
  ): asserts mimeType is string {
    assertAllowedUploadMimeType(mimeType, fileType);
  }

  private async getMaxFileSize(
    fileType: FileType,
    options: UploadValidationOptions = {},
  ): Promise<number> {
    const configKey =
      options.maxSizeConfigKey ?? UploadService.FILE_TYPE_CONFIG_KEYS[fileType];
    const configuredMaxSize = configKey
      ? this.systemConfigService.getMaxFileSize(configKey)
      : Promise.resolve(2 * 1024 * 1024);
    const maxSize = await configuredMaxSize;
    const hardMaxSize = DIRECT_UPLOAD_HARD_LIMIT_BYTES[fileType];
    const requestedHardMax = options.hardMaxSizeBytes ?? hardMaxSize;
    if (
      !hardMaxSize ||
      !Number.isFinite(maxSize) ||
      maxSize <= 0 ||
      !Number.isFinite(requestedHardMax) ||
      requestedHardMax <= 0
    ) {
      throw new ServiceUnavailableException(
        'Upload size policy is unavailable',
      );
    }
    return Math.min(maxSize, hardMaxSize, requestedHardMax);
  }

  private getStablePublicDisplayUrl(file: {
    s3Url?: string | null;
    s3Key?: string | null;
  }): string | null {
    const key = typeof file.s3Key === 'string' ? file.s3Key.trim() : '';
    return key && this.storageSettings.publicGateway
      ? signPublicGatewayUrl(this.storageSettings.publicGateway, key)
      : null;
  }

  getPublicDisplayUrl(_file: {
    s3Url?: string | null;
    s3Key?: string | null;
    isPublic?: boolean | null;
  }): string | null {
    void _file;
    return null;
  }

  async getTemporarySignedDisplayUrl(
    file: { id?: string | null; s3Key?: string | null; productAttachmentPendingAt?: Date | null },
    expiresIn = UploadService.PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS,
  ): Promise<string | null> {
    const key = typeof file.s3Key === 'string' ? file.s3Key.trim() : '';
    if (!key || file.productAttachmentPendingAt || (key.includes('/product-attachment-staging/') && file.productAttachmentPendingAt !== null)) return null;

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
    });

    return await getSignedUrl(this.s3, command, { expiresIn });
  }

  private isReadyStoredFile(file: any): boolean {
    return Boolean(
      file &&
        !file.originalDeletedAt && !file.productAttachmentPendingAt &&
        (!String(file.s3Key ?? '').includes('/product-attachment-staging/') || file.productAttachmentPendingAt === null) &&
        file.processingStatus === 'READY' &&
        typeof file.s3Key === 'string' &&
        file.s3Key.trim().length > 0,
    );
  }

  private readAccessPolicy() {
    return new UploadReadAccess(this.prisma,
      String(this.configService.get('FEATURE_PRIVATE_COLLECTIONS') ?? 'true') !== 'false', this.brandPermissions);
  }

  private rememberFileRead(file: Pick<FileUpload, 'id' | 's3Key' | 'assetVersion'>,
    publicOnly: boolean, user?: { id?: string; role?: string | null }, variantKey?: string, expectedFileType?: string,
    source?: FileReadSource, brandLogoId?: string) {
    rememberReadResource({ type: 'FILE', id: file.id, key: file.s3Key, assetVersion: file.assetVersion,
      viewer: publicOnly ? undefined : user?.id, role: publicOnly ? undefined : user?.role ?? undefined,
      publicOnly, variantKey, expectedFileType, source, brandLogoId,
      privateCollectionsEnabled: String(this.configService.get('FEATURE_PRIVATE_COLLECTIONS') ?? 'true') !== 'false' });
  }

  private isDisplayableStoredFile(file: any): boolean { return this.readAccessPolicy().isDisplayableStoredFile(file); }

  private publicFileAccessInclude() { return this.readAccessPolicy().publicFileAccessInclude(); }

  private canReturnPublicFileUrl(file: any): boolean { return this.readAccessPolicy().canReturnPublicFileUrl(file); }

  async uploadFile(
    file: Express.Multer.File,
    userId: string,
    fileType: FileType,
    validationOptions: UploadValidationOptions = {},
  ): Promise<FileUploadResult> {
    const record = await this.storeServerUpload(
      file,
      userId,
      fileType,
      validationOptions,
    );
    return {
      id: record.id,
      url: record.s3Url,
      key: record.s3Key,
      fileName: record.fileName,
      originalName: record.originalName,
      size: record.size,
      mimeType: record.mimeType,
      fileType: record.fileType as FileType,
      processingStatus: record.processingStatus,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  private async storeServerUpload(
    file: Express.Multer.File,
    userId: string,
    fileType: FileType,
    validationOptions: UploadValidationOptions = {},
  ): Promise<FileUpload> {
    if (validationOptions.productAttachmentPending && fileType !== FileType.POST_IMAGE) {
      throw new BadRequestException('Product attachment staging requires product image media');
    }
    await this.validateFile(file, fileType, validationOptions);
    if (
      !Buffer.isBuffer(file.buffer) ||
      !file.buffer.length ||
      file.buffer.length !== file.size
    ) {
      throw new BadRequestException('Uploaded file is empty or incomplete');
    }
    const mimeType = this.normalizeContentType(file.mimetype)!;
    const intent = this.buildUploadIntent(
      userId,
      file.originalname,
      fileType,
      mimeType,
      { productAttachmentPending: validationOptions.productAttachmentPending === true },
    );
    await this.prisma.presignedUpload.create({ data: intent as any });
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: intent.s3Key,
          Body: file.buffer,
          ContentType: mimeType,
          ContentDisposition: 'inline',
          CacheControl: 'private, max-age=0, no-store',
        }),
      );
      return await this.createFileRecordFromPresign(
        intent.id,
        userId,
        intent.s3Key,
        mimeType,
        file.size,
        undefined,
        validationOptions,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const details = this.summarizeAwsError(error);
      this.logger.error('Media upload could not complete', {
        name: details.name,
        httpStatusCode: details.httpStatusCode,
      });
      throw new ServiceUnavailableException(
        'Upload could not complete. Please retry.',
      );
    }
  }

  private buildUploadIntent(
    userId: string,
    originalName: string,
    fileType: FileType,
    contentType: string,
    options?: {
      collectionId?: string;
      orderIndex?: number;
      viewSlot?: string | null;
      verificationVisitId?: string;
      productAttachmentPending?: boolean;
    },
  ) {
    const id = uuidv4();
    const generatedKey = this.generateS3Key(fileType, userId, id, originalName);
    const s3Key = generatedKey.replace(
      `${fileType}/${userId}/`,
      `${fileType}/${userId}/${options?.productAttachmentPending ? 'product-attachment-input' : 'pending'}/`,
    );
    return {
      id,
      userId,
      originalName,
      contentType,
      fileType,
      s3Key,
      collectionId: options?.collectionId,
      orderIndex:
        typeof options?.orderIndex === 'number' ? options.orderIndex : null,
      viewSlot: options?.viewSlot ?? null,
      verificationVisitId: options?.verificationVisitId,
      expiresAt: new Date(Date.now() + 600_000),
    };
  }

  private async assertUploadRequest(
    originalName: string,
    fileType: FileType,
    contentType?: string,
  ): Promise<string> {
    this.assertAllowedExtension(originalName, fileType);
    const trustedContentType =
      this.normalizeContentType(contentType) ??
      this.inferContentType(originalName);
    this.assertAllowedMimeType(trustedContentType, fileType);
    assertAllowedUploadType(originalName, trustedContentType, fileType);
    await this.getMaxFileSize(fileType);
    return trustedContentType;
  }

  private async signUploadIntent(intent: {
    id: string;
    s3Key: string;
    contentType: string;
  }) {
    const uploadHeaders = {
      'Content-Type': intent.contentType,
      'Cache-Control': 'private, max-age=0, no-store',
    };
    const url = await getSignedUrl(
      this.s3,
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: intent.s3Key,
        ContentType: intent.contentType,
        CacheControl: 'private, max-age=0, no-store',
      }),
      { expiresIn: 600, signableHeaders: new Set(['content-type']) },
    );
    return {
      url,
      key: intent.s3Key,
      fileId: intent.id,
      fields: {},
      method: 'PUT',
      uploadHeaders,
      expiresIn: 600,
    };
  }

  async createPresignedUpload(
    userId: string,
    originalName: string,
    fileType: FileType,
    contentType?: string,
    options?: {
      collectionId?: string;
      orderIndex?: number;
      viewSlot?: string | null;
      verificationVisitId?: string;
    },
  ) {
    const trustedContentType = await this.assertUploadRequest(
      originalName,
      fileType,
      contentType,
    );
    const intent = this.buildUploadIntent(
      userId,
      originalName,
      fileType,
      trustedContentType,
      options,
    );
    await this.prisma.presignedUpload.create({ data: intent as any });
    return this.signUploadIntent(intent);
  }

  async createPresignedUploads(
    userId: string,
    requests: Array<{
      originalName: string;
      fileType: FileType;
      contentType?: string;
      collectionId?: string;
      orderIndex?: number;
      viewSlot?: string | null;
    }>,
  ) {
    const intents = await Promise.all(
      requests.map(async (request) =>
        this.buildUploadIntent(
          userId,
          request.originalName,
          request.fileType,
          await this.assertUploadRequest(
            request.originalName,
            request.fileType,
            request.contentType,
          ),
          request,
        ),
      ),
    );
    await this.prisma.presignedUpload.createMany({ data: intents as any });
    return Promise.all(intents.map((intent) => this.signUploadIntent(intent)));
  }

  async updateUserProfileImage(
    userId: string,
    file: Pick<FileUploadResult, 'id' | 'url'>,
  ): Promise<void> {
    const profilePhotoUpdatedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          userProfile: { select: { firstName: true, lastName: true } },
        },
      });
      await tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName: user?.userProfile?.firstName ?? '',
          lastName: user?.userProfile?.lastName ?? '',
          profileImageId: file.id,
          profileImage: file.url,
          profilePhotoUpdatedAt,
        },
        update: {
          profileImageId: file.id,
          profileImage: file.url,
          profilePhotoUpdatedAt,
        },
      });
      await tx.brand.updateMany({
        where: { ownerId: userId },
        data: { logo: file.url },
      });
    });
  }

  async clearUserProfileImage(userId: string): Promise<void> {
    const profilePhotoUpdatedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          userProfile: { select: { firstName: true, lastName: true } },
        },
      });
      await tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName: user?.userProfile?.firstName ?? '',
          lastName: user?.userProfile?.lastName ?? '',
          profileImageId: null,
          profileImage: null,
          profilePhotoUpdatedAt,
        },
        update: {
          profileImageId: null,
          profileImage: null,
          profilePhotoUpdatedAt,
        },
      });
      await tx.brand.updateMany({
        where: { ownerId: userId },
        data: { logo: null },
      });
    });
  }

  async updateUserBannerImage(
    userId: string,
    file: Pick<FileUploadResult, 'id' | 'url'>,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: {
          userProfile: { select: { firstName: true, lastName: true } },
        },
      });
      await tx.userProfile.upsert({
        where: { userId },
        create: {
          userId,
          firstName: user?.userProfile?.firstName ?? '',
          lastName: user?.userProfile?.lastName ?? '',
          bannerImageId: file.id,
          bannerImage: file.url,
        },
        update: { bannerImageId: file.id, bannerImage: file.url },
      });
      await tx.brand.updateMany({
        where: { ownerId: userId },
        data: { banner: file.url },
      });
    });
  }

  async getUserFiles(
    userId: string,
    { cursor, limit = 20, type: fileType }: GetFilesDto,
  ): Promise<PaginatedResult<Omit<FileUpload, 'productAttachmentPendingAt'>>> {
    const items = await this.prisma.fileUpload.findMany({
      where: {
        userId,
        productAttachmentPendingAt: null,
        ...(fileType && { fileType }),
        ...(cursor && {
          createdAt: {
            lt: new Date(cursor), // Less than the cursor (previous items)
          },
        }),
      },
      orderBy: { createdAt: 'desc' },
      take: limit + 1, // Take one extra to determine if there are more items
    });

    const hasNextPage = items.length > limit;
    const data = hasNextPage ? items.slice(0, -1) : items;
    const endCursor =
      data.length > 0 ? data[data.length - 1].createdAt.toISOString() : null;

    return {
      items: data.map(({ productAttachmentPendingAt: _internal, ...file }) => file),
      hasNextPage,
      endCursor,
    };
  }

  async getSignedUrl(
    fileId: string,
    userId: string,
    role?: string | null,
  ): Promise<string> {
    const file = await this.prisma.fileUpload.findUnique({
      where: { id: fileId },
      include: this.publicFileAccessInclude() as any,
    });

    if (!file) {
      throw new BadRequestException('File not found');
    }
    if (!this.isDisplayableStoredFile(file)) {
      this.logger.warn(
        `[media] signed-url denied for unavailable file fileId=${fileId}`,
      );
      throw new BadRequestException('File not available');
    }

    const isOwner = file.userId === userId;
    const normalizedRole = String(role ?? '');
    const isAdmin =
      normalizedRole === 'Admin' || normalizedRole === 'SuperAdmin';
    if (
      !isOwner &&
      !this.canReturnPublicFileUrl(file) &&
      (!userId ||
        (!(await this.loadSharedViewerFileIds([file.id], userId)).has(file.id) &&
          !(isAdmin && (await this.readAccessPolicy().loadAdministratorFileIds([file.id], userId)).has(file.id))))
    ) {
      throw new BadRequestException('File not found');
    }

    this.rememberFileRead(file, false, { id: userId, role });
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: file.s3Key,
    });

    return await getSignedUrl(this.s3, command, { expiresIn: 3600 }); // 1 hour
  }

  async getPublicSignedUrl(fileId: string): Promise<string | null> {
    const file = await this.prisma.fileUpload.findUnique({
      where: { id: fileId },
      include: this.publicFileAccessInclude() as any,
    });

    if (!file || !this.canReturnPublicFileUrl(file)) {
      this.logger.warn(`[media] public-url denied fileId=${fileId}`);
      return null;
    }

    this.rememberFileRead(file, true);
    const stablePublicUrl = this.getStablePublicDisplayUrl(file);
    if (stablePublicUrl) {
      return stablePublicUrl;
    }

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: file.s3Key,
    });

    return await getSignedUrl(this.s3, command, {
      expiresIn: UploadService.PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS,
    });
  }

  async resolveMediaSourceKey(source: string): Promise<string | null> {
    return (await this.resolveMediaSourceKeys([source])).get(source) ?? null;
  }

  private async resolveMediaSourceKeys(
    sources: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const aliases = new Map<string, string[]>();
    const bases = [this.storageSettings?.publicGateway?.baseUrl]
      .filter((value): value is string => Boolean(value))
      .map((value) => new URL(value));
    for (const source of sources) {
      if (typeof source !== 'string' || source.length > 8192) continue;
      let url: URL;
      try {
        url = new URL(source);
      } catch {
        continue;
      }
      if (
        url.username ||
        url.password ||
        !['https:', 'http:'].includes(url.protocol)
      )
        continue;
      for (const base of bases) {
        const prefix = `${base.pathname.replace(/\/+$/, '')}/`;
        if (url.origin !== base.origin || !url.pathname.startsWith(prefix))
          continue;
        try {
          const key = decodeURIComponent(url.pathname.slice(prefix.length));
          if (
            key &&
            !key.includes('..') &&
            !key.includes('\\') &&
            !key.startsWith('/')
          )
            result.set(source, key);
        } catch {
          /* Invalid escaping cannot identify a media object. */
        }
      }
      if (result.has(source)) continue;
      const identity = `${url.origin}${url.pathname}`;
      aliases.set(identity, [...(aliases.get(identity) ?? []), source]);
    }
    if (aliases.size) {
      const identities = [...aliases.keys()];
      const [files, variants] = await Promise.all([
        this.prisma.fileUpload.findMany({
          where: { s3Url: { in: identities } },
          select: { s3Url: true, s3Key: true },
        }),
        this.prisma.fileVariant.findMany({
          where: { s3Url: { in: identities } },
          select: { s3Url: true, s3Key: true },
        }),
      ]);
      for (const row of [...files, ...variants])
        for (const source of aliases.get(row.s3Url) ?? [])
          result.set(source, row.s3Key);
    }
    return result;
  }

  async getBatchSignedUrlsBySource(
    sources: string[],
    user?: { id?: string; role?: string },
  ): Promise<Array<{ source: string; url: string | null }>> {
    if (sources.length > 50)
      throw new BadRequestException('At most 50 media sources are allowed');
    const keys = await this.resolveMediaSourceKeys(sources);
    const uniqueKeys = [...new Set(keys.values())];
    if (!uniqueKeys.length)
      return sources.map((source) => ({ source, url: null }));
    const variants = await this.prisma.fileVariant.findMany({
      where: { s3Key: { in: uniqueKeys } },
    });
    const files = await this.prisma.fileUpload.findMany({
      where: {
        OR: [
          { s3Key: { in: uniqueKeys } },
          { id: { in: [...new Set(variants.map((row) => row.fileUploadId))] } },
        ],
      },
      include: this.publicFileAccessInclude(),
    });
    const filesById = new Map(files.map((file) => [file.id, file]));
    const filesByKey = new Map(files.map((file) => [file.s3Key, file]));
    const variantsByKey = new Map(
      variants.map((variant) => [variant.s3Key, variant]),
    );
    const sharedIds =
      user?.id
        ? await this.loadSharedViewerFileIds(
            files
              .filter(
                (file) =>
                  file.userId !== user.id && !this.canReturnPublicFileUrl(file),
              )
              .map((file) => file.id),
            user.id,
          )
        : new Set<string>();
    const adminIds = user?.id && ['Admin', 'SuperAdmin'].includes(user.role ?? '')
      ? await this.readAccessPolicy().loadAdministratorFileIds(files.filter(file =>
        file.userId !== user.id && !this.canReturnPublicFileUrl(file) && !sharedIds.has(file.id)).map(file => file.id), user.id)
      : new Set<string>();
    const urls = new Map<string, string>();
    await Promise.all(
      uniqueKeys.map(async (key) => {
        const variant = variantsByKey.get(key);
        const file =
          filesByKey.get(key) ??
          (variant ? filesById.get(variant.fileUploadId) : undefined);
        if (!file || !this.isDisplayableStoredFile(file)) return;
        if (variant && variant.assetVersion !== file.assetVersion) return;
        const isPublic = this.canReturnPublicFileUrl(file);
        const isOwnerOrAdmin =
          user?.id &&
          (file.userId === user.id || adminIds.has(file.id));
        if (!isPublic && !isOwnerOrAdmin && !sharedIds.has(file.id)) return;
        this.rememberFileRead(file, !user?.id, user, variant ? key : undefined);
        const gatewayUrl = isPublic
          ? this.getStablePublicDisplayUrl({ s3Key: key })
          : null;
        urls.set(
          key,
          gatewayUrl ??
            (await getSignedUrl(
              this.s3,
              new GetObjectCommand({ Bucket: this.bucketName, Key: key }),
              {
                expiresIn: isPublic
                  ? UploadService.PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS
                  : 3600,
              },
            )),
        );
      }),
    );
    return sources.map((source) => ({
      source,
      url: urls.get(keys.get(source) ?? '') ?? null,
    }));
  }

  private async loadSharedViewerFileIds(fileIds: string[], viewerId: string): Promise<Set<string>> { return this.readAccessPolicy().loadSharedViewerFileIds(fileIds, viewerId); }

  async getPublicSignedUrlByKey(s3Key: string): Promise<string | null> {
    const normalizedKey = typeof s3Key === 'string' ? s3Key.trim() : '';
    if (!normalizedKey || normalizedKey.includes('..')) {
      throw new BadRequestException('Invalid S3 key');
    }

    const accessInclude = this.publicFileAccessInclude();

    const directFile = await this.prisma.fileUpload.findUnique({
      where: { s3Key: normalizedKey },
      include: accessInclude as any,
    });

    const variant = directFile
      ? null
      : await (this.prisma as any).fileVariant.findFirst({
          where: { s3Key: normalizedKey },
          include: {
            file: {
              include: accessInclude,
            },
          },
        });

    const sourceFile = directFile ?? variant?.file ?? null;
    if (!sourceFile || !this.canReturnPublicFileUrl(sourceFile)) {
      this.logger.warn(
        `[media] public-url-by-key denied keyPrefix=${normalizedKey.split('/')[0] ?? 'unknown'}`,
      );
      return null;
    }

    if (
      variant &&
      Number(variant.assetVersion) !== Number(sourceFile.assetVersion ?? 1)
    ) {
      return null;
    }

    this.rememberFileRead(sourceFile, true, undefined, variant ? normalizedKey : undefined);
    const stablePublicUrl = this.getStablePublicDisplayUrl({
      s3Key: normalizedKey,
      s3Url: directFile?.s3Url,
    });
    if (stablePublicUrl) {
      return stablePublicUrl;
    }

    const signKey = variant?.s3Key || directFile?.s3Key || normalizedKey;

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: signKey,
    });

    return await getSignedUrl(this.s3, command, {
      expiresIn: UploadService.PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS,
    });
  }

  async getVerificationReviewSignedUrlByKey(
    s3Key: string,
  ): Promise<string | null> {
    const normalizedKey = typeof s3Key === 'string' ? s3Key.trim() : '';
    if (!normalizedKey || normalizedKey.includes('..')) return null;

    const file = await this.prisma.fileUpload.findUnique({
      where: { s3Key: normalizedKey },
      select: {
        id: true,
        assetVersion: true,
        s3Key: true,
        fileType: true,
        mimeType: true,
        scanStatus: true,
        processingStatus: true,
        originalDeletedAt: true,
        productAttachmentPendingAt: true,
      },
    });
    const actor = getLiveSecurityContext()?.operation.actor;
    if (file && actor && !(await this.readAccessPolicy().loadAdministratorFileIds([file.id], actor.id)).has(file.id)) return null;
    return this.signVerificationReviewFile(file);
  }

  async getVerificationReviewSignedUrlsByKey(
    keys: string[],
  ): Promise<Map<string, string>> {
    const valid = [
      ...new Set(
        keys
          .map((key) => key.trim())
          .filter((key) => key && !key.includes('..')),
      ),
    ];
    const urls = new Map<string, string>();
    for (let offset = 0; offset < valid.length; offset += 50) {
      const files = await this.prisma.fileUpload.findMany({
        where: { s3Key: { in: valid.slice(offset, offset + 50) } },
        select: {
          id: true,
          assetVersion: true,
          s3Key: true,
          fileType: true,
          mimeType: true,
          scanStatus: true,
          processingStatus: true,
          originalDeletedAt: true,
          productAttachmentPendingAt: true,
        },
      });
      const actor = getLiveSecurityContext()?.operation.actor;
      const permitted = actor ? await this.readAccessPolicy().loadAdministratorFileIds(files.map(file => file.id), actor.id) : undefined;
      await Promise.all(
        files.filter(file => !permitted || permitted.has(file.id)).map(async (file) => {
          const signed = await this.signVerificationReviewFile(file);
          if (signed) urls.set(file.s3Key, signed);
        }),
      );
    }
    return urls;
  }

  private async signVerificationReviewFile(
    file: Pick<
      FileUpload,
      'id' | 'assetVersion' | 's3Key' | 'fileType' | 'mimeType' | 'scanStatus' | 'processingStatus' | 'originalDeletedAt' | 'productAttachmentPendingAt'
    > | null,
  ): Promise<string | null> {
    if (!file || !this.isDisplayableStoredFile(file)) return null;
    if (String(file.fileType) !== String(FileType.BRAND_VERIFICATION)) {
      this.logger.warn(
        `[media] verification-review signing denied for non-verification file keyPrefix=${file.s3Key.split('/')[0] ?? 'unknown'}`,
      );
      return null;
    }

    this.rememberFileRead(file, false, getLiveSecurityContext()?.operation.actor, undefined, FileType.BRAND_VERIFICATION);
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: file.s3Key,
    });
    return await getSignedUrl(this.s3, command, { expiresIn: 900 });
  }

  async getSignedUrlByKeyForUser(
    s3Key: string,
    user: { id?: string; role?: string } | null | undefined,
  ): Promise<string | null> {
    const normalizedKey = typeof s3Key === 'string' ? s3Key.trim() : '';
    if (!normalizedKey || normalizedKey.includes('..')) {
      throw new BadRequestException('Invalid S3 key');
    }
    if (!user?.id) return null;

    const accessInclude = this.publicFileAccessInclude();
    const directFile = await this.prisma.fileUpload.findUnique({
      where: { s3Key: normalizedKey },
      include: accessInclude as any,
    });
    const variant = directFile
      ? null
      : await this.prisma.fileVariant.findFirst({
          where: { s3Key: normalizedKey },
          include: { file: { include: accessInclude } },
        });
    const file = directFile ?? variant?.file;
    if (!file || !this.isDisplayableStoredFile(file)) {
      return null;
    }
    if (variant && variant.assetVersion !== file.assetVersion) return null;

    const role = String(user.role ?? '');
    const isAdmin = role === 'Admin' || role === 'SuperAdmin';
    const isOwner = file.userId === user.id;
    if (
      !isOwner &&
      !this.canReturnPublicFileUrl(file) &&
      !(await this.loadSharedViewerFileIds([file.id], user.id)).has(file.id) &&
      !(isAdmin && (await this.readAccessPolicy().loadAdministratorFileIds([file.id], user.id)).has(file.id))
    ) {
      return null;
    }

    this.rememberFileRead(file, false, user, variant ? normalizedKey : undefined);
    const signKey =
      variant?.s3Key ||
      (typeof file.s3Key === 'string' && file.s3Key.trim()) ||
      normalizedKey;
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: signKey,
    });
    return await getSignedUrl(this.s3, command, { expiresIn: 3600 });
  }

  private async resolveBatchDisplayUrls(
    fileIds: string[],
    trustCallerAuthorization: boolean,
    authorizations: readonly AuthorizedDisplayFile[] = [],
  ): Promise<Map<string, string>> {
    if (!fileIds || fileIds.length === 0) {
      return new Map<string, string>();
    }
    const accessInclude = this.publicFileAccessInclude();
    const files = await this.prisma.fileUpload.findMany({
      where: { id: { in: fileIds } },
      include: accessInclude as any,
    });

    const urlMap = new Map<string, string>();

    const sources = new Map<string, FileReadSource[]>();
    for (const authorization of authorizations) {
      const entries = sources.get(authorization.fileId) ?? [];
      entries.push(authorization.source); sources.set(authorization.fileId, entries);
    }

    const chunkSize = 25;
    for (let i = 0; i < files.length; i += chunkSize) {
      const chunk = files.slice(i, i + chunkSize);
      const results = await Promise.all(
        chunk.map(async (file) => {
          const isAnonymouslyPublic = this.canReturnPublicFileUrl(file);
          if (!isAnonymouslyPublic) {
            if (
              !trustCallerAuthorization ||
              !this.isDisplayableStoredFile(file)
            ) {
              return null;
            }
          }

          const fileSources = trustCallerAuthorization ? sources.get(file.id) : undefined;
          if (fileSources?.length) {
            for (const source of fileSources)
              this.rememberFileRead(file, false, { id: source.viewer }, undefined, undefined, source);
          } else if (isAnonymouslyPublic) {
            this.rememberFileRead(file, true);
          } else if (readResourceContext.getStore()) {
            throw new ForbiddenException('Current content authorization is required for private media.');
          }

          if (isAnonymouslyPublic) {
            const stablePublicUrl = this.getStablePublicDisplayUrl(file);
            if (stablePublicUrl) {
              return [file.id, stablePublicUrl] as const;
            }
          }

          const command = new GetObjectCommand({
            Bucket: this.bucketName,
            Key: file.s3Key,
          });
          const signedUrl = await getSignedUrl(this.s3, command, {
            expiresIn: UploadService.PUBLIC_DISPLAY_SIGNED_URL_TTL_SECONDS,
          });
          return [file.id, signedUrl] as const;
        }),
      );
      for (const entry of results) {
        if (!entry) continue;
        const [id, url] = entry;
        urlMap.set(id, url);
      }
    }

    return urlMap;
  }

  async getBatchPublicSignedUrls(
    fileIds: string[],
  ): Promise<Map<string, string>> {
    return this.resolveBatchDisplayUrls(fileIds, false);
  }

  // Resolve only the current, explicit Brand.logo pointer to a ready, owned
  // PROFILE_IMAGE. Never sign a raw caller URL/key or unrelated owner photo.
  async getBatchPublicBrandLogoAssets(references: readonly PublicBrandLogoReference[]): Promise<Map<string, PublicBrandLogoAsset>> {
    const requests = new Map(references.filter(isPublicBrandLogoReference).map(reference => [reference.brandId, reference]));
    const result = new Map<string, PublicBrandLogoAsset>();
    if (!requests.size) return result;
    const brands = (await this.prisma.brand.findMany({
      where: currentPublicBrandLogoWhere([...requests.keys()]),
      select: { id: true, ownerId: true, logo: true },
    })).filter(brand => {
      const request = requests.get(brand.id);
      return request && brand.ownerId === request.ownerId && brand.logo === request.logo;
    });
    if (!brands.length) return result;
    const files = await this.prisma.fileUpload.findMany({
      where: {
        OR: brands.map(brand => ({ userId: brand.ownerId, s3Url: brand.logo! })),
        fileType: 'PROFILE_IMAGE', processingStatus: 'READY', originalDeletedAt: null,
        s3Key: { not: '' }, mimeType: { startsWith: 'image/' },
      },
      include: this.publicFileAccessInclude(),
    });
    const byOwnerUrl = new Map<string, typeof files>();
    for (const file of files) {
      const key = JSON.stringify([file.userId, file.s3Url]);
      const existing = byOwnerUrl.get(key) ?? [];
      existing.push(file);
      byOwnerUrl.set(key, existing);
    }
    // An ambiguous canonical pointer is omitted rather than guessed.
    await Promise.all(brands.map(async brand => {
      const candidates = byOwnerUrl.get(JSON.stringify([brand.ownerId, brand.logo])) ?? [];
      if (candidates.length !== 1) return;
      const file = candidates[0];
      if (!matchesPublicBrandLogo(brand, file) || !this.canReturnPublicFileUrl(file)) return;
      const displayUrl = this.getStablePublicDisplayUrl(file) ??
        await this.getTemporarySignedDisplayUrl(file).catch(() => null);
      if (!displayUrl) return;
      this.rememberFileRead(file, true, undefined, undefined, 'PROFILE_IMAGE', undefined, brand.id);
      result.set(brand.id, { fileId: file.id, displayUrl, width: file.width, height: file.height });
    }));
    if (!result.size) return result;
    const avatars = await this.getBatchVariantDisplayUrls([...new Set([...result.values()].map(asset => asset.fileId))], 'AVATAR').catch(() => new Map<string, string>());
    for (const [brandId, asset] of result) {
      const avatar = avatars.get(asset.fileId);
      if (avatar) result.set(brandId, { ...asset, displayUrl: avatar });
    }
    return result;
  }

  async getBatchAuthorizedDisplayUrls(
    fileIds: string[],
    authorizations: readonly AuthorizedDisplayFile[] = [],
  ): Promise<Map<string, string>> {
    return this.resolveBatchDisplayUrls(fileIds, true, authorizations);
  }

  async getBatchVariantDisplayUrls(
    fileIds: string[],
    variantKind: string,
  ): Promise<Map<string, string>> {
    if (!fileIds || fileIds.length === 0) {
      return new Map<string, string>();
    }

    const scope = readResourceContext.getStore();
    if (scope && !scope.open) throw new ForbiddenException('This request ended. Start it again.');
    const requested = new Set(fileIds);
    const inherited = new Map<string, FileReadResource[]>();
    for (const resource of scope?.resources.values() ?? []) {
      if (resource.type !== 'FILE' || !requested.has(resource.id)) continue;
      const entries = inherited.get(resource.id) ?? [];
      entries.push(resource); inherited.set(resource.id, entries);
    }
    const files = await this.prisma.fileUpload.findMany({ where: { id: { in: [...requested] } },
      include: this.publicFileAccessInclude() });
    const parents = new Map(files.map(file => [file.id, file]));
    const operation = scope ? getLiveSecurityContext()?.operation : undefined;
    const review = operation?.policy.scope === 'ADMIN' && operation.actor.id === scope?.actor?.id &&
      operation.requiredAdminPermissions.length > 0 ? operation.actor : undefined;
    const sharedIds = scope?.actor ? files.filter(file => !inherited.has(file.id) &&
      file.userId !== scope.actor!.id && !this.canReturnPublicFileUrl(file)).map(file => file.id) : [];
    const shared = sharedIds.length ? await this.loadSharedViewerFileIds(sharedIds, scope!.actor!.id) : new Set<string>();
    const adminIds = review ? await this.readAccessPolicy().loadAdministratorFileIds(sharedIds.filter(id => !shared.has(id)), review.id) : new Set<string>();
    const rows = await loadActiveDisplayVariants(
      this.prisma,
      fileIds,
      variantKind,
    );

    const formatRank = (format: unknown): number => {
      const value = String(format ?? '').toUpperCase();
      if (value === 'WEBP') return 0;
      if (value === 'AVIF') return 1;
      return 2;
    };

    const bestByFile = new Map<string, any>();
    for (const row of rows ?? []) {
      const id = typeof row?.fileUploadId === 'string' ? row.fileUploadId : '';
      if (!id) continue;
      const current = bestByFile.get(id);
      if (!current || formatRank(row.format) < formatRank(current.format)) {
        bestByFile.set(id, row);
      }
    }

    const urlMap = new Map<string, string>();
    for (const [id, row] of bestByFile) {
      const parent = parents.get(id);
      if (!parent || !this.isDisplayableStoredFile(parent)) continue;
      const key = typeof row?.s3Key === 'string' ? row.s3Key.trim() : '';
      if (!key) continue;
      if (scope) {
        const constraints = inherited.get(id);
        if (constraints?.length) {
          for (const constraint of constraints) rememberReadResource({ ...constraint, variantKey: key });
        } else if (this.canReturnPublicFileUrl(parent)) {
          this.rememberFileRead(parent, true, undefined, key);
        } else if (scope.actor && (parent.userId === scope.actor.id || shared.has(id))) {
          this.rememberFileRead(parent, false, { id: scope.actor.id }, key);
        } else if (review && adminIds.has(id)) {
          this.rememberFileRead(parent, false, review, key);
        } else continue;
      }
      const url =
        this.getPublicDisplayUrl({
          s3Key: key,
          s3Url: row?.s3Url ?? null,
          isPublic: true,
        }) ??
        (await this.getTemporarySignedDisplayUrl({ id, s3Key: key, productAttachmentPendingAt: parent.productAttachmentPendingAt }, 3600));
      if (url) {
        urlMap.set(id, url);
      }
    }

    return urlMap;
  }

  async deleteFile(fileId: string, userId: string): Promise<void> {
    await this.prisma.$transaction(
      (tx) => deleteOwnedFile(tx, fileId, userId),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  }

  async cleanupOrphanedMessageFiles(
    cutoff: Date,
    batchSize = 100,
  ): Promise<number> {
    return this.prisma.$transaction(
      (tx) => deleteOrphanedMessageFiles(tx, cutoff, batchSize),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  async deleteFileIfUnused(fileId: string, userId: string): Promise<boolean> {
    const deleted = await this.prisma.$transaction(
      (tx) => deleteOwnedFile(tx, fileId, userId, false),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
    return deleted > 0;
  }

  async deleteS3ObjectByKey(key: string): Promise<void> {
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      await this.s3.send(command);
    } catch (err) {
      this.logger.error('S3 deleteObject failed', {
        keyHash: this.hashStorageKey(key),
        error: this.summarizeAwsError(err),
      });
      throw err;
    }
  }

  async deleteS3ObjectsByKeys(keys: string[]): Promise<void> {
    if (!keys || keys.length === 0) return;
    const objects = keys.map((k) => ({ Key: k }));
    try {
      const command = new DeleteObjectsCommand({
        Bucket: this.bucketName,
        Delete: { Objects: objects },
      });

      const res = await this.s3.send(command);

      if (res.Errors && res.Errors.length) {
        this.logger.error('S3 deleteObjects reported errors', res.Errors);
        throw new Error('One or more S3 deletions failed');
      }
    } catch (err) {
      this.logger.error('S3 deleteObjects failed:', err);
      throw err;
    }
  }

  private async headObjectMetadata(key: string): Promise<S3ObjectMetadata> {
    try {
      const command = new HeadObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      const result = await this.s3.send(command);
      return {
        exists: true,
        contentLength:
          typeof result.ContentLength === 'number' ? result.ContentLength : 0,
        contentType: this.normalizeContentType(result.ContentType),
        etag: result.ETag,
      };
    } catch (err) {
      const details = this.summarizeAwsError(err);
      const errorCode = String(details.code ?? '').toUpperCase();
      const errorName = String(details.name ?? '').toUpperCase();
      const statusCode = details.httpStatusCode;
      const message = String(details.message ?? '').toUpperCase();

      const isNotFound =
        statusCode === 404 ||
        errorCode === 'NOTFOUND' ||
        errorCode === 'NOSUCHKEY' ||
        errorName === 'NOTFOUND' ||
        errorName === 'NOSUCHKEY' ||
        message.includes('NOT FOUND') ||
        message.includes('NO SUCH KEY');

      if (isNotFound) {
        this.logger.warn('S3 object was not found', {
          keyHash: this.hashStorageKey(key),
        });
        return { exists: false, contentLength: 0, contentType: null };
      }

      this.logger.error('S3 headObject failed', {
        keyHash: this.hashStorageKey(key),
        ...details,
      });
      this.emitUploadAlert('upload_storage_head_failed', 'error', {
        keyHash: this.hashStorageKey(key),
        ...details,
      });
      throw new ServiceUnavailableException(
        'Storage is temporarily unavailable. Please retry in a moment.',
      );
    }
  }

  async verifyObjectExists(key: string): Promise<boolean> {
    return (await this.headObjectMetadata(key)).exists;
  }

  async createFileRecordFromPresign(
    id: string,
    userId: string,
    key: string,
    mimeType: string,
    size: number,
    originalId?: string,
    validationOptions: UploadValidationOptions = {},
  ) {
    if (
      validationOptions.presignSnapshot &&
      validationOptions.presignSnapshot.id !== id
    ) {
      throw new BadRequestException(
        'Presign snapshot does not match the requested upload',
      );
    }
    const presign =
      validationOptions.presignSnapshot ??
      (await this.prisma.presignedUpload.findUnique({
        where: { id },
      }));
    if (!presign) {
      throw new BadRequestException('Presign record not found');
    }

    if (validationOptions.verificationVisitId !== undefined &&
        (presign.verificationVisitId !== validationOptions.verificationVisitId ||
          presign.fileType !== FileType.BRAND_VERIFICATION)) {
      throw new BadRequestException('This evidence upload is not associated with this visit');
    }

    if (presign.userId !== userId) {
      this.emitUploadAlert('upload_finalize_owner_mismatch', 'warning', {
        presignId: id,
        actorId: userId,
        ownerId: presign.userId,
        fileType: presign.fileType,
      });
      throw new ForbiddenException('Presign record does not belong to user');
    }

    if (presign.s3Key !== key) {
      this.emitUploadAlert('upload_finalize_key_mismatch', 'warning', {
        presignId: id,
        actorId: userId,
        fileType: presign.fileType,
        expectedKeyHash: this.hashStorageKey(presign.s3Key),
        receivedKeyHash: this.hashStorageKey(key),
      });
      throw new BadRequestException('S3 key mismatch for presign record');
    }

    const internalProductInput = presign.fileType === FileType.POST_IMAGE && presign.s3Key.startsWith(`${FileType.POST_IMAGE}/${userId}/product-attachment-input/`);
    if (internalProductInput !== (validationOptions.productAttachmentPending === true)) {
      throw new BadRequestException('Presign does not support this attachment flow');
    }
    if (presign.status === 'USED') {
      const existing = await this.prisma.fileUpload.findUnique({
        where: { id },
      });
      if (existing && Boolean(existing.productAttachmentPendingAt) === Boolean(validationOptions.productAttachmentPending)) return existing;
      throw new BadRequestException('Presign already used');
    }

    const now = new Date();
    if (presign.expiresAt && presign.expiresAt < now) {
      throw new BadRequestException('Presign has expired');
    }

    if (presign.status === 'EXPIRED') {
      throw new BadRequestException('Presign has expired');
    }

    if (presign.status !== 'PENDING' && presign.status !== 'READY') {
      throw new BadRequestException('Presign is not ready for use');
    }

    const expectedPrefix = `${presign.fileType}/${userId}/`;
    if (!key.startsWith(expectedPrefix)) {
      this.emitUploadAlert('upload_finalize_prefix_mismatch', 'warning', {
        presignId: id,
        actorId: userId,
        fileType: presign.fileType,
        keyHash: this.hashStorageKey(key),
      });
      throw new BadRequestException(
        'S3 key does not match expected user prefix',
      );
    }

    const sourceName = presign.originalName || originalId || key;
    this.assertAllowedExtension(sourceName, presign.fileType as FileType);
    const expectedMimeType =
      this.normalizeContentType(presign.contentType) ??
      this.inferContentType(sourceName);
    this.assertAllowedMimeType(expectedMimeType, presign.fileType as FileType);
    assertAllowedUploadType(
      sourceName,
      expectedMimeType,
      presign.fileType as FileType,
    );

    const maxSize = await this.getMaxFileSize(
      presign.fileType as FileType,
      validationOptions,
    );
    const actualMetadata = await this.headObjectMetadata(key);
    if (!actualMetadata.exists) {
      throw new BadRequestException('Uploaded object was not found in storage');
    }
    if (
      !Number.isFinite(actualMetadata.contentLength) ||
      actualMetadata.contentLength <= 0
    ) {
      throw new BadRequestException('Uploaded object is empty or invalid');
    }
    if (actualMetadata.contentLength > maxSize) {
      this.emitUploadAlert('upload_finalize_size_limit_exceeded', 'warning', {
        presignId: id,
        actorId: userId,
        fileType: presign.fileType,
        contentLength: actualMetadata.contentLength,
        maxSize,
      });
      throw new BadRequestException('Uploaded object exceeds size limit');
    }

    const actualContentType = actualMetadata.contentType;
    if (actualContentType !== expectedMimeType) {
      this.emitUploadAlert('upload_finalize_content_type_mismatch', 'warning', {
        presignId: id,
        actorId: userId,
        fileType: presign.fileType,
        expectedMimeType,
        actualContentType,
      });
      throw new BadRequestException('Uploaded object content type mismatch');
    }

    const reportedMimeType = this.normalizeContentType(mimeType);
    if (reportedMimeType && reportedMimeType !== actualContentType) {
      this.emitUploadAlert(
        'upload_finalize_reported_type_mismatch',
        'warning',
        {
          presignId: id,
          actorId: userId,
          fileType: presign.fileType,
          reportedMimeType,
          actualContentType,
        },
      );
      throw new BadRequestException(
        'Reported file type does not match storage metadata',
      );
    }
    if (
      Number.isFinite(Number(size)) &&
      Number(size) > 0 &&
      Number(size) !== actualMetadata.contentLength
    ) {
      this.emitUploadAlert(
        'upload_finalize_reported_size_mismatch',
        'warning',
        {
          presignId: id,
          actorId: userId,
          fileType: presign.fileType,
          reportedSize: Number(size),
          actualSize: actualMetadata.contentLength,
        },
      );
      throw new BadRequestException(
        'Reported file size does not match storage metadata',
      );
    }

    return this.finalizeStoredUpload(
      presign,
      userId,
      actualMetadata,
      actualContentType,
      originalId,
      validationOptions.productAttachmentPending === true,
    );
  }

  private async finalizeStoredUpload(
    presign: any,
    userId: string,
    metadata: S3ObjectMetadata,
    mimeType: string,
    originalId?: string,
    productAttachmentPending = false,
  ): Promise<FileUpload> {
    if (!metadata.etag)
      throw new BadRequestException(
        'Storage returned no object version identifier',
      );
    const token = uuidv4();
    const targetKey = `${presign.fileType}/${userId}/${productAttachmentPending ? 'product-attachment-staging' : 'final'}/${presign.id}/${token}.${getUploadFileExtension(presign.originalName)}`;
    const now = new Date();
    const claimed = await this.prisma.presignedUpload.updateMany({
      where: {
        id: presign.id,
        userId,
        status: { in: ['PENDING', 'READY'] },
        expiresAt: { gt: now },
        OR: [
          { finalizeLeaseUntil: null },
          { finalizeLeaseUntil: { lte: now } },
        ],
      },
      data: {
        finalizeLeaseToken: token,
        finalizeLeaseUntil: new Date(now.getTime() + 300_000),
        finalizeTargetKey: targetKey,
      },
    });
    if (!claimed.count) {
      const existing = await this.prisma.fileUpload.findUnique({
        where: { id: presign.id },
      });
      if (existing?.userId === userId && Boolean(existing.productAttachmentPendingAt) === productAttachmentPending) return existing;
      throw new ConflictException({
        code: 'UPLOAD_FINALIZING',
        message: 'Upload completion is in progress. Please retry shortly.',
      });
    }
    try {
      await this.prisma.storageObjectDeletion.createMany({
        data: [
          {
            s3Key: targetKey,
            nextAttemptAt: new Date(Date.now() + 86_400_000),
          },
        ],
        skipDuplicates: true,
      });
      await this.assertStoredUploadSignature(
        presign.s3Key,
        metadata.etag,
        mimeType,
        metadata.contentLength,
      );
      let scanStatus: MalwareScanStatus = 'NOT_SCANNED';
      if (requiresDocumentScan(mimeType) && malwareScanMode() !== 'off') {
        try {
          const source = await this.s3.send(new GetObjectCommand({ Bucket: this.bucketName, Key: presign.s3Key, IfMatch: metadata.etag }));
          if (!source.Body) throw new ServiceUnavailableException('Document scan source unavailable');
          scanStatus = await scanDocumentStream(source.Body as Readable, metadata.contentLength);
        } catch (error) {
          if (malwareScanMode() === 'enforce') throw error;
          this.logger.warn('Document scan unavailable in observe mode');
        }
        if (scanStatus === 'REJECTED') {
          await this.prisma.presignedUpload.updateMany({ where: { id: presign.id, finalizeLeaseToken: token }, data: { expiresAt: new Date() } });
          await this.prisma.storageObjectDeletion.createMany({ data: [{ s3Key: presign.s3Key, nextAttemptAt: new Date() }], skipDuplicates: true });
          throw new BadRequestException('Document failed security validation');
        }
      }
      await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.bucketName,
          Key: targetKey,
          CopySource: `${encodeURIComponent(this.bucketName)}/${presign.s3Key.split('/').map(encodeURIComponent).join('/')}`,
          CopySourceIfMatch: metadata.etag,
          MetadataDirective: 'REPLACE',
          ContentType: mimeType,
          CacheControl: 'private, max-age=300',
        }),
      );
      const record = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "_id" FROM "PresignedUpload"
          WHERE "_id" = ${presign.id}::uuid AND "userId" = ${userId}::uuid FOR UPDATE
        `;
        const owned = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "_id" AS id FROM "PresignedUpload"
          WHERE "_id" = ${presign.id}::uuid AND "userId" = ${userId}::uuid
            AND "finalizeLeaseToken" = ${token}::uuid AND "finalizeLeaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
            AND status IN ('PENDING', 'READY')
        `;
        if (!owned.length)
          throw new ConflictException({
            code: 'UPLOAD_FINALIZING',
            message: 'Upload completion lease expired. Please retry.',
          });
        const fileName = targetKey.split('/').pop()!;
        const created = await tx.fileUpload.create({
          data: {
            id: presign.id,
            userId,
            originalName: presign.originalName || originalId || fileName,
            fileName,
            s3Key: targetKey,
            s3Url: this.buildS3ObjectUrl(targetKey),
            fileType: presign.fileType,
            mimeType,
            size: metadata.contentLength,
            processingStatus: 'READY',
            ...(productAttachmentPending && presign.fileType === FileType.POST_IMAGE
              ? { productAttachmentPendingAt: new Date() }
              : {}),
            scanStatus,
            verificationVisitId: presign.verificationVisitId,
            scannedAt: scanStatus === 'CLEAN' ? new Date() : null,
          },
        });
        await tx.presignedUpload.update({
          where: { id: presign.id },
          data: {
            status: 'USED',
            finalizedAt: new Date(),
            processingRequestedAt: !productAttachmentPending && mimeType.startsWith('image/')
              ? new Date()
              : null,
            finalizeLeaseToken: null,
            finalizeLeaseUntil: null,
            finalizeTargetKey: null,
          },
        });
        await tx.storageObjectDeletion.deleteMany({
          where: { s3Key: targetKey },
        });
        await tx.storageObjectDeletion.createMany({
          data: [
            {
              s3Key: presign.s3Key,
              nextAttemptAt: new Date(
                Math.max(Date.now(), new Date(presign.expiresAt).getTime()) +
                  60_000,
              ),
            },
          ],
          skipDuplicates: true,
        });
        return created;
      });
      if (!productAttachmentPending && mimeType.startsWith('image/'))
        await this.dispatchPresignedImageProcessing(record.id);
      return record;
    } catch (error: any) {
      if (Number(error?.$metadata?.httpStatusCode) === 412) {
        throw new ConflictException({
          code: 'UPLOAD_CHANGED',
          message:
            'The uploaded file changed during validation. Please retry completion.',
        });
      }
      throw error;
    } finally {
      await this.prisma.presignedUpload
        .updateMany({
          where: { id: presign.id, finalizeLeaseToken: token },
          data: {
            finalizeLeaseToken: null,
            finalizeLeaseUntil: null,
            finalizeTargetKey: null,
          },
        })
        .catch(() =>
          this.logger.warn(
            `Upload completion lease will expire naturally fileId=${presign.id}`,
          ),
        );
    }
  }

  private async assertStoredUploadSignature(
    key: string,
    etag: string,
    expectedMime: string,
    size: number,
  ): Promise<void> {
    const isImage = expectedMime.startsWith('image/');
    const length =
      isImage || expectedMime.includes('wordprocessingml')
        ? size
        : Math.min(size, 65_536);
    const response = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
        IfMatch: etag,
        Range: `bytes=0-${length - 1}`,
      }),
    );
    const body = response.Body as Readable | undefined;
    if (!body)
      throw new BadRequestException('Uploaded object has no readable content');
    try {
      const { fileTypeFromStream, fileTypeFromBuffer } = createRequire(
        __filename,
      )('file-type') as typeof import('file-type');
      let imageBytes: Buffer | undefined;
      if (isImage) {
        const chunks: Buffer[] = [];
        let received = 0;
        for await (const chunk of body) {
          received += chunk.length;
          if (received > size)
            throw new BadRequestException(
              'Uploaded image exceeds its validated size',
            );
          chunks.push(Buffer.from(chunk));
        }
        if (received !== size)
          throw new BadRequestException('Uploaded image is incomplete');
        imageBytes = Buffer.concat(chunks, received);
      }
      const detected = imageBytes
        ? await fileTypeFromBuffer(imageBytes)
        : await fileTypeFromStream(body);
      const compoundWord =
        expectedMime === 'application/msword' &&
        detected?.mime === 'application/x-cfb';
      if (
        !detected ||
        (!compoundWord &&
          normalizeUploadContentType(detected.mime) !== expectedMime)
      ) {
        throw new BadRequestException(
          'Uploaded bytes do not match the selected file type',
        );
      }
      if (imageBytes) await assertCompleteRasterImage(imageBytes);
    } finally {
      body.destroy();
    }
  }

  async dispatchPresignedImageProcessing(fileId: string): Promise<void> {
    const sent = await this.enqueueImageProcessing(fileId, true);
    if (sent)
      await this.prisma.presignedUpload.updateMany({
        where: { id: fileId, status: 'USED', processingEnqueuedAt: null },
        data: { processingEnqueuedAt: new Date() },
      });
  }

  private emitUploadAlert(
    event: string,
    severity: 'info' | 'warning' | 'error' | 'critical',
    metadata: Record<string, unknown>,
  ): void {
    this.monitoring?.emitAlert({
      category: 'UPLOAD',
      severity,
      event,
      message: event,
      actorId:
        typeof metadata.actorId === 'string' ? metadata.actorId : undefined,
      entityType: 'FileUpload',
      entityId:
        typeof metadata.presignId === 'string' ? metadata.presignId : undefined,
      metadata,
    });
  }

  private hashStorageKey(key: string | null | undefined): string {
    return createHash('sha256')
      .update(String(key ?? ''))
      .digest('hex')
      .slice(0, 16);
  }

  async uploadBufferDirect(
    userId: string,
    originalName: string,
    buffer: Buffer,
    mimeType: string,
    fileType: FileType,
  ) {
    return this.storeServerUpload(
      {
        originalname: originalName,
        buffer,
        size: buffer.length,
        mimetype: mimeType,
      } as Express.Multer.File,
      userId,
      fileType,
    );
  }

  async getFileVariants(fileId: string, userId: string) {
    if (!userId) throw new ForbiddenException('Authentication required');
    const file = await this.prisma.fileUpload.findFirst({
      where: { id: fileId, userId, productAttachmentPendingAt: null },
    });
    if (!file) {
      throw new BadRequestException('File not found');
    }

    if (!this.isDisplayableStoredFile(file))
      return {
        fileId: file.id,
        processingStatus: file.processingStatus,
        version: file.assetVersion,
        variants: {},
        fallbackUrl: null,
        s3Url: null,
      };
    const variantRows = await (this.prisma as any).fileVariant.findMany({
      where: {
        fileUploadId: fileId,
        assetVersion: (file as any).assetVersion ?? 1,
      },
      orderBy: [{ variantKind: 'asc' }, { format: 'asc' }],
    });

    const variants: VariantsMap = {};
    for (const row of variantRows ?? []) {
      const key = String(row.variantKind || '').toLowerCase();
      const mapped =
        key === 'thumb' ||
        key === 'card' ||
        key === 'detail' ||
        key === 'zoom' ||
        key === 'avatar' ||
        key === 'banner'
          ? key
          : null;
      if (!mapped) continue;
      if ((variants as any)[mapped]) continue;
      this.rememberFileRead(file, false, { id: userId }, row.s3Key);
      (variants as any)[mapped] = {
        url: await this.getTemporarySignedDisplayUrl(
          { s3Key: row.s3Key, productAttachmentPendingAt: file.productAttachmentPendingAt },
          3600,
        ),
        width: row.width,
        height: row.height,
        format: row.format,
      } as VariantView;
    }

    this.rememberFileRead(file, false, { id: userId });
    const fallbackUrl = await this.getTemporarySignedDisplayUrl(file, 3600);
    return {
      fileId: file.id,
      processingStatus: (file as any).processingStatus ?? 'READY',
      version: (file as any).assetVersion ?? 1,
      variants,
      fallbackUrl,
      s3Url: fallbackUrl,
    };
  }

  async reprocessFile(fileId: string, userId: string) {
    const file = await this.prisma.fileUpload.findFirst({
      where: { id: fileId, userId, productAttachmentPendingAt: null },
      select: { id: true },
    });
    if (!file) {
      throw new BadRequestException('File not found');
    }

    if (!(await this.enqueueImageProcessing(fileId, true))) {
      throw new ServiceUnavailableException(
        'Image processing is temporarily unavailable. Please retry.',
      );
    }
    return { fileId, processingStatus: 'PENDING' };
  }

  async enqueueImageProcessing(
    fileId: string,
    force = false,
  ): Promise<boolean> {
    if (!fileId || !this.imageQueue || !this.isImageOptimizationEnabled()) {
      return false;
    }
    try {
      await this.imageQueue.enqueueSingle(fileId, force);
      return true;
    } catch (error) {
      this.logger.warn(
        `Failed to enqueue image processing for ${fileId}: ${String(error)}`,
      );
      return false;
    }
  }

  buildVariantS3Key(params: {
    variantKind: string;
    fileId: string;
    assetVersion: number;
    ext: string;
  }): string {
    const suffix = params.ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin';
    return `variant/${String(params.variantKind).toUpperCase()}/${params.fileId}/v${params.assetVersion}.${suffix}`;
  }

  async putObjectBuffer(params: {
    key: string;
    body: Buffer;
    contentType: string;
    isPublic?: boolean;
  }): Promise<{ key: string; url: string }> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: params.key,
        Body: params.body,
        ContentType: params.contentType,
        CacheControl: 'private, max-age=300',
      }),
    );
    return {
      key: params.key,
      url: this.buildS3ObjectUrl(params.key),
    };
  }

  async getObjectBufferByKey(key: string): Promise<Buffer> {
    const result = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
    );

    const body = result.Body as any;
    if (!body) {
      throw new BadRequestException('File object body is empty');
    }

    if (typeof body.transformToByteArray === 'function') {
      const bytes = await body.transformToByteArray();
      return Buffer.from(bytes);
    }

    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<
      Buffer | Uint8Array | string
    >) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  private shouldOptimizeFile(fileType: FileType, mimeType: string): boolean {
    if (!this.isImageOptimizationEnabled()) return false;
    if (
      fileType === FileType.POST_VIDEO ||
      fileType === FileType.REVIEW_VIDEO ||
      fileType === FileType.DOCUMENT ||
      fileType === FileType.MESSAGE_DOCUMENT
    ) {
      return false;
    }
    return String(mimeType || '')
      .toLowerCase()
      .startsWith('image/');
  }

  private isImageOptimizationEnabled(): boolean {
    const raw =
      this.configService.get<string>('IMAGE_OPTIMIZATION_ENABLED') ??
      this.configService.get<string>('IMAGE_VARIANTS_ENABLED') ??
      'false';
    return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
  }

  private static readonly FILE_TYPE_CONFIG_KEYS: Record<string, string> = {
    [FileType.PROFILE_IMAGE]: 'upload.maxSize.profileImage',
    [FileType.BANNER_IMAGE]: 'upload.maxSize.bannerImage',
    [FileType.POST_IMAGE]: 'upload.maxSize.postImage',
    [FileType.POST_VIDEO]: 'upload.maxSize.postVideo',
    [FileType.REVIEW_IMAGE]: 'upload.maxSize.reviewImage',
    [FileType.REVIEW_VIDEO]: 'upload.maxSize.reviewVideo',
    [FileType.DOCUMENT]: 'upload.maxSize.document',
    [FileType.BRAND_VERIFICATION]: 'upload.maxSize.brandVerification',
    [FileType.MESSAGE_IMAGE]: 'upload.maxSize.messageImage',
    [FileType.MESSAGE_DOCUMENT]: 'upload.maxSize.messageDocument',
  };

  private async validateFile(
    file: Express.Multer.File,
    fileType: FileType,
    validationOptions: UploadValidationOptions = {},
  ): Promise<void> {
    const maxSize = await this.getMaxFileSize(fileType, validationOptions);
    this.assertAllowedExtension(file.originalname, fileType);
    const trustedMimeType = this.normalizeContentType(file.mimetype);
    this.assertAllowedMimeType(trustedMimeType, fileType);
    assertAllowedUploadType(file.originalname, trustedMimeType, fileType);

    if (file.size > maxSize) {
      const limitMB = formatUploadLimitMB(maxSize);
      throw new BadRequestException(
        `File size exceeds the ${limitMB}MB limit for ${fileType}`,
      );
    }
  }

  private generateS3Key(
    fileType: FileType,
    userId: string,
    fileId: string,
    originalName: string,
  ): string {
    const extension = originalName.split('.').pop()?.toLowerCase() || '';
    const timestamp = Date.now();
    return `${fileType}/${userId}/${timestamp}-${fileId}.${extension}`;
  }
}
