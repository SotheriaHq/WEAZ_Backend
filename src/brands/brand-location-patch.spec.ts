import { resolveBrandLocationPatch } from './brand-location-patch';

const previous = { country: 'Nigeria', state: 'Lagos State', city: 'Eti-Osa' };
const historical = { country: 'American Samoa', state: 'Lagos State', city: 'Eti-Osa' };

describe('brand dependent location patches', () => {
  it('clears omitted old children when changing country, allowing a country-only locale', () =>
    expect(resolveBrandLocationPatch(previous, { brandCountry: 'American Samoa' })).toEqual({ country: 'American Samoa', state: null, city: null }));
  it('clears omitted old city on a state change or explicit state clear', () => {
    expect(resolveBrandLocationPatch(previous, { brandState: 'Ogun State' })).toEqual({ state: 'Ogun State', city: null });
    expect(resolveBrandLocationPatch(previous, { brandState: null })).toEqual({ state: null, city: null });
  });
  it('preserves unrelated historical fields and does not rewrite the country', () => {
    expect(resolveBrandLocationPatch(historical, {})).toEqual({});
    expect(resolveBrandLocationPatch(historical, { brandCountry: 'American Samoa' })).toEqual({ country: 'American Samoa' });
  });
  it('supports explicit clearing without a parent change', () =>
    expect(resolveBrandLocationPatch(previous, { brandCity: null })).toEqual({ city: null }));
  it('preserves the supplied valid new Nigerian selections without any external dataset', () =>
    expect(resolveBrandLocationPatch(historical, { brandCountry: 'Nigeria', brandState: 'Lagos State', brandCity: 'Eti-Osa' })).toEqual(previous));
});
