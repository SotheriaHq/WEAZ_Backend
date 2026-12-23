import { sellerRulesFitSettingsContract, standardDeliverySettingsContract } from './standard-delivery-settings';

const policy = { brandId: 'brand', updatedAt: new Date('2026-12-24T12:00:00Z'),
  shippingMethods: ['standard', 'unsupported'], shippingRegions: ['Nigeria'], standardDeliveryRules: [] };
const destinationCatalog = JSON.stringify([{ id: 'ng-la', countryCode: 'NG', countryLabels: ['Nigeria'],
  subdivisionCode: 'LA', subdivisionLabels: ['Lagos'], timeZones: ['Africa/Lagos'] }, { id: 'gh-ah', countryCode: 'GH', countryLabels: ['Ghana'],
  subdivisionCode: 'AH', subdivisionLabels: ['Ashanti'] }]);

it('returns existing authorized destinations and methods only; disabled by default', () => {
  const off = standardDeliverySettingsContract(policy, { enabled: false, destinationCatalog });
  expect(off).toMatchObject({ enabled: false, revision: null, destinations: [], methods: [] });
  const on = standardDeliverySettingsContract(policy, { enabled: true, destinationCatalog });
  expect(on).toMatchObject({ enabled: true, destinations: [{ destinationId: 'ng-la' }],
    methods: [{ methodId: 'standard', label: 'Standard Shipping' }] });
  expect(on.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(standardDeliverySettingsContract({ ...policy, updatedAt: new Date('2026-12-25') },
    { enabled: true, destinationCatalog }).revision).not.toBe(on.revision);
  const rule = { countryCode: 'NG', subdivisionCode: 'LA', methodId: 'standard', currency: 'NGN',
    calendar: 'CALENDAR_DAYS' as const, timeZone: 'Africa/Lagos', dispatchMinDays: 1, dispatchMaxDays: 2,
    transitMinDays: 3, transitMaxDays: 4, rateMinor: 10000 };
  expect(sellerRulesFitSettingsContract([rule], on)).toBe(true);
  expect(sellerRulesFitSettingsContract([{ ...rule, methodId: 'express' }], on)).toBe(false);
  expect(sellerRulesFitSettingsContract([{ ...rule, subdivisionCode: 'FC' }], on)).toBe(false);
  expect(sellerRulesFitSettingsContract([{ ...rule, timeZone: 'Europe/London' }], on)).toBe(false);
});
