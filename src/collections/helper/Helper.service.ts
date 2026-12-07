import { createHmac } from 'crypto';
import { FileType } from '@prisma/client';
import { FileSpecDto } from '../dto/create-collection.dto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { UploadService } from 'src/upload/upload.service';
import { SystemConfigService } from 'src/admin/system-config/system-config.service';
import {
  assertAllowedUploadType,
  DIRECT_UPLOAD_HARD_LIMIT_BYTES,
} from 'src/upload/upload-policy';

const FILE_TYPE_CONFIG_KEYS: Record<string, string> = {
  [FileType.POST_IMAGE]: 'upload.maxSize.postImage',
  [FileType.POST_VIDEO]: 'upload.maxSize.postVideo',
  [FileType.DOCUMENT]: 'upload.maxSize.document',
  [FileType.PROFILE_IMAGE]: 'upload.maxSize.profileImage',
  [FileType.BANNER_IMAGE]: 'upload.maxSize.bannerImage',
};

@Injectable()
export class HelperService {
  constructor(
    private readonly uploadService: UploadService,
    private readonly systemConfigService: SystemConfigService,
  ) {}

  public async validateFileSpec(fileSpec: FileSpecDto, fileType: FileType) {
    assertAllowedUploadType(fileSpec.name, fileSpec.type, fileType as any);
    if (!Number.isSafeInteger(fileSpec.size) || fileSpec.size <= 0) {
      throw new BadRequestException(
        'File size must be a positive whole number of bytes',
      );
    }
    const configKey = FILE_TYPE_CONFIG_KEYS[fileType];
    const configuredMaxSize = configKey
      ? await this.systemConfigService.getMaxFileSize(configKey)
      : 2 * 1024 * 1024;
    if (!Number.isFinite(configuredMaxSize) || configuredMaxSize <= 0) {
      throw new BadRequestException('Upload size policy is unavailable');
    }
    const maxSize = Math.min(
      configuredMaxSize,
      DIRECT_UPLOAD_HARD_LIMIT_BYTES[fileType],
    );

    if (fileSpec.size > maxSize) {
      const limitMB = (maxSize / (1024 * 1024)).toFixed(1);
      throw new BadRequestException(
        `File ${fileSpec.name} exceeds the ${limitMB}MB limit for ${fileType}`,
      );
    }

    const allowedMimes = {
      [FileType.POST_IMAGE]: [
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/gif',
      ],
      [FileType.POST_VIDEO]: ['video/mp4', 'video/webm', 'video/quicktime'],
      [FileType.DOCUMENT]: ['application/pdf'],
      [FileType.PROFILE_IMAGE]: ['image/jpeg', 'image/png', 'image/webp'],
      [FileType.BANNER_IMAGE]: [
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/gif',
      ],
    };

    if (!allowedMimes[fileType]?.includes(fileSpec.type)) {
      throw new BadRequestException(
        `File type ${fileSpec.type} not allowed for ${fileType}`,
      );
    }
  }

  public determineFileType(mimeType: string, hint?: FileType): FileType {
    if (hint) return hint;

    if (mimeType.startsWith('image/')) return FileType.POST_IMAGE;
    if (mimeType.startsWith('video/')) return FileType.POST_VIDEO;
    if (mimeType === 'application/pdf') return FileType.DOCUMENT;

    return FileType.POST_IMAGE; // fallback
  }

  public determineFileTypeFromKey(s3Key: string): FileType {
    if (s3Key.startsWith('POST_IMAGE/')) return FileType.POST_IMAGE;
    if (s3Key.startsWith('POST_VIDEO/')) return FileType.POST_VIDEO;
    if (s3Key.startsWith('DOCUMENT/')) return FileType.DOCUMENT;
    return FileType.POST_IMAGE;
  }

  public generateS3Key(
    fileType: FileType,
    userId: string,
    fileId: string,
    originalName: string,
  ): string {
    const extension = originalName.split('.').pop()?.toLowerCase() || '';
    const timestamp = Date.now();
    return `${fileType}/${userId}/${timestamp}-${fileId}.${extension}`;
  }

  public async createPresignedUrl(
    userId: string,
    originalName: string,
    fileType: FileType,
    options?: { collectionId?: string; orderIndex?: number },
  ) {
    return this.uploadService.createPresignedUpload(
      userId,
      originalName,
      fileType as any,
      undefined,
      options,
    );
  }

  public async verifyS3Object(s3Key: string): Promise<boolean> {
    return this.uploadService.verifyObjectExists(s3Key);
  }

  public hashIP(ip: string): string | null {
    const value = String(ip ?? '').trim();
    if (!value) return null;
    const pepper =
      process.env.VIEW_IP_HASH_SECRET || process.env.JWT_ACCESS_SECRET || '';
    if (!pepper) return null;
    return createHmac('sha256', pepper)
      .update(value)
      .digest('hex')
      .slice(0, 32);
  }
}
