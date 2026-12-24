import { BadRequestException } from '@nestjs/common';
import type sharpTypes from 'sharp';
import { createRequire } from 'node:module';
const runtimeRequire = createRequire(__filename);
const sharp = runtimeRequire('sharp') as typeof sharpTypes;
import { MediaProcessingService } from './media-processing.service';
import { encodeTinyImagePreview } from './tiny-image-preview';

describe('MediaProcessingService', () => {
  let service: MediaProcessingService;

  const makeNoisyJpeg = async (width: number, height: number) => {
    const raw = Buffer.alloc(width * height * 3);
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = Math.floor(Math.random() * 256);
    }
    return sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 95 })
      .toBuffer();
  };

  const makeFakeHeicBuffer = () => {
    const buffer = Buffer.alloc(32);
    buffer.write('ftyp', 4, 'ascii');
    buffer.write('heic', 8, 'ascii');
    return buffer;
  };

  const makeCompatibleBrandHeicBuffer = () => {
    const buffer = Buffer.alloc(32);
    buffer.writeUInt32BE(32, 0);
    buffer.write('ftyp', 4, 'ascii');
    buffer.write('qt  ', 8, 'ascii');
    buffer.writeUInt32BE(0, 12);
    buffer.write('heic', 16, 'ascii');
    buffer.write('mif1', 20, 'ascii');
    return buffer;
  };

  beforeEach(() => {
    service = new MediaProcessingService();
  });

  // Reference hashes generated from synthetic RGB using the official Wolt C encoder at
  // https://github.com/woltapp/blurhash/commit/712a47f946b98c30097eb1ada086ea00b18681ec
  it.each([
    [16, 8, 'LWG@{1541]|{zpOBbHsARioMbHay', '#c75a96'],
    [8, 16, 'TmC*:_F|V[QAivk9atkXe?o%adfz', '#675682'],
    [12, 12, 'KhGutm1HngUwbDj^WSj^fN', '#c75a96'],
    [32, 32, 'KJH2$Vr#ITs;IxXScqVkiF', '#253557'],
  ] as const)('matches the pinned official BlurHash encoder on %sx%s RGB', (width, height, blurHash, dominantColor) => {
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const k = (x + y * width) * 3;
      rgb[k] = (x * 17 + y * 3 + 19) % 256;
      rgb[k+1] = (x * 5 + y * 13 + 31) % 256;
      rgb[k+2] = (x * 7 + y * 11 + 71) % 256;
    }
    expect(encodeTinyImagePreview(rgb, width, height)).toEqual({ blurHash, dominantColor });
  });

  it('samples portrait/landscape without cropping, bounds RGB size, and provides stable color', async () => {
    const portrait = await sharp({ create: { width: 100, height: 200, channels: 3, background: '#204060' } }).png().toBuffer();
    const landscape = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#204060' } }).png().toBuffer();
    const a = await service.buildTinyImagePreview(portrait), b = await service.buildTinyImagePreview(landscape);
    expect(a.blurHash[0]).toBe('T');
    expect(b.blurHash[0]).toBe('L');
    expect(a.dominantColor).toBe('#204060');
    expect(b.dominantColor).toBe('#204060');
    expect(() => encodeTinyImagePreview(new Uint8Array(33*32*3), 33, 32)).toThrow('Invalid bounded RGB preview');
  });

  it('encodes decodable AVIF and WebP variants without enlarging the source', async () => {
    const source = await makeNoisyJpeg(48, 32);
    const variants = await service.generateVariants(source, {
      mimeType: 'image/jpeg',
    });
    expect(variants.some((variant) => variant.format === 'AVIF')).toBe(true);
    expect(variants.some((variant) => variant.format === 'WEBP')).toBe(true);
    for (const variant of variants) {
      const metadata = await sharp(variant.buffer).metadata();
      expect(metadata.width).toBe(variant.width);
      expect(metadata.height).toBe(variant.height);
      expect(variant.width).toBeLessThanOrEqual(48);
      expect(variant.height).toBeLessThanOrEqual(32);
    }
  }, 30_000);

  it('retains fine coloured fabric detail in the actual display variants', async () => {
    const { fixture, metrics } = runtimeRequire(
      '../../scripts/benchmark-image-quality.cjs',
    );
    const input = fixture('weave', 256, 384);
    const source = await sharp(input.pixels, { raw: input })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer();
    const reference = await sharp(source).raw().toBuffer();
    const variants = await service.generateVariants(source, {
      mimeType: 'image/jpeg',
    });
    for (const format of ['WEBP', 'AVIF']) {
      const detail = variants.find(
        (variant) => variant.kind === 'DETAIL' && variant.format === format,
      )!;
      const decoded = await sharp(detail.buffer).removeAlpha().raw().toBuffer();
      expect(
        metrics(reference, decoded, 256, 384, 3).rgbSsim8x8,
      ).toBeGreaterThan(0.95);
    }
  }, 30_000);

  it('preserves every RGBA value in transparent display images', async () => {
    const { fixture } = runtimeRequire(
      '../../scripts/benchmark-image-quality.cjs',
    );
    const input = fixture('alpha', 48, 64);
    const source = await sharp(input.pixels, { raw: input }).png().toBuffer();
    const variants = await service.generateVariants(source, {
      mimeType: 'image/png',
    });
    for (const format of ['PNG', 'WEBP']) {
      const detail = variants.find(
        (variant) => variant.kind === 'DETAIL' && variant.format === format,
      )!;
      const decoded = await sharp(detail.buffer).ensureAlpha().raw().toBuffer();
      expect(decoded).toEqual(input.pixels);
    }
  }, 30_000);

  it('keeps resized PNG full-colour rather than quantising it to a palette', async () => {
    const { fixture } = runtimeRequire(
      '../../scripts/benchmark-image-quality.cjs',
    );
    const input = fixture('alpha', 512, 768);
    const source = await sharp(input.pixels, { raw: input }).png().toBuffer();
    const expected = await sharp(source)
      .rotate()
      .withIccProfile('srgb')
      .resize({ width: 256, withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer();
    for await (const variant of service.generateVariantsIter(source, {
      mimeType: 'image/png',
    })) {
      expect(variant.kind).toBe('AVATAR');
      expect(variant.format).toBe('PNG');
      expect((await sharp(variant.buffer).metadata()).isPalette).toBe(false);
      expect(
        await sharp(variant.buffer).ensureAlpha().raw().toBuffer(),
      ).toEqual(expected);
      break;
    }
  }, 30_000);

  it('uses oriented dimensions and strips EXIF while keeping the colour profile', async () => {
    const source = await sharp({
      create: { width: 48, height: 32, channels: 3, background: '#bb3344' },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await service.probeImage(source)).toMatchObject({
      width: 32,
      height: 48,
    });
    const variants = await service.generateVariants(source, {
      mimeType: 'image/jpeg',
    });
    for (const variant of variants) {
      const metadata = await sharp(variant.buffer).metadata();
      expect(metadata).toMatchObject({ width: 32, height: 48 });
      expect(metadata.exif).toBeUndefined();
      expect(metadata.icc).toBeDefined();
    }
  }, 30_000);

  describe('isHeicLikeBuffer', () => {
    it('detects HEIC ftyp brands', () => {
      expect(service.isHeicLikeBuffer(makeFakeHeicBuffer())).toBe(true);
    });

    it('detects HEIC compatible brands when major brand is generic', () => {
      expect(service.isHeicLikeBuffer(makeCompatibleBrandHeicBuffer())).toBe(
        true,
      );
    });

    it('rejects JPEG and short buffers', async () => {
      const jpeg = await makeNoisyJpeg(32, 32);
      expect(service.isHeicLikeBuffer(jpeg)).toBe(false);
      expect(service.isHeicLikeBuffer(Buffer.alloc(4))).toBe(false);
    });
  });

  describe('toDecodableImageBuffer', () => {
    it('passes sharp-decodable buffers through untouched', async () => {
      const jpeg = await makeNoisyJpeg(32, 32);
      await expect(service.toDecodableImageBuffer(jpeg)).resolves.toBe(jpeg);
    });

    it('converts HEIC-branded buffers after bounded container metadata validation', async () => {
      const jpeg = await makeNoisyJpeg(32, 32);
      const jpegArrayBuffer = jpeg.buffer.slice(
        jpeg.byteOffset,
        jpeg.byteOffset + jpeg.byteLength,
      ) as ArrayBuffer;
      const convertSpy = jest
        .spyOn(
          service as unknown as {
            convertHeicToPng: (buf: Buffer) => Promise<ArrayBuffer>;
          },
          'convertHeicToPng',
        )
        .mockResolvedValue(jpegArrayBuffer);
      const metadataSpy = jest
        .spyOn(sharp.prototype, 'metadata')
        .mockResolvedValueOnce({
          format: 'heif',
          width: 32,
          height: 32,
        } as any);
      try {
        await expect(
          service.toDecodableImageBuffer(makeFakeHeicBuffer()),
        ).resolves.toEqual(jpeg);
        expect(convertSpy).toHaveBeenCalledTimes(1);
      } finally {
        convertSpy.mockRestore();
        metadataSpy.mockRestore();
      }
    });

    it('rejects malformed HEIC-branded buffers as bad input', async () => {
      await expect(
        service.toDecodableImageBuffer(makeFakeHeicBuffer()),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects non-HEIC garbage as bad input', async () => {
      await expect(
        service.toDecodableImageBuffer(Buffer.alloc(64, 0x41)),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('generatePreviewJpeg', () => {
    it('produces a JPEG preview capped at maxWidth', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      const preview = await service.generatePreviewJpeg(jpeg, {
        maxWidth: 800,
        quality: 82,
      });
      expect(preview.mimeType).toBe('image/jpeg');
      expect(preview.width).toBeLessThanOrEqual(800);
      expect(preview.buffer.length).toBeGreaterThan(0);
    }, 30_000);

    it('steps quality/size down until the output fits maxBytes', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      const capBytes = 150 * 1024;
      const preview = await service.generatePreviewJpeg(jpeg, {
        maxWidth: 1600,
        quality: 82,
        maxBytes: capBytes,
      });
      expect(preview.buffer.length).toBeLessThanOrEqual(capBytes);
    }, 30_000);

    it('keeps reducing dimensions until the output fits a strict maxBytes cap', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      const capBytes = 100 * 1024;
      const preview = await service.generatePreviewJpeg(jpeg, {
        maxWidth: 1600,
        quality: 82,
        maxBytes: capBytes,
      });
      expect(preview.buffer.length).toBeLessThanOrEqual(capBytes);
    }, 30_000);

    it('keeps every pixel when the JPEG will be the upload, whatever maxWidth says', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      const upload = await service.generatePreviewJpeg(jpeg, {
        maxWidth: 800,
        quality: 99,
        maxBytes: 2 * 1024 * 1024,
        targetBytes: 1024 * 1024,
      });
      expect(upload.width).toBe(1600);
      expect(upload.height).toBe(1200);
      expect(upload.buffer.length).toBeLessThanOrEqual(1024 * 1024);
    }, 30_000);

    it('lowers quality rather than dimensions to reach a tight upload budget', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      const generous = await service.generatePreviewJpeg(jpeg, {
        maxBytes: 8 * 1024 * 1024,
        targetBytes: 8 * 1024 * 1024,
      });
      const tight = await service.generatePreviewJpeg(jpeg, {
        maxBytes: Math.floor(generous.buffer.length * 0.6),
        targetBytes: Math.floor(generous.buffer.length * 0.6),
      });
      expect(tight.buffer.length).toBeLessThan(generous.buffer.length * 0.6);
      expect([tight.width, tight.height]).toEqual([1600, 1200]);
    }, 60_000);

    it('refuses an upload it cannot fit instead of resizing it', async () => {
      const jpeg = await makeNoisyJpeg(1600, 1200);
      await expect(
        service.generatePreviewJpeg(jpeg, {
          maxBytes: 100 * 1024,
          targetBytes: 100 * 1024,
        }),
      ).rejects.toThrow('too detailed');
    }, 60_000);

    it('holds concurrent upload encodes to two and frees a slot on failure', async () => {
      const svc = new MediaProcessingService() as any;
      await svc.acquireUploadEncode();
      await svc.acquireUploadEncode();
      let thirdStarted = false;
      const third = svc.acquireUploadEncode().then(() => {
        thirdStarted = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(thirdStarted).toBe(false);
      svc.releaseUploadEncode();
      await third;
      expect(thirdStarted).toBe(true);
      expect(svc.activeUploadEncodes).toBe(2);
    });

    it('rejects undecodable input', async () => {
      await expect(
        service.generatePreviewJpeg(Buffer.alloc(64, 0x41)),
      ).rejects.toBeDefined();
    });

    it('rejects images with undetectable dimensions', async () => {
      const svc = new MediaProcessingService();
      jest.spyOn(svc, 'probeImage').mockResolvedValue({
        width: null,
        height: null,
        hasAlpha: false,
        isAnimated: false,
        orientation: null,
        colorSpace: null,
        format: null,
      });
      const jpeg = await makeNoisyJpeg(32, 32);
      await expect(svc.generatePreviewJpeg(jpeg)).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
