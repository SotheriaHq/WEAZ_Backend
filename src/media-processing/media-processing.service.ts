import { Injectable, BadRequestException } from '@nestjs/common';
import type sharpTypes from 'sharp';
import { createRequire } from 'node:module';
import type { Metadata } from 'sharp';
import {
  SECURE_IMAGE_OPTIONS,
  assertSafeImageMetadata,
} from './image-content-security';
const sharp = createRequire(__filename)('sharp') as typeof sharpTypes;
import { encodeTinyImagePreview, type TinyImagePreview } from './tiny-image-preview';
import {
  IMAGE_VARIANT_PROFILES,
  IMAGE_MIME_TYPES,
  type VariantKind,
} from './variant-profile.config';

export interface ImageProbe {
  width: number | null;
  height: number | null;
  hasAlpha: boolean;
  isAnimated: boolean;
  orientation: number | null;
  colorSpace: string | null;
  format: string | null;
}

export interface EncodedVariant {
  kind: VariantKind;
  format: 'AVIF' | 'WEBP' | 'JPEG' | 'PNG';
  width: number;
  height: number;
  quality: number;
  buffer: Buffer;
  ext: string;
  mimeType: string;
}

export interface PreviewJpeg {
  width: number;
  height: number;
  buffer: Buffer;
  mimeType: 'image/jpeg';
}

const HEIC_FTYP_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
]);
const AVIF_ENCODER_EFFORT = 4;
const WEBP_ENCODER_EFFORT = 4;
const UPLOAD_JPEG_QUALITIES = [95, 90, 85, 80];
const LARGE_PHOTO_PIXELS = 8_000_000;
const LARGE_UPLOAD_JPEG_QUALITIES = [...UPLOAD_JPEG_QUALITIES, 70, 60];
const LAST_RESORT_JPEG_QUALITIES = [70, 60, 50, 40];
const MAX_CONCURRENT_UPLOAD_ENCODES = 2;

@Injectable()
export class MediaProcessingService {
  private readonly maxMegapixels = 50;
  private activeUploadEncodes = 0;
  private readonly uploadEncodeWaiters: Array<() => void> = [];

  async buildTinyImagePreview(thumb: Buffer): Promise<TinyImagePreview> {
    const { data, info } = await sharp(thumb, { ...SECURE_IMAGE_OPTIONS, animated: false })
      .timeout({ seconds: 2 })
      .resize({ width: 32, height: 32, fit: 'inside', withoutEnlargement: true })
      .toColourspace('srgb')
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error('Unexpected preview channels');
    return encodeTinyImagePreview(data, info.width, info.height);
  }

  isSupportedImageMime(mimeType: string): boolean {
    return IMAGE_MIME_TYPES.has(String(mimeType || '').toLowerCase());
  }

  private hasHeicFtypBrand(
    buffer: Buffer,
    start: number,
    end: number,
  ): boolean {
    if (start < 0 || end > buffer.length || end - start !== 4) return false;
    return HEIC_FTYP_BRANDS.has(
      buffer.toString('ascii', start, end).toLowerCase(),
    );
  }

  isHeicLikeBuffer(buffer: Buffer): boolean {
    if (!buffer || buffer.length < 12) return false;
    if (buffer.toString('ascii', 4, 8) !== 'ftyp') return false;
    if (this.hasHeicFtypBrand(buffer, 8, 12)) return true;

    const declaredBoxSize = buffer.readUInt32BE(0);
    const scanLimit = Math.min(
      buffer.length,
      declaredBoxSize >= 16 ? declaredBoxSize : 64,
      64,
    );
    for (let offset = 16; offset + 4 <= scanLimit; offset += 4) {
      if (this.hasHeicFtypBrand(buffer, offset, offset + 4)) return true;
    }
    return false;
  }

  private isSharpHeifPluginError(error: unknown): boolean {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : '';
    return (
      /heif/i.test(message) ||
      /compression format has not been built in/i.test(message)
    );
  }

  private unsupportedImageFormatException(): BadRequestException {
    return new BadRequestException('Unsupported or unreadable image format');
  }

  private async decodeHeicToPngBuffer(buffer: Buffer): Promise<Buffer> {
    try {
      return Buffer.from(await this.convertHeicToPng(buffer));
    } catch {
      throw this.unsupportedImageFormatException();
    }
  }

