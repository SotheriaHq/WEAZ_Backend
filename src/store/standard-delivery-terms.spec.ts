import { parseSellerDeliveryRules, rateSellerDelivery } from './standard-delivery-terms';

const ground = { countryCode: 'NG', subdivisionCode: 'LA', methodId: 'ground',
  currency: 'NGN', calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', rateMinor: 250000,
  dispatchMinDays: 1, dispatchMaxDays: 2, transitMinDays: 3, transitMaxDays: 5 };
const now = new Date('2026-12-23T23:30:00.000Z');

it('rates only an exact destination, method and currency including local date rollover', () => {
  expect(rateSellerDelivery([ground], ground, now)).toMatchObject({
    checkoutDate: '2026-12-24', rateMinor: 250000, earliestDispatchDate: '2026-12-25',
    latestDispatchDate: '2026-12-26', earliestDate: '2026-12-28', latestDate: '2026-12-31',
  });
  for (const selection of [{ subdivisionCode: 'FC' }, { currency: 'USD' }, { methodId: 'other' }]) {
    expect(rateSellerDelivery([ground], { ...ground, ...selection }, now)).toBeNull();
  }
});
it('fails closed for missing, duplicate and invalid rules', () => {
  expect(rateSellerDelivery(null, ground, now)).toBeNull();
  expect(parseSellerDeliveryRules([])).toEqual([]);
  expect(parseSellerDeliveryRules([ground, ground])).toBeNull();
  expect(parseSellerDeliveryRules([{ ...ground, calendar: 'BUSINESS_DAYS' }])).toBeNull();
  expect(parseSellerDeliveryRules([{ ...ground, transitMaxDays: 2 }])).toBeNull();
  expect(parseSellerDeliveryRules([{ ...ground, rateMinor: 1.25 }])).toBeNull();
});
it('a material period or price change changes the server terms version', () => {
  const previous = rateSellerDelivery([ground], ground, now);
  expect(previous?.termsVersion).not.toBe(rateSellerDelivery([{ ...ground, dispatchMaxDays: 3 }], ground, now)?.termsVersion);
  expect(previous?.termsVersion).not.toBe(rateSellerDelivery([{ ...ground, rateMinor: 0 }], ground, now)?.termsVersion);
});
