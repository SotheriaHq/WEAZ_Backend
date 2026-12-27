import { BadRequestException } from '@nestjs/common';
import { COUNTRY_CURRENCIES } from '../payment/country-currencies';
import { NIGERIA_LGAS } from './nigeria-lga-relationships';

export type BrandLocationTuple = {
  country?: string | null;
  state?: string | null;
  city?: string | null;
};

const normalized = (value?: string | null): string =>
  typeof value === 'string'
    ? value.normalize('NFC').trim().toLowerCase().replace(/[‐‑‒–—-]/g, ' ').replace(/\s+/g, ' ')
    : '';

const normalizeState = (value?: string | null): string => {
  const state = normalized(value).replace(/\s+state$/, '');
  return ['fct', 'abuja', 'abuja fct', 'federal capital territory'].includes(state)
    ? 'federal capital territory'
    : state;
};

const nonCountries = new Set(['EU', 'AC', 'DG', 'EA', 'IC', 'TA']);
const countryNames = new Map(
  Object.entries(COUNTRY_CURRENCIES)
    .filter(([code]) => !nonCountries.has(code))
    .flatMap(([code, country]): [string, string][] => [[normalized(code), code], [normalized(country.name), code]]),
);
const areasByState = new Map<string, Set<string>>();
for (const [state, areas] of Object.entries(NIGERIA_LGAS)) {
  const key = normalizeState(state);
  const known = areasByState.get(key) ?? new Set<string>();
  for (const area of areas) known.add(normalized(area));
  areasByState.set(key, known);
}
const knownNigeriaAreas = new Set([...areasByState.values()].flatMap(areas => [...areas]));

/**
 * Reject only a contradiction established by the bundled country and Nigerian
 * state/area relationships. Unknown places and incomplete/free-text locations
 * are not claims we can disprove; never look up or infer them externally.
 */
export function assertKnownBrandLocation(location: BrandLocationTuple): void {
  const country = countryNames.get(normalized(location.country));
  const stateAreas = areasByState.get(normalizeState(location.state));
  const city = normalized(location.city);
  if (!country || !stateAreas || !city) return;

  if (country !== 'NG' && stateAreas.has(city)) {
    throw new BadRequestException({
      code: 'BRAND_LOCATION_RELATION_MISMATCH',
      message: 'The selected state and local area belong to Nigeria. Check the country selection.',
    });
  }
  if (country === 'NG' && !stateAreas.has(city) && knownNigeriaAreas.has(city)) {
    throw new BadRequestException({
      code: 'BRAND_LOCATION_RELATION_MISMATCH',
      message: 'The selected local area belongs to a different Nigerian state. Check the state and local area.',
    });
  }
}
