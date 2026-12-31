import { ConflictException } from '@nestjs/common';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { StoreService } from './store.service';

describe('StoreService.confirmOrderDelivery', () => {
  function serviceWith(updateCount: number, immediate = false) {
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
    const prepareBuyerDeliveryConfirmation = jest.fn().mockResolvedValue(immediate);
    const releaseBuyerConfirmedFinalPortion = jest.fn();
    const notify = jest.fn().mockResolvedValue(undefined);
    const service = Object.assign(Object.create(StoreService.prototype), {
      prisma: {
        order: { findFirst: jest.fn().mockResolvedValue(order) },
        $transaction: (work: (client: unknown) => unknown) => work(tx),
      },
      standardOrderEscrowService: { prepareBuyerDeliveryConfirmation, markBuyerDeliveryConfirmed, releaseBuyerConfirmedFinalPortion },
      notifications: { create: notify, emitOrderUpdated: jest.fn() },
    });
    return { service, tx, markBuyerDeliveryConfirmed, prepareBuyerDeliveryConfirmation, releaseBuyerConfirmedFinalPortion, notify };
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

  it('locks before the opted-in buyer CAS and releases only after that CAS succeeds', async () => {
    const { service, tx, prepareBuyerDeliveryConfirmation, releaseBuyerConfirmedFinalPortion, markBuyerDeliveryConfirmed } = serviceWith(1, true);
    await service.confirmOrderDelivery('buyer-1', 'order-1').catch(() => undefined);
    expect(prepareBuyerDeliveryConfirmation).toHaveBeenCalledWith(tx, 'order-1');
    expect(prepareBuyerDeliveryConfirmation.mock.invocationCallOrder[0]).toBeLessThan(tx.order.updateMany.mock.invocationCallOrder[0]);
    expect(tx.order.updateMany.mock.invocationCallOrder[0]).toBeLessThan(releaseBuyerConfirmedFinalPortion.mock.invocationCallOrder[0]);
    expect(releaseBuyerConfirmedFinalPortion).toHaveBeenCalledWith(tx, 'order-1', 'buyer-1');
    expect(markBuyerDeliveryConfirmed).not.toHaveBeenCalled();
    const stale = serviceWith(0, true);
    await expect(stale.service.confirmOrderDelivery('buyer-1', 'order-1')).rejects.toBeInstanceOf(ConflictException);
    expect(stale.releaseBuyerConfirmedFinalPortion).not.toHaveBeenCalled();
  });
});

describe('StoreService owner-only active standard order review state', () => {
  const order = { id: 'order-1', buyerId: 'buyer-1', brand: null,
    status: OrderStatus.SHIPPED, paymentStatus: PaymentStatus.PAID, orderItems: [] };
  const make = (knownOrder: unknown, dispute: unknown) => {
    const orderRead = jest.fn().mockResolvedValue(knownOrder);
    const disputeRead = jest.fn().mockResolvedValue(dispute);
    const service = Object.assign(Object.create(StoreService.prototype), {
      prisma: { order: { findFirst: orderRead }, dispute: { findFirst: disputeRead } },
      getReviewStateByOrderItemId: jest.fn().mockResolvedValue(new Map()),
      buildStandardOrderFinanceSnapshot: jest.fn().mockResolvedValue({}),
      getOrderLineItems: jest.fn().mockReturnValue([]),
    });
    return { service, orderRead, disputeRead };
  };

  it.each([true, false])('returns only the active review flag (%s) to the order owner', async active => {
    const { service, orderRead, disputeRead } = make(order, active ? { id: 'private-case', adminNotes: 'not returned' } : null);
    const view = await service.getMyOrder('buyer-1', 'order-1');
    expect(orderRead).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'order-1', buyerId: 'buyer-1' } }));
    expect(disputeRead).toHaveBeenCalledWith({
      where: { type: 'ORDER', targetType: 'ORDER', targetId: 'order-1',
        status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'REOPENED'] } },
      select: { id: true },
    });
    expect(view.hasActiveOrderDispute).toBe(active);
    expect(view).not.toHaveProperty('dispute');
    expect(JSON.stringify(view)).not.toContain('private-case');
    expect(JSON.stringify(view)).not.toContain('not returned');
  });

  it('does not look up review state for an unavailable or foreign order', async () => {
    const { service, disputeRead } = make(null, null);
    await expect(service.getMyOrder('foreign-buyer', 'order-1')).rejects.toThrow('Order not found');
    expect(disputeRead).not.toHaveBeenCalled();
  });
});
