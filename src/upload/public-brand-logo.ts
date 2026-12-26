import { ownerInGoodStandingWhere } from 'src/brands/permissions/owner-standing';
import { resourceUuid } from 'src/common/content-audience';

export type PublicBrandLogoReference = { brandId: string; ownerId: string; logo: string };
export type PublicBrandLogoAsset = { fileId: string; displayUrl: string; width: number | null; height: number | null };

export function isPublicBrandLogoReference(value: PublicBrandLogoReference): boolean {
  return resourceUuid.test(value.brandId) && resourceUuid.test(value.ownerId) &&
    typeof value.logo === 'string' && value.logo.length > 0 && value.logo.length <= 4096 &&
    value.logo === value.logo.trim();
}

export function currentPublicBrandLogoWhere(ids: string[]) {
  return { id: { in: ids }, isStoreOpen: true, owner: { ...ownerInGoodStandingWhere(), deactivatedAt: null } };
}

export function matchesPublicBrandLogo(brand: { ownerId: string; logo: string | null }, file: {
  userId: string; s3Url: string; s3Key: string; fileType: string; mimeType: string;
  processingStatus: string; originalDeletedAt: Date | null;
}): boolean {
  return Boolean(brand.logo && brand.logo === file.s3Url && brand.ownerId === file.userId &&
    file.fileType === 'PROFILE_IMAGE' && file.mimeType?.startsWith('image/') &&
    file.processingStatus === 'READY' && file.originalDeletedAt === null && file.s3Key?.trim());
}
