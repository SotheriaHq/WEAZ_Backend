import { BrandVerificationStatus, Prisma } from '@prisma/client';

export const canonicalBrandFileSelect =
  Prisma.validator<Prisma.FileUploadSelect>()({
    id: true,
    s3Url: true,
    fileName: true,
    originalName: true,
    createdAt: true,
    updatedAt: true,
  });

export const canonicalBrandProfileSelect =
  Prisma.validator<Prisma.BrandSelect>()({
    id: true,
    name: true,
    description: true,
    logo: true,
    banner: true,
    tags: true,
    country: true,
    state: true,
    city: true,
    businessType: true,
    companyLocation: true,
    socialInstagram: true,
    socialFacebook: true,
    socialTwitter: true,
    socialWebsite: true,
    contactEmail: true,
    contactEmailPublic: true,
    cacNumber: true,
    tin: true,
    ceoNin: true,
    ceoFirstName: true,
    ceoLastName: true,
    industriNumber: true,
    isStoreOpen: true,
    verificationStatus: true,
    avgRating: true,
    totalReviews: true,
  });

export type CanonicalBrandProfile = Prisma.BrandGetPayload<{
  select: typeof canonicalBrandProfileSelect;
}>;

export const publicBrandProfileSelect =
  Prisma.validator<Prisma.BrandSelect>()({
    id: true,
    name: true,
    description: true,
    logo: true,
    banner: true,
    tags: true,
    country: true,
    state: true,
    city: true,
    businessType: true,
    socialInstagram: true,
    socialFacebook: true,
    socialTwitter: true,
    socialWebsite: true,
    isStoreOpen: true,
    verificationStatus: true,
    avgRating: true,
    totalReviews: true,
  });

type PublicBrandProfileRow = Prisma.BrandGetPayload<{
  select: typeof publicBrandProfileSelect;
}>;

export type PublicBrandProfile = Omit<
  PublicBrandProfileRow,
  'verificationStatus'
>;

const publicBrandProfileFields = (
  Object.keys(publicBrandProfileSelect) as Array<keyof PublicBrandProfileRow>
).filter((field) => field !== 'verificationStatus');

export function toPublicBrandProfile(
  brand: Partial<PublicBrandProfileRow> | null | undefined,
): PublicBrandProfile | null {
  if (!brand) return null;
  return Object.fromEntries(
    publicBrandProfileFields
      .filter((field) => brand[field] !== undefined)
      .map((field) => [field, brand[field]]),
  ) as PublicBrandProfile;
}

export const PRIVATE_BRAND_IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  'cacNumber',
  'tin',
  'ceoNin',
  'ceoFirstName',
  'ceoLastName',
  'industriNumber',
]);

type LegacyBrandProfileSource = {
  brandFullName?: string | null;
  brandDescription?: string | null;
  brandCountry?: string | null;
  brandState?: string | null;
  brandCity?: string | null;
  brandTags?: string[] | null;
  brandBusinessType?: string | null;
  socialInstagram?: string | null;
  socialFacebook?: string | null;
  socialTwitter?: string | null;
  socialWebsite?: string | null;
  contactEmail?: string | null;
  contactEmailPublic?: boolean | null;
  cacNumber?: string | null;
  tin?: string | null;
  ceoNin?: string | null;
  ceoFirstName?: string | null;
  ceoLastName?: string | null;
  companyLocation?: string | null;
  industriNumber?: string | null;
  brand?: Partial<CanonicalBrandProfile> | null;
  userProfile?: {
    firstName?: string | null;
    lastName?: string | null;
    address?: string | null;
  } | null;
};

type RequiredBrandField = 'brandFullName';
type NullableBrandField =
  | 'brandDescription'
  | 'brandCountry'
  | 'brandState'
  | 'brandCity'
  | 'brandBusinessType'
  | 'socialInstagram'
  | 'socialFacebook'
  | 'socialTwitter'
  | 'socialWebsite'
  | 'cacNumber'
  | 'tin'
  | 'ceoNin'
  | 'ceoFirstName'
  | 'ceoLastName'
  | 'companyLocation'
  | 'industriNumber';

const brandFieldMap: Record<
  RequiredBrandField | NullableBrandField,
  keyof CanonicalBrandProfile
> = {
  brandFullName: 'name',
  brandDescription: 'description',
  brandCountry: 'country',
  brandState: 'state',
  brandCity: 'city',
  brandBusinessType: 'businessType',
  socialInstagram: 'socialInstagram',
  socialFacebook: 'socialFacebook',
  socialTwitter: 'socialTwitter',
  socialWebsite: 'socialWebsite',
  cacNumber: 'cacNumber',
  tin: 'tin',
  ceoNin: 'ceoNin',
  ceoFirstName: 'ceoFirstName',
  ceoLastName: 'ceoLastName',
  companyLocation: 'companyLocation',
  industriNumber: 'industriNumber',
};

