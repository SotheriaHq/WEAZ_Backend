import { assertKnownBrandLocation } from '../locations/known-brand-location';

type StoredLocation = { country?: string | null; state?: string | null; city?: string | null };
type InputLocation = { brandCountry?: string | null; brandState?: string | null; brandCity?: string | null };

const text = (value: string | null | undefined): string | null =>
  typeof value === 'string' ? value.trim() || null : null;

/** Only an effective location change can justify validating or writing a tuple. */
export function hasBrandLocationChange(previous: StoredLocation | null, patch: StoredLocation): boolean {
  return (['country', 'state', 'city'] as const).some(key =>
    patch[key] !== undefined && text(patch[key]) !== text(previous?.[key]),
  );
}

/** An omitted dependent cannot silently carry across a changed parent. Explicit null clears a field. */
export function resolveBrandLocationPatch(previous: StoredLocation | null, input: InputLocation): StoredLocation {
  const patch: StoredLocation = {};
  const country = text(input.brandCountry);
  const state = text(input.brandState);
  const countryChanged = input.brandCountry !== undefined && country !== text(previous?.country);
  const stateChanged = input.brandState !== undefined && state !== text(previous?.state);
  if (input.brandCountry !== undefined) patch.country = country;
  if (input.brandState !== undefined) patch.state = state;
  else if (countryChanged) patch.state = null;
  if (input.brandCity !== undefined) patch.city = text(input.brandCity);
  else if (countryChanged || stateChanged) patch.city = null;
  if (hasBrandLocationChange(previous, patch)) {
    assertKnownBrandLocation({ ...previous, ...patch });
  }
  return patch;
}
