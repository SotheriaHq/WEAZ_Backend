import { resolveRequiredBrandField } from './brand-profile-source.helper';
import { resolveRequiredProfileField } from './user-profile-source.helper';


export type DisplayNameSource = {
  id?: string | null;
  type?: string | null;
  username?: string | null;
  userProfile?: { firstName?: string | null; lastName?: string | null } | null;
  brand?: { name?: string | null } | null;
} | null | undefined;

const clean = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

function isBrandAccount(user: NonNullable<DisplayNameSource>): boolean {
  if (clean(user.type).toUpperCase() === 'BRAND') return true;
  return clean(user.brand?.name).length > 0;
}

export function resolvePersonFullName(user: DisplayNameSource): string {
  if (!user) return '';
  const first = clean(resolveRequiredProfileField(user as any, 'firstName'));
  const last = clean(resolveRequiredProfileField(user as any, 'lastName'));
  return [first, last].filter(Boolean).join(' ');
}

export function resolveDisplayName(
  user: DisplayNameSource,
  fallback = '',
): string {
  if (!user) return fallback;

  if (isBrandAccount(user)) {
    const brandName =
      clean(resolveRequiredBrandField(user as any, 'brandFullName')) ||
      clean(user.brand?.name);
    if (brandName) return brandName;
  }

  return resolvePersonFullName(user) || clean(user.username) || fallback;
}
