import { ConflictException, NotFoundException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { StoreService } from './store.service';

describe('StoreService.cancelMyOrder', () => {
  function serviceWith(
    overrides: Record<string, unknown> = {},
    options: { moved?: number; frozenAt?: Date | null; missing?: boolean } = {},
  ) {
    const order = {
      id: 'order-1',
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PAID,
      cancellationWindow: '1h',
      createdAt: new Date(),
      brand: { ownerId: 'owner-1' },
      ...overrides,
    };
    const tx = {
      order: {
        updateMany: jest.fn().mockResolvedValue({ count: options.moved ?? 1 }),
      },
      escrowHold: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ frozenAt: options.frozenAt ?? null }),
      },
      inventoryReservation: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'held-1',
            productId: 'product-1',
            productVariantId: null,
            quantity: 2,
            reservedSize: 'M',
          },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      product: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 'product-1', totalStock: 1, sizeStock: { M: 0, L: 1 } },
          ]),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    const requestInTransaction = jest.fn().mockResolvedValue({});
    const create = jest.fn().mockResolvedValue(undefined);
    const emitOrderUpdated = jest.fn().mockResolvedValue(undefined);
    const findFirst = jest
      .fn()
      .mockResolvedValue(options.missing ? null : order);
    const service = Object.assign(Object.create(StoreService.prototype), {
      prisma: {
        order: { findFirst },
        $transaction: (work: (client: unknown) => unknown) => work(tx),
      },
      standardOrderRefunds: { requestInTransaction },
      notifications: { create, emitOrderUpdated },
      getMyOrder: jest.fn().mockResolvedValue({ id: 'order-1' }),
    });
    return { service, tx, findFirst, requestInTransaction, create };
  }

  it('cancels inside the window and asks for the full refund in the same step', async () => {
    const { service, tx, findFirst, requestInTransaction, create } =
      serviceWith();
    await service.cancelMyOrder('buyer-1', 'order-1');
    expect(findFirst.mock.calls[0][0].where).toEqual({
      id: 'order-1',
      buyerId: 'buyer-1',
    });
    expect(tx.order.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'order-1',
        buyerId: 'buyer-1',
        status: { in: [OrderStatus.PENDING, OrderStatus.PROCESSING] },
        paymentStatus: PaymentStatus.PAID,
      },
      data: { status: OrderStatus.CANCELLED },
    });
    expect(requestInTransaction).toHaveBeenCalledTimes(1);
    expect(requestInTransaction).toHaveBeenCalledWith(tx, {
      orderId: 'order-1',
      reason: 'SHOPPER_CANCELLED_IN_WINDOW',
      trigger: 'SHOPPER_CANCEL',
      actorId: 'buyer-1',
    });
    expect(create.mock.calls[0][0]).toBe('owner-1');
  });

  it('puts the pieces back in stock in the same step', async () => {
    const { service, tx } = serviceWith();
    await service.cancelMyOrder('buyer-1', 'order-1');
    expect(tx.inventoryReservation.findMany.mock.calls[0][0].where).toEqual({
      checkoutSessionLine: { is: { orderId: 'order-1' } },
      status: 'COMMITTED',
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0][0].values).toEqual([
      'product-1',
      2,
      JSON.stringify({ M: 2, L: 1 }),
    ]);
    expect(tx.inventoryReservation.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['held-1'] }, status: 'COMMITTED' },
      data: {
        status: 'RELEASED',
        releasedAt: expect.any(Date),
        releaseReason: 'SHOPPER_CANCELLED',
      },
    });
  });

  it.each([
    ['the window has passed', { createdAt: new Date(Date.now() - 3_600_001) }],
    ['the brand takes no cancellations', { cancellationWindow: 'none' }],
    ['an older order has no window', { cancellationWindow: null }],
    ['it was sent', { status: OrderStatus.SHIPPED }],
    ['it was not paid', { paymentStatus: PaymentStatus.PENDING }],
  ])('refuses when %s', async (_reason, overrides) => {
    const { service, tx, requestInTransaction } = serviceWith(overrides);
    await expect(
      service.cancelMyOrder('buyer-1', 'order-1'),
    ).rejects.toMatchObject({ response: { code: 'CANCEL_WINDOW_CLOSED' } });
    expect(tx.order.updateMany).not.toHaveBeenCalled();
    expect(requestInTransaction).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('asks for no refund when the brand sent the order at the same moment', async () => {
    const { service, requestInTransaction, create } = serviceWith(
      {},
      { moved: 0 },
    );
    await expect(
      service.cancelMyOrder('buyer-1', 'order-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(requestInTransaction).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('leaves an order alone while its money is frozen', async () => {
    const { service, tx, create } = serviceWith({}, { frozenAt: new Date() });
    await expect(
      service.cancelMyOrder('buyer-1', 'order-1'),
    ).rejects.toMatchObject({ response: { code: 'ORDER_UNDER_REVIEW' } });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('answers a second press with the order and no second refund', async () => {
    const { service, requestInTransaction } = serviceWith({
      status: OrderStatus.CANCELLED,
    });
    await expect(service.cancelMyOrder('buyer-1', 'order-1')).resolves.toEqual({
      id: 'order-1',
    });
    expect(requestInTransaction).not.toHaveBeenCalled();
  });

  it("does not find someone else's order", async () => {
    const { service } = serviceWith({}, { missing: true });
    await expect(
      service.cancelMyOrder('buyer-2', 'order-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