function filled(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveRequiredBrandField(
  user: LegacyBrandProfileSource,
  field: RequiredBrandField,
): string {
  const brandField = brandFieldMap[field];
  return filled(user.brand?.[brandField]) ?? '';
}

export function resolveNullableBrandField(
  user: LegacyBrandProfileSource,
  field: NullableBrandField,
): string | null {
  const brandField = brandFieldMap[field];
  return filled(user.brand?.[brandField]) ?? null;
}

export function resolveBrandTags(user: LegacyBrandProfileSource): string[] {
  const brandTags = user.brand?.tags;
  if (Array.isArray(brandTags) && brandTags.length > 0) {
    return brandTags;
  }
  return [];
}

export function resolveBrandSocialLinks(user: LegacyBrandProfileSource): {
  instagram: string | null;
  facebook: string | null;
  twitter: string | null;
  website: string | null;
} {
  return {
    instagram: resolveNullableBrandField(user, 'socialInstagram'),
    facebook: resolveNullableBrandField(user, 'socialFacebook'),
    twitter: resolveNullableBrandField(user, 'socialTwitter'),
    website: resolveNullableBrandField(user, 'socialWebsite'),
  };
}

export function resolveBrandVerificationFields(
  user: LegacyBrandProfileSource,
): {
  cacNumber: string | null;
  tin: string | null;
  ceoNin: string | null;
  ceoFirstName: string | null;
  ceoLastName: string | null;
  companyLocation: string | null;
  industriNumber: string | null;
} {
  return {
    cacNumber: resolveNullableBrandField(user, 'cacNumber'),
    tin: resolveNullableBrandField(user, 'tin'),
    ceoNin: resolveNullableBrandField(user, 'ceoNin'),
    ceoFirstName: resolveNullableBrandField(user, 'ceoFirstName'),
    ceoLastName: resolveNullableBrandField(user, 'ceoLastName'),
    companyLocation: resolveNullableBrandField(user, 'companyLocation'),
    industriNumber: resolveNullableBrandField(user, 'industriNumber'),
  };
}

export const orderBrandSelect = Prisma.validator<Prisma.BrandSelect>()({
  id: true,
  name: true,
  logo: true,
  currency: true,
  contactEmail: true,
  contactEmailPublic: true,
  owner: { select: { id: true } },
});

type OrderBrandRow = Prisma.BrandGetPayload<{
  select: typeof orderBrandSelect;
}>;

export function resolvePublicBrandContactEmail(
  brand:
    | { contactEmail?: string | null; contactEmailPublic?: boolean | null }
    | null
    | undefined,
): string | null {
  return brand?.contactEmailPublic === true ? filled(brand.contactEmail) : null;
}

export function toPublicOrderBrand(brand: OrderBrandRow) {
  return {
    id: brand.id,
    name: brand.name,
    logo: brand.logo,
    currency: brand.currency,
    contactEmail: resolvePublicBrandContactEmail(brand),
    owner: { id: brand.owner?.id ?? null, userProfile: null },
  };
}

export function normalizeBrandProfileForAuthResponse(
  user: LegacyBrandProfileSource,
) {
  const socialLinks = resolveBrandSocialLinks(user);
  const verificationFields = resolveBrandVerificationFields(user);

  return {
    brandFullName: resolveRequiredBrandField(user, 'brandFullName') || null,
    brandDescription: resolveNullableBrandField(user, 'brandDescription'),
    brandCountry: resolveNullableBrandField(user, 'brandCountry'),
    brandState: resolveNullableBrandField(user, 'brandState'),
    brandCity: resolveNullableBrandField(user, 'brandCity'),
    brandTags: resolveBrandTags(user),
    brandBusinessType: resolveNullableBrandField(user, 'brandBusinessType'),
    socialInstagram: socialLinks.instagram,
    socialFacebook: socialLinks.facebook,
    socialTwitter: socialLinks.twitter,
    socialWebsite: socialLinks.website,
    cacNumber: verificationFields.cacNumber,
    tin: verificationFields.tin,
    ceoNin: verificationFields.ceoNin,
    ceoFirstName: verificationFields.ceoFirstName,
    ceoLastName: verificationFields.ceoLastName,
    companyLocation: verificationFields.companyLocation,
  };
}

export function normalizeBrandProfileForBrandResponse(
  user: LegacyBrandProfileSource & {
    username?: string | null;
  },
) {
  const brandFullName =
    resolveRequiredBrandField(user, 'brandFullName') ||
    [user.userProfile?.firstName, user.userProfile?.lastName]
      .filter(Boolean)
      .join(' ')
      .trim() ||
    user.username ||
    'Brand';
  const country = resolveNullableBrandField(user, 'brandCountry');
  const state = resolveNullableBrandField(user, 'brandState');
  const city = resolveNullableBrandField(user, 'brandCity');
  const computedLocation = [city, state, country]
    .filter((part): part is string => Boolean(part))
    .join(', ');

  return {
    brandFullName,
    description: resolveNullableBrandField(user, 'brandDescription'),
    country,
    state,
    city,
    location:
      computedLocation ||
      resolveNullableBrandField(user, 'companyLocation') ||
      filled(user.userProfile?.address) ||
      null,
    publicLocation: computedLocation || null,
    streetAddress:
      resolveNullableBrandField(user, 'companyLocation') ||
      filled(user.userProfile?.address) ||
      null,
    businessType: resolveNullableBrandField(user, 'brandBusinessType'),
    contactEmail: filled(user.brand?.contactEmail) ?? null,
    contactEmailPublic: user.brand?.contactEmailPublic === true,
    tags: resolveBrandTags(user),
    socialLinks: resolveBrandSocialLinks(user),
    verificationFields: resolveBrandVerificationFields(user),
    verificationStatus:
      user.brand?.verificationStatus ?? BrandVerificationStatus.NOT_SUBMITTED,
  };
}
