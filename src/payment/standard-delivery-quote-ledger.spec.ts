import type { Prisma } from '@prisma/client';
import { allocateAcceptedStandardDelivery, retireCompletedStandardDeliveryQuote, type OrderDeliveryPromise } from './standard-delivery-quote-ledger';

const base: OrderDeliveryPromise = {
  version: 1, sellerId: 'a', methodId: 'ground', currency: 'NGN', rateMinor: 1000,
  calendar: 'CALENDAR_DAYS', timeZone: 'Africa/Lagos', checkoutDate: '2026-12-22',
  dispatchEarliestDate: '2026-12-23', dispatchLatestDate: '2026-12-23',
  deliveryEarliestDate: '2026-12-25', deliveryLatestDate: '2026-12-25',
};
const next = { ...base, sellerId: 'b', rateMinor: 1300 };

it('allocates exact shipping to each seller, and rejects mixed or inconsistent checkout', () => {
  expect(allocateAcceptedStandardDelivery([base, next], ['a', 'b'], 'NGN', 2300, 0)?.get('b')).toEqual(next);
  expect(allocateAcceptedStandardDelivery([base, next], ['a', 'b'], 'NGN', 2300, 1)).toBeNull();
  expect(allocateAcceptedStandardDelivery([base, next], ['a', 'b'], 'NGN', 2000, 0)).toBeNull();
  expect(allocateAcceptedStandardDelivery([base, base], ['a', 'b'], 'NGN', 2000, 0)).toBeNull();
});

it('retires accepted evidence only when every seller order retains its exact promise', async () => {
  const order = { brandId: 'a', deliveryPromise: base };
  const completed = { id: 'checkout', buyerId: 'buyer', orders: [order] };
  const findFirst = jest.fn().mockResolvedValueOnce(null).mockResolvedValue(completed);
  const window = { ...base, earliestDispatchDate: base.dispatchEarliestDate,
    latestDispatchDate: base.dispatchLatestDate, earliestDate: base.deliveryEarliestDate,
    latestDate: base.deliveryLatestDate };
  const findQuote = jest.fn().mockResolvedValueOnce({ id: 'quote', windows: [window, next] })
    .mockResolvedValue({ id: 'quote', windows: [window] });
  const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    checkoutSession: { findFirst }, standardDeliveryCheckoutQuote: { findFirst: findQuote, deleteMany },
  } as unknown as Prisma.TransactionClient;
  await retireCompletedStandardDeliveryQuote(tx, 'checkout');
  await retireCompletedStandardDeliveryQuote(tx, 'checkout');
  expect(deleteMany).not.toHaveBeenCalled();
  await retireCompletedStandardDeliveryQuote(tx, 'checkout');
  expect(findFirst).toHaveBeenCalledTimes(3);
  for (const [query] of findFirst.mock.calls) expect(query).toEqual({
    where: { id: 'checkout', status: 'COMPLETED' },
    select: { id: true, buyerId: true, orders: { select: { brandId: true, deliveryPromise: true } } },
  });
  expect(deleteMany).toHaveBeenCalledWith({ where: {
    id: 'quote', checkoutSessionId: 'checkout', buyerId: 'buyer', acceptedAt: { not: null },
  } });
});


it('reads 24h snapshot fields only on exact pilot retirement and never retires missing or mismatched evidence', async () => {
  const required = { version: 1 as const, pilotPermitId: 'permit', quoteId: 'quote', checkoutSessionId: 'checkout',
    paymentAttemptId: 'attempt', sellerId: 'a', cancellationWindow: '24h' as const,
    cancellationPolicyVersion: '{"cancellation":"24h"}', returnsPolicyVersion: '{"accepted":false,"conditions":[],"method":null,"window":null}' };
  const order = { brandId: 'a', deliveryPromise: base, cancellationWindow: '24h', acceptedStandardSellerTerms: required };
  const completed = { id: 'checkout', buyerId: 'buyer', orders: [order] };
  const findFirst = jest.fn().mockResolvedValue(completed);
  const window = { ...base, earliestDispatchDate: base.dispatchEarliestDate,
    latestDispatchDate: base.dispatchLatestDate, earliestDate: base.deliveryEarliestDate,
    latestDate: base.deliveryLatestDate };
  const findQuote = jest.fn().mockResolvedValue({ id: 'quote', windows: [window] });
  const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = { checkoutSession: { findFirst },
    standardDeliveryCheckoutQuote: { findFirst: findQuote, deleteMany } } as unknown as Prisma.TransactionClient;
  await retireCompletedStandardDeliveryQuote(tx, 'checkout', undefined, { ...required, cancellationWindow: 'none' });
  expect(findFirst).not.toHaveBeenCalled();
  for (const bad of [{brandId:'a',deliveryPromise:base}, {...order,acceptedStandardSellerTerms:null},
    {...order,cancellationWindow:'none'}, {...order,acceptedStandardSellerTerms:{...required,sellerId:'foreign'}},
    {...order,acceptedStandardSellerTerms:{...required,extra:true}}]) {
    findFirst.mockResolvedValueOnce({...completed,orders:[bad]});
    await retireCompletedStandardDeliveryQuote(tx, 'checkout', undefined, required);
  }
  expect(findQuote).not.toHaveBeenCalled();
  expect(deleteMany).not.toHaveBeenCalled();
  await retireCompletedStandardDeliveryQuote(tx, 'checkout', undefined, required);
  expect(findFirst).toHaveBeenCalledTimes(6);
  for (const [query] of findFirst.mock.calls) expect(query).toEqual({
    where: { id: 'checkout', status: 'COMPLETED' },
    select: { id: true, buyerId: true, orders: { select: { brandId: true, deliveryPromise: true,
      cancellationWindow: true, acceptedStandardSellerTerms: true } } },
  });
  expect(deleteMany).toHaveBeenCalledTimes(1);
});
