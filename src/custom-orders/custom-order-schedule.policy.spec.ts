import { CustomOrderStatus } from '@prisma/client';

import {
  resolveOrderSchedule,
  serializeOrderSchedule,
  SCHEDULE_POLICY,
} from './custom-order-schedule.policy';
import { resolveDelayEligibility } from './custom-order-dispute.policy';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-10-03T09:00:00.000Z');

function baseOrder(overrides: Partial<Parameters<typeof resolveOrderSchedule>[0]> = {}) {
  return {
    status: CustomOrderStatus.IN_PRODUCTION,
    acceptedAt: new Date('2026-09-12T09:00:00.000Z'),
    createdAt: new Date('2026-09-12T09:00:00.000Z'),
    productionLeadDaysSnapshot: 10,
    deliveryMaxDaysSnapshot: 4,
    now: NOW,
    ...overrides,
  };
}

describe('resolveOrderSchedule', () => {
  it('prefers a recorded promise over the brand lead times', () => {
    const promised = new Date('2026-10-20T09:00:00.000Z');
    const schedule = resolveOrderSchedule(
      baseOrder({ promisedProductionAt: promised }),
    );

    expect(schedule.expectedProductionAt).toEqual(promised);
    expect(schedule.state).toBe('ON_TRACK');
    expect(schedule.estimated).toBe(false);
    expect(schedule.productionEstimated).toBe(false);
    expect(schedule.deliveryEstimated).toBe(true);
  });

  it('reports the provenance of the date the countdown actually uses', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({
        status: CustomOrderStatus.IN_TRANSIT,
        promisedProductionAt: new Date('2026-09-20T09:00:00.000Z'),
      }),
    );

    expect(schedule.deliveryEstimated).toBe(true);
    expect(schedule.estimated).toBe(true);
  });

  it('derives dates from the lead-time snapshots when no promise was recorded', () => {
    const schedule = resolveOrderSchedule(baseOrder());

    expect(schedule.estimated).toBe(true);
    expect(schedule.expectedProductionAt).toEqual(
      new Date('2026-09-22T09:00:00.000Z'),
    );
    expect(schedule.expectedDeliveryAt).toEqual(
      new Date('2026-09-26T09:00:00.000Z'),
    );
    expect(schedule.state).toBe('OVERDUE');
    expect(schedule.daysOverdue).toBe(11);
  });

  it('folds approved extension days into a derived date', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({ totalExtensionDaysGranted: 6 }),
    );

    expect(schedule.expectedProductionAt).toEqual(
      new Date('2026-09-28T09:00:00.000Z'),
    );
    expect(schedule.extensionDaysGranted).toBe(6);
  });

  it('does not fold extension days into a RECORDED promise, which already has them', () => {
    const promised = new Date('2026-10-10T09:00:00.000Z');
    const schedule = resolveOrderSchedule(
      baseOrder({ promisedProductionAt: promised, totalExtensionDaysGranted: 6 }),
    );

    expect(schedule.expectedProductionAt).toEqual(promised);
  });

  it('flags an order inside the due-soon window', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({
        promisedProductionAt: new Date(
          NOW.getTime() + SCHEDULE_POLICY.dueSoonDays * DAY - 60_000,
        ),
      }),
    );

    expect(schedule.state).toBe('DUE_SOON');
  });

  it('measures against DELIVERY once production is finished', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({
        status: CustomOrderStatus.IN_TRANSIT,
        promisedProductionAt: new Date('2026-09-20T09:00:00.000Z'),
        promisedDeliveryAt: new Date('2026-10-10T09:00:00.000Z'),
      }),
    );

    expect(schedule.state).toBe('ON_TRACK');
    expect(schedule.daysOverdue).toBe(0);
  });

  it('stops counting once the order is settled or not yet started', () => {
    expect(
      resolveOrderSchedule(baseOrder({ status: CustomOrderStatus.COMPLETED })).state,
    ).toBe('CLOSED');
    expect(
      resolveOrderSchedule(baseOrder({ status: CustomOrderStatus.PENDING_PAYMENT }))
        .state,
    ).toBe('NOT_STARTED');
    expect(
      resolveOrderSchedule(
        baseOrder({ status: CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION }),
      ).state,
    ).toBe('DELIVERED');
  });

  it('never derives or displays production and delivery promises for a paid queued order', () => {
    const stalePromise = new Date(NOW.getTime() - 7 * DAY);
    const schedule = resolveOrderSchedule(baseOrder({
      status: CustomOrderStatus.QUEUED,
      promisedProductionAt: stalePromise,
      promisedDeliveryAt: stalePromise,
    }));
    expect(schedule).toMatchObject({
      state: 'NOT_STARTED',
      expectedProductionAt: null,
      expectedDeliveryAt: null,
      estimated: false,
      productionEstimated: false,
      deliveryEstimated: false,
      daysRemaining: null,
      daysOverdue: 0,
    });
    expect(serializeOrderSchedule(schedule, NOW).deliveryCountdown)
      .toEqual({ state: 'NOT_STARTED', daysRemaining: null, daysOverdue: 0 });
    expect(resolveDelayEligibility({
      status: CustomOrderStatus.QUEUED,
      promisedProductionAt: schedule.expectedProductionAt,
      promisedDeliveryAt: schedule.expectedDeliveryAt,
      hasOpenDispute: false,
      now: NOW,
    })).toEqual({ eligible: false, basis: null, availableAt: null, reason: 'NOT_A_LIVE_ORDER' });
    const active = resolveOrderSchedule(baseOrder({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: stalePromise,
      promisedDeliveryAt: stalePromise,
    }));
    expect(active.state).toBe('OVERDUE');
    expect(active.expectedProductionAt).toEqual(stalePromise);
    expect(active.expectedDeliveryAt).toEqual(stalePromise);
  });

  it('survives an order carrying neither a promise nor lead times', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({
        productionLeadDaysSnapshot: null,
        deliveryMaxDaysSnapshot: null,
      }),
    );

    expect(schedule.expectedProductionAt).toBeNull();
    expect(schedule.state).toBe('ON_TRACK');
    expect(schedule.daysRemaining).toBeNull();
  });

  it('rounds a part-day towards the future rather than reporting zero', () => {
    const schedule = resolveOrderSchedule(
      baseOrder({ promisedProductionAt: new Date(NOW.getTime() + 18 * 60 * 60 * 1000) }),
    );

    expect(schedule.daysRemaining).toBe(1);
  });
});