  async toDecodableImageBuffer(buffer: Buffer): Promise<Buffer> {
    if (this.isHeicLikeBuffer(buffer)) {
      try {
        assertSafeImageMetadata(
          await sharp(buffer, SECURE_IMAGE_OPTIONS).metadata(),
        );
      } catch {
        throw this.unsupportedImageFormatException();
      }
      return this.decodeHeicToPngBuffer(buffer);
    }

    let metadata: Metadata;
    try {
      metadata = await sharp(buffer, SECURE_IMAGE_OPTIONS).metadata();
    } catch {
      throw this.unsupportedImageFormatException();
    }
    assertSafeImageMetadata(metadata);
    if (metadata.format === 'heif') {
      return this.decodeHeicToPngBuffer(buffer);
    }
    return buffer;
  }

  private async convertHeicToPng(buffer: Buffer): Promise<ArrayBuffer> {
    type HeicConvert = (options: {
      buffer: Buffer | Uint8Array;
      format: 'JPEG' | 'PNG';
      quality?: number;
    }) => Promise<ArrayBuffer>;

    const heicModule = (await import('heic-convert')) as unknown;
    const convert: HeicConvert =
      typeof heicModule === 'function'
        ? (heicModule as HeicConvert)
        : (heicModule as { default: HeicConvert }).default;

    return convert({ buffer, format: 'PNG' });
  }

  async probeImage(buffer: Buffer): Promise<ImageProbe> {
    const metadata = await sharp(buffer, SECURE_IMAGE_OPTIONS).metadata();
    assertSafeImageMetadata(metadata);
    const rawWidth = metadata.width ?? null;
    const rawHeight = metadata.height ?? null;
    const rotated =
      typeof metadata.orientation === 'number' &&
      metadata.orientation >= 5 &&
      metadata.orientation <= 8;
    const frameHeight = metadata.pageHeight ?? rawHeight;
    const width = rotated ? frameHeight : rawWidth;
    const height = rotated ? rawWidth : frameHeight;

    if (rawWidth && rawHeight) {
      const megapixels = (rawWidth * rawHeight) / 1_000_000;
      if (megapixels > this.maxMegapixels) {
        throw new BadRequestException('Image dimensions are too large');
      }
    }

    return {
      width,
      height,
      hasAlpha: Boolean(metadata.hasAlpha),
      isAnimated: (metadata.pages ?? 1) > 1,
      orientation:
        typeof metadata.orientation === 'number' ? metadata.orientation : null,
      colorSpace: typeof metadata.space === 'string' ? metadata.space : null,
      format: typeof metadata.format === 'string' ? metadata.format : null,
    };
  }

  async generateVariants(
    sourceBuffer: Buffer,
    options: { mimeType: string; textHeavy?: boolean },
  ): Promise<EncodedVariant[]> {
    const variants: EncodedVariant[] = [];
    for await (const variant of this.generateVariantsIter(
      sourceBuffer,
      options,
    ))
      variants.push(variant);
    return variants;
  }

