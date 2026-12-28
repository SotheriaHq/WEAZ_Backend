import {
  cancellableUntil,
  normalizeCancellationWindow,
  readCancellationWindow,
} from './order-cancellation-window';

const placed = new Date('2026-12-28T06:00:00.000Z');
const order = {
  status: 'PENDING',
  paymentStatus: 'PAID',
  cancellationWindow: '6h',
  createdAt: placed,
};

describe('order cancellation window', () => {
  it('reads the choice a brand saved and treats anything else as none', () => {
    const rules = (orderCancellationWindow: unknown) => ({
      orderSettings: { orderCancellationWindow },
    });
    for (const window of ['none', '1h', '6h', '24h']) {
      expect(readCancellationWindow(rules(window))).toBe(window);
    }
    for (const value of [undefined, null, '', '48h', 24]) {
      expect(readCancellationWindow(rules(value))).toBe('none');
    }
    expect(readCancellationWindow(null)).toBe('none');
    expect(readCancellationWindow([])).toBe('none');
    expect(normalizeCancellationWindow(null)).toBe('none');
  });

  it.each([
    ['1h', '2026-12-28T07:00:00.000Z'],
    ['6h', '2026-12-28T12:00:00.000Z'],
    ['24h', '2026-12-29T06:00:00.000Z'],
  ])('runs %s from the moment the order was placed', (window, until) => {
    expect(
      cancellableUntil(
        { ...order, cancellationWindow: window },
        new Date('2026-12-28T06:30:00.000Z'),
      )?.toISOString(),
    ).toBe(until);
  });

  it('closes exactly when the window ends', () => {
    const end = new Date('2026-12-28T12:00:00.000Z');
    expect(cancellableUntil(order, new Date(end.getTime() - 1))).toEqual(end);
    expect(cancellableUntil(order, end)).toBeNull();
  });

  it('is closed for a brand without cancellation, an unpaid order and one that has left', () => {
    const now = new Date('2026-12-28T06:01:00.000Z');
    expect(
      cancellableUntil({ ...order, cancellationWindow: 'none' }, now),
    ).toBeNull();
    expect(
      cancellableUntil({ ...order, cancellationWindow: null }, now),
    ).toBeNull();
    expect(
      cancellableUntil({ ...order, paymentStatus: 'PENDING' }, now),
    ).toBeNull();
    for (const status of ['SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURNED']) {
      expect(cancellableUntil({ ...order, status }, now)).toBeNull();
    }
    expect(
      cancellableUntil({ ...order, status: 'PROCESSING' }, now),
    ).not.toBeNull();
  });
});
