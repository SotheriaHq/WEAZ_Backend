import { StoreService } from './store.service';

describe('size chart asset authority', () => {
  const fileId = '00000000-0000-4000-8000-000000000001';
  function harness(asset: unknown) {
    const signer = jest.fn().mockResolvedValue('https://example.invalid/signed');
    const service: any = Object.assign(Object.create(StoreService.prototype), {
      prisma: { storeSizeChartAsset: { findUnique: jest.fn().mockResolvedValue(asset) } },
      uploadService: { getTemporarySignedDisplayUrl: signer },
    });
    return { service, signer };
  }
  it('refuses legacy policy pointers with no server-created brand asset association', async () => {
    const { service, signer } = harness(null);
    expect(await service.resolveSizeChartUrl('brand', fileId)).toBeNull();
    expect(signer).not.toHaveBeenCalled();
  });
  it('refuses verification documents even with a corrupt asset association', async () => {
    const { service, signer } = harness({ file: { fileType: 'BRAND_VERIFICATION', mimeType: 'application/pdf' } });
    expect(await service.resolveSizeChartUrl('brand', fileId)).toBeNull();
    expect(signer).not.toHaveBeenCalled();
  });
  it('signs only a usable raster associated with the authorized brand', async () => {
    const { service, signer } = harness({ file: { id: fileId, fileType: 'POST_IMAGE', mimeType: 'image/png', s3Key: 'chart', processingStatus: 'READY' } });
    expect(await service.resolveSizeChartUrl('brand', fileId)).toBe('https://example.invalid/signed');
    expect(signer).toHaveBeenCalledTimes(1);
  });
  it('does not promote an arbitrary historical policy file pointer into an asset grant', async () => {
    const { service } = harness(null);
    service.prisma.storePolicy = { findUnique: jest.fn().mockResolvedValue({ sizeChart: { fileUploadId: fileId, url: 'https://example.invalid/private.pdf' } }) };
    const result = await service.normalizeSizeChart('owner', 'brand', { url: 'https://example.invalid/private.pdf' });
    expect(result.fileUploadId).toBeUndefined();
  });

});
