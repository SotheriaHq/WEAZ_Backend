import { normalizeCheckoutShippingState } from './payment.service';

describe('normalizeCheckoutShippingState', () => {
  it.each([
    ['Lagos', 'LAGOS'],
    ['Lagos State', 'LAGOS'],
    ['  lagos   state ', 'LAGOS'],
    ['Rivers State', 'RIVERS'],
    ['Federal Capital Territory', 'FCT'],
    ['FCT, Abuja', 'FCT'],
    ['Port Harcourt', 'PORT HARCOURT'],
    ['', ''],
    [null, ''],
  ])('reads %p as %p', (input, expected) => {
    expect(normalizeCheckoutShippingState(input)).toBe(expected);
  });
});

describe('checkout destination match', () => {
  const { PaymentService } = jest.requireActual('./payment.service');
  const matches = (saved: Record<string, string>, requested: Record<string, unknown>) =>
    PaymentService.prototype['checkoutDestinationMatches'].call({}, { addressVersion: saved }, requested);

  it('treats Lagos and Lagos State as the same saved state', () => {
    expect(matches({ city: 'Eti-Osa', state: 'Lagos State' }, { city: 'Eti-Osa', state: 'Lagos' })).toBe(true);
  });

  it('still refuses another state or another city', () => {
    expect(matches({ city: 'Eti-Osa', state: 'Lagos State' }, { city: 'Eti-Osa', state: 'Ogun' })).toBe(false);
    expect(matches({ city: 'Eti-Osa', state: 'Lagos' }, { city: 'Ikeja', state: 'Lagos' })).toBe(false);
  });
});

describe('custom order shipping', () => {
  const { calculateShipping } = jest.requireActual('./payment.types');

  it('charges the Lagos rate for Lagos State, as standard checkout does', () => {
    expect(calculateShipping('Lagos State')).toBe(calculateShipping('Lagos'));
    expect(calculateShipping('Lagos State')).toBe(2500);
    expect(calculateShipping('Somewhere')).toBe(4000);
  });
});
