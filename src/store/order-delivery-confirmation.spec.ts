import { ConflictException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { StoreService } from './store.service';

/** CYCLE-E-E08-01: a stale buyer confirmation must not overwrite a newer status. */
describe('StoreService.confirmOrderDelivery', () => {
  function serviceWith(updateCount: number) {
    const order = {
      id: 'order-1',
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      buyerConfirmedDeliveryAt: null,
      brandId: 'brand-1',
      brand: { ownerId: 'owner-1', name: 'Brand' },
    };
    const tx = {
      order: {
        updateMany: jest.fn().mockResolvedValue({ count: updateCount }),
      },
    };
    const markBuyerDeliveryConfirmed = jest.fn();
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = Object.assign(Object.create(StoreService.prototype), {
      prisma: {
        order: { findFirst: jest.fn().mockResolvedValue(order) },
        $transaction: (work: (client: unknown) => unknown) => work(tx),
      },
      standardOrderEscrowService: { markBuyerDeliveryConfirmed },
      notifications: { create: notify, emitOrderUpdated: jest.fn() },
    });
    return { service, tx, markBuyerDeliveryConfirmed, notify };
  }

  it('refuses with 409 when the order moved after it was read', async () => {
    const { service, tx, markBuyerDeliveryConfirmed, notify } = serviceWith(0);
    await expect(
      service.confirmOrderDelivery('buyer-1', 'order-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'order-1',
          buyerId: 'buyer-1',
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
          buyerConfirmedDeliveryAt: null,
        },
      }),
    );
    expect(markBuyerDeliveryConfirmed).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('confirms once when the order is unchanged', async () => {
    const { service, markBuyerDeliveryConfirmed } = serviceWith(1);
    await service
      .confirmOrderDelivery('buyer-1', 'order-1')
      .catch(() => undefined);
    expect(markBuyerDeliveryConfirmed).toHaveBeenCalledTimes(1);
  });
});
