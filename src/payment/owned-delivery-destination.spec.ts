import { resolveOwnedDeliveryDestination } from './owned-delivery-destination';

const catalog = [{ id: 'ng-la', countryCode: 'NG', subdivisionCode: 'LA',
  countryLabels: ['Nigeria', 'NG'], subdivisionLabels: ['Lagos'] }];
const address = { id: 'selected', street: 'Fixture Street 12', city: 'Ikeja', country: 'Nigeria', state: 'Lagos' };

it('requires explicit canonical destination and exact stored match belonging to this buyer', () => {
  expect(resolveOwnedDeliveryDestination([address], 'selected', 'ng-la', catalog)).toMatchObject({
    addressId: 'selected', countryCode: 'NG', subdivisionCode: 'LA',
  });
  expect(resolveOwnedDeliveryDestination([address], 'other', 'ng-la', catalog)).toBeNull();
  expect(resolveOwnedDeliveryDestination([address], 'selected', '', catalog)).toBeNull();
  expect(resolveOwnedDeliveryDestination([{ ...address, country: undefined }], 'selected', 'ng-la', catalog)).toBeNull();
  expect(resolveOwnedDeliveryDestination([{ ...address, state: 'Ogun' }], 'selected', 'ng-la', catalog)).toBeNull();
  expect(resolveOwnedDeliveryDestination([address, address], 'selected', 'ng-la', catalog)).toBeNull();
});