  async *generateVariantsIter(
    sourceBuffer: Buffer,
    options: { mimeType: string; textHeavy?: boolean },
  ): AsyncGenerator<EncodedVariant> {
    const buffer = await this.toDecodableImageBuffer(sourceBuffer);
    const probe = await this.probeImage(buffer);
    if (!probe.width || !probe.height) {
      throw new BadRequestException('Unable to detect image dimensions');
    }

    if (probe.isAnimated) {
      return;
    }

    const outputFormat = this.pickPrimaryFormat(
      options.mimeType,
      probe.hasAlpha,
    );

    for (const profile of IMAGE_VARIANT_PROFILES) {
      const resized = sharp(buffer, {
        ...SECURE_IMAGE_OPTIONS,
        animated: false,
      })
        .timeout({ seconds: 10 })
        .rotate()
        .withIccProfile('srgb')
        .resize({
          width: Math.min(profile.maxWidth, probe.width),
          withoutEnlargement: true,
        });

      const qualityBump = options.textHeavy ? 4 : 0;
      const quality = Math.min(95, profile.quality + qualityBump);

      if (outputFormat === 'AVIF') {
        const avifQuality = Math.min(95, profile.avifQuality + qualityBump);
        const out = await resized
          .avif({
            quality: avifQuality,
            effort: AVIF_ENCODER_EFFORT,
            tune: 'psnr',
            chromaSubsampling: '4:4:4',
          })
          .toBuffer({ resolveWithObject: true });
        yield {
          kind: profile.kind,
          format: 'AVIF',
          width: out.info.width,
          height: out.info.height,
          quality: avifQuality,
          buffer: out.data,
          ext: 'avif',
          mimeType: 'image/avif',
        };
        const webp = await resized
          .webp({
            quality,
            effort: WEBP_ENCODER_EFFORT,
            nearLossless: !probe.hasAlpha,
            lossless: probe.hasAlpha,
            exact: true,
            alphaQuality: 100,
          })
          .toBuffer({ resolveWithObject: true });
        yield {
          kind: profile.kind,
          format: 'WEBP',
          width: webp.info.width,
          height: webp.info.height,
          quality,
          buffer: webp.data,
          ext: 'webp',
          mimeType: 'image/webp',
        };
        continue;
      }

      if (outputFormat === 'PNG') {
        const png = await resized
          .png({
            compressionLevel: 9,
            adaptiveFiltering: true,
            palette: false,
          })
          .toBuffer({ resolveWithObject: true });
        yield {
          kind: profile.kind,
          format: 'PNG',
          width: png.info.width,
          height: png.info.height,
          quality: 100,
          buffer: png.data,
          ext: 'png',
          mimeType: 'image/png',
        };
        const webp = await resized
          .webp({
            quality: Math.max(80, quality),
            effort: WEBP_ENCODER_EFFORT,
            nearLossless: !probe.hasAlpha,
            lossless: probe.hasAlpha,
            exact: true,
            alphaQuality: 100,
          })
          .toBuffer({ resolveWithObject: true });
        yield {
          kind: profile.kind,
          format: 'WEBP',
          width: webp.info.width,
          height: webp.info.height,
          quality: probe.hasAlpha ? 100 : Math.max(80, quality),
          buffer: webp.data,
          ext: 'webp',
          mimeType: 'image/webp',
        };
        continue;
      }

      const webp = await resized
        .webp({
          quality,
          effort: WEBP_ENCODER_EFFORT,
          nearLossless: true,
          exact: true,
        })
        .toBuffer({ resolveWithObject: true });
      yield {
        kind: profile.kind,
        format: 'WEBP',
        width: webp.info.width,
        height: webp.info.height,
        quality,
        buffer: webp.data,
        ext: 'webp',
        mimeType: 'image/webp',
      };

      const jpegQuality =
        profile.jpegFallbackQuality ?? Math.min(90, quality + 2);
      const jpeg = await resized
        .jpeg({
          quality: jpegQuality,
          mozjpeg: true,
          chromaSubsampling: '4:4:4',
        })
        .toBuffer({ resolveWithObject: true });
      yield {
        kind: profile.kind,
        format: 'JPEG',
        width: jpeg.info.width,
        height: jpeg.info.height,
        quality: jpegQuality,
        buffer: jpeg.data,
        ext: 'jpg',
        mimeType: 'image/jpeg',
      };
    }
  }

  async generatePreviewJpeg(
    sourceBuffer: Buffer,
    options: {
      maxWidth?: number;
      quality?: number;
      maxBytes?: number;
      targetBytes?: number;
    } = {},
  ): Promise<PreviewJpeg> {
    let buffer = await this.toDecodableImageBuffer(sourceBuffer);
    try {
      return await this.encodePreviewJpeg(buffer, options);
    } catch (error) {
      if (
        buffer === sourceBuffer &&
        (this.isHeicLikeBuffer(sourceBuffer) ||
          this.isSharpHeifPluginError(error))
      ) {
        buffer = await this.decodeHeicToPngBuffer(sourceBuffer);
        return this.encodePreviewJpeg(buffer, options);
      }
      throw error;
    }
  }

