import { createHash } from 'node:crypto';
import { NIGERIA_LGAS } from '../locations/nigeria-lga-relationships';
import { assertKnownBrandLocation } from '../locations/known-brand-location';
import { hasBrandLocationChange, resolveBrandLocationPatch } from './brand-location-patch';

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


describe('known Nigeria location relations', () => {
  it('pins the exact same sorted relationship dataset as the storefront selector', () => {
    const canonical = JSON.stringify(Object.entries(NIGERIA_LGAS)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([state, areas]) => [state, [...areas].sort()]));
    // WEAZ_Frontend src/data/nigeriaLgas.ts at blob 2dc2a7ac6af03421fd408fe12784082e0218141c
    // (both repository tests pin the same relation digest).
    expect(createHash('sha256').update(canonical).digest('hex')).toBe('f703bca32053520103d9f7d580d71e3aea6d5411ba6fd7335a919f1318e5a5ca');
  });
  it('rejects the known Nigerian state and LGA paired with a different known country', () => {
    expect(() => resolveBrandLocationPatch(previous, { brandCountry: 'American Samoa', brandState: 'Lagos State', brandCity: 'Eti-Osa' })).toThrow('belong to Nigeria');
    expect(() => assertKnownBrandLocation({ country: 'AS', state: ' lagos ', city: 'Eti Osa' })).toThrow('belong to Nigeria');
  });
  it('rejects a mapped Nigerian area in the wrong known Nigerian state', () => {
    expect(() => assertKnownBrandLocation({ country: 'NG', state: 'Ogun State', city: 'Eti-Osa' })).toThrow('different Nigerian state');
  });
  it.each(['Federal Capital Territory', 'Abuja FCT', 'FCT', 'Abuja'])('treats %s as the same mapped territory', state => {
    expect(() => assertKnownBrandLocation({ country: 'Nigeria', state, city: 'Gwagwalada' })).not.toThrow();
  });
  it('allows legitimate Nigerian tuple and case/spacing aliases', () => {
    expect(() => assertKnownBrandLocation({ country: ' ng ', state: 'LAGOS State', city: 'eti osa' })).not.toThrow();
  });
  it.each([
    { country: 'Nigeria', state: 'Lagos', city: 'Unmapped local neighbourhood' },
    { country: 'American Samoa', state: 'Lagos', city: null },
    { country: 'American Samoa', state: 'Unmapped region', city: 'Eti-Osa' },
    { country: 'Unlisted locale', state: 'Lagos', city: 'Eti-Osa' },
    { country: 'Portugal', state: 'Lagos', city: 'Luz' },
    { country: 'American Samoa', state: 'Lagos', city: 'Unmapped area' },
  ])('does not infer a contradiction for unsupported or incomplete tuple %j', tuple => {
    expect(() => assertKnownBrandLocation(tuple)).not.toThrow();
  });
  it('preserves a no-op historic mismatch and unrelated update; explicit correction is accepted', () => {
    const samePatch = resolveBrandLocationPatch(historical, { brandCountry: historical.country, brandState: historical.state, brandCity: historical.city });
    expect(hasBrandLocationChange(historical, samePatch)).toBe(false);
    expect(resolveBrandLocationPatch(historical, {})).toEqual({});
    expect(resolveBrandLocationPatch(historical, { brandCountry: 'Nigeria', brandState: 'Lagos State', brandCity: 'Eti-Osa' })).toEqual(previous);
  });
});