describe('schedule feeding the delay-dispute gate', () => {
  it('makes a lead-time-derived overdue order disputable', () => {
    const schedule = resolveOrderSchedule(baseOrder());
    const eligibility = resolveDelayEligibility({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: schedule.expectedProductionAt,
      promisedDeliveryAt: schedule.expectedDeliveryAt,
      hasOpenDispute: false,
      now: NOW,
    });

    expect(eligibility.eligible).toBe(true);
  });

  it('still answers NO_PROMISE_RECORDED when the raw dates are used', () => {
    const eligibility = resolveDelayEligibility({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: null,
      promisedDeliveryAt: null,
      hasOpenDispute: false,
      now: NOW,
    });

    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toBe('NO_PROMISE_RECORDED');
  });

  it('does not offer a second dispute while one is open', () => {
    const schedule = resolveOrderSchedule(baseOrder());
    const eligibility = resolveDelayEligibility({
      status: CustomOrderStatus.IN_PRODUCTION,
      promisedProductionAt: schedule.expectedProductionAt,
      promisedDeliveryAt: schedule.expectedDeliveryAt,
      hasOpenDispute: true,
      now: NOW,
    });

    expect(eligibility.eligible).toBe(false);
    expect(eligibility.reason).toBe('ALREADY_DISPUTED');
  });
});

describe('delivery promise countdown', () => {
  const options = {
    now: NOW,
    promisedProductionAt: new Date(NOW.getTime() + 3 * DAY),
    promisedDeliveryAt: new Date(NOW.getTime() + 7 * DAY),
  };
  it('keeps the timeline on production but the delivery card on the later promise', () => {
    const schedule = serializeOrderSchedule(resolveOrderSchedule(baseOrder(options)), NOW);
    expect(schedule.daysRemaining).toBe(3);
    expect(schedule.deliveryCountdown).toEqual({ state: 'ON_TRACK', daysRemaining: 7, daysOverdue: 0 });
  });
  it('uses delivery expiry and never applies the production overdue result to delivery', () => {
    const schedule = resolveOrderSchedule(baseOrder({ ...options, promisedProductionAt: new Date(NOW.getTime() - DAY) }));
    expect(schedule.state).toBe('OVERDUE');
    expect(serializeOrderSchedule(schedule, NOW).deliveryCountdown.state).toBe('ON_TRACK');
    expect(serializeOrderSchedule(schedule, new Date(NOW.getTime() + 8 * DAY)).deliveryCountdown)
      .toEqual({ state: 'OVERDUE', daysRemaining: -1, daysOverdue: 1 });
  });
  it.each([CustomOrderStatus.PENDING_BRAND_ACCEPTANCE, CustomOrderStatus.CLOSED, CustomOrderStatus.DELIVERED_PENDING_BUYER_CONFIRMATION])(
    'does not count down after or before an active commitment (%s)', (status) => {
      expect(serializeOrderSchedule(resolveOrderSchedule(baseOrder({ ...options, status })), NOW)
        .deliveryCountdown.daysRemaining).toBeNull();
    },
  );
});