  private async encodePreviewJpeg(
    buffer: Buffer,
    options: {
      maxWidth?: number;
      quality?: number;
      maxBytes?: number;
      targetBytes?: number;
    },
  ): Promise<PreviewJpeg> {
    const probe = await this.probeImage(buffer);
    if (!probe.width || !probe.height) {
      throw new BadRequestException('Unable to detect image dimensions');
    }
    if (options.targetBytes !== undefined) {
      return this.encodeUploadJpeg(
        buffer,
        probe.width * probe.height,
        options.targetBytes,
        options.maxBytes,
      );
    }

    const maxWidth = Math.max(320, Math.min(options.maxWidth ?? 1200, 2048));
    const maxBytes =
      typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
        ? Math.max(100 * 1024, Math.min(options.maxBytes, 8 * 1024 * 1024))
        : undefined;
    const minQuality = 90;
    const minWidth = 360;
    let quality = Math.max(minQuality, Math.min(options.quality ?? 99, 99));
    let width = Math.min(maxWidth, probe.width);

    for (let attempt = 0; attempt < 14; attempt += 1) {
      const resized = await sharp(buffer, {
        ...SECURE_IMAGE_OPTIONS,
        animated: false,
      })
        .timeout({ seconds: 10 })
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:4:4' })
        .toBuffer({ resolveWithObject: true });

      if (!maxBytes || resized.data.length <= maxBytes) {
        return {
          width: resized.info.width,
          height: resized.info.height,
          buffer: resized.data,
          mimeType: 'image/jpeg',
        };
      }

      const nextWidth = Math.max(minWidth, Math.round(width * 0.82));
      if (nextWidth < width) {
        width = nextWidth;
        continue;
      }

      if (quality > minQuality) {
        quality = Math.max(minQuality, quality - 2);
        continue;
      }

      break;
    }

    throw new BadRequestException(
      'Unable to encode image preview under size limit',
    );
  }

  private async acquireUploadEncode() {
    if (this.activeUploadEncodes < MAX_CONCURRENT_UPLOAD_ENCODES) {
      this.activeUploadEncodes += 1;
      return;
    }
    await new Promise<void>((resolve) =>
      this.uploadEncodeWaiters.push(resolve),
    );
  }

  private releaseUploadEncode() {
    const next = this.uploadEncodeWaiters.shift();
    if (next) next();
    else this.activeUploadEncodes -= 1;
  }

  private async encodeUploadJpeg(
    buffer: Buffer,
    pixels: number,
    targetBytes: number,
    maxBytes: number = targetBytes,
  ): Promise<PreviewJpeg> {
    const clamp = (bytes: number) =>
      Math.max(100 * 1024, Math.min(bytes, 8 * 1024 * 1024));
    const ceiling = clamp(maxBytes);
    const target = Math.min(clamp(targetBytes), ceiling);
    const encode = (quality: number) =>
      sharp(buffer, { ...SECURE_IMAGE_OPTIONS, animated: false })
        .timeout({ seconds: 30 })
        .rotate()
        .jpeg({ quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
    type Encoded = Awaited<ReturnType<typeof encode>>;
    const toPreview = ({ data, info }: Encoded): PreviewJpeg => ({
      width: info.width,
      height: info.height,
      buffer: data,
      mimeType: 'image/jpeg',
    });

    await this.acquireUploadEncode();
    try {
      const qualities =
        pixels >= LARGE_PHOTO_PIXELS
          ? LARGE_UPLOAD_JPEG_QUALITIES
          : UPLOAD_JPEG_QUALITIES;
      const floorRung = qualities.length - 1;
      let fit: Encoded | null = null;
      let atFloor: Encoded | null = null;
      let low = 0;
      let high = floorRung;
      for (
        let rung = Math.floor(high / 2);
        low <= high;
        rung = Math.floor((low + high) / 2)
      ) {
        const encoded = await encode(qualities[rung]);
        if (encoded.data.length <= target) {
          fit = encoded;
          high = rung - 1;
        } else {
          if (rung === floorRung) atFloor = encoded;
          low = rung + 1;
        }
      }
      if (fit) return toPreview(fit);
      if (atFloor && atFloor.data.length <= ceiling) return toPreview(atFloor);
      for (const quality of LAST_RESORT_JPEG_QUALITIES) {
        if (quality >= qualities[floorRung]) continue;
        const encoded = await encode(quality);
        if (encoded.data.length <= ceiling) return toPreview(encoded);
      }
    } finally {
      this.releaseUploadEncode();
    }
    throw new BadRequestException(
      'This image is too detailed to fit the upload limit. Choose a smaller original.',
    );
  }

  private pickPrimaryFormat(
    mimeType: string,
    hasAlpha: boolean,
  ): 'AVIF' | 'PNG' | 'WEBP' {
    const normalized = String(mimeType || '').toLowerCase();
    if (normalized.includes('png') || hasAlpha) {
      return 'PNG';
    }
    if (normalized.includes('gif')) {
      return 'WEBP';
    }
    return 'AVIF';
  }
}
