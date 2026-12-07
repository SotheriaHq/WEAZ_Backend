import { BrandVerificationStatus } from '@prisma/client';
import { ownerInGoodStanding } from '../brands/permissions/owner-standing';

export const VERIFIED_BADGE_EXPLANATION_PATH = '/help/verified-badge';

export const BRAND_NOT_VERIFIED_CODE = 'BRAND_NOT_VERIFIED';

export const BRAND_ORDER_VERIFICATION_MESSAGE =
  'Orders are off — this brand is not verified yet.';

export const BRAND_ORDER_VERIFICATION_NUDGE_MESSAGE =
  'A shopper just tried to order from your store, but orders are locked until you complete store verification. Verify now to start taking orders.';

export const isBrandStoreVerified = (
  verificationStatus?: BrandVerificationStatus | null,
): boolean => verificationStatus === BrandVerificationStatus.APPROVED;

type BrandVerificationTruthInput = {
  verificationStatus?: BrandVerificationStatus | null;
  isStoreOpen?: boolean | null;
  ownerStatus?: string | null;
  ownerSuspendedReason?: string | null;
  ownerDeactivatedAt?: Date | null;
};

export type BrandVerificationTruth = {
  isVerifiedBrand: boolean;
  verificationBadgeVisible: boolean;
  verificationStatus: BrandVerificationStatus;
  verifiedExplanationUrl: string | null;
};

export const getBrandVerificationTruth = (
  input: BrandVerificationTruthInput,
): BrandVerificationTruth => {
  const verificationStatus =
    input.verificationStatus ?? BrandVerificationStatus.NOT_SUBMITTED;
  const ownerIsActive = ownerInGoodStanding({
    status: input.ownerStatus ?? '',
    adminSuspendedReason: input.ownerSuspendedReason ?? null,
  });
  const verificationBadgeVisible =
    verificationStatus === BrandVerificationStatus.APPROVED &&
    Boolean(input.isStoreOpen) &&
    ownerIsActive &&
    !input.ownerDeactivatedAt;

  return {
    isVerifiedBrand: verificationBadgeVisible,
    verificationBadgeVisible,
    verificationStatus,
    verifiedExplanationUrl: VERIFIED_BADGE_EXPLANATION_PATH,
  };
};
