import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { OrderService } from './order.service';
import { StoreService } from 'src/store/store.service';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from 'src/notifications/notifications.service';
import { OrderStatus, PaymentStatus } from '@prisma/client';
import { OrderRefundService } from './order-refund.service';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';

describe('OrderService', () => {
  let service: OrderService;
  let prisma: any;
  let notifications: any;
  let refundService: any;
  let escrowService: any;
  let financeSyncService: any;

  beforeEach(() => {
    prisma = {
      brand: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      order: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn(),
      },
      $transaction: jest.fn(),

      $queryRaw: jest.fn().mockResolvedValue([{ id: 'brand_1' }]),
    };

    notifications = {
      create: jest.fn(),
      emitOrderUpdated: jest.fn(),
    };

    refundService = {
      initiateRefund: jest.fn(),
    };

    escrowService = {
      releaseShipmentPortion: jest.fn(),
      autoConfirmDeliveredOrders: jest.fn(),
      releaseEligibleFinalPortions: jest.fn(),
    };

    financeSyncService = {
      syncPaidOrdersByOrderIds: jest.fn(),
    };

    prisma.$transaction.mockImplementation(async (cb: any) => cb(prisma));

    service = new OrderService(
      prisma as PrismaService,
      notifications as NotificationsService,
      refundService as OrderRefundService,
      escrowService as StandardOrderEscrowService,
      financeSyncService as StandardOrderFinanceSyncService,
    );
  });

  it('blocks invalid status transitions', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.PENDING,
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });

    await expect(
      service.updateStatus('owner_1', 'order_1', OrderStatus.DELIVERED),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
  });

  // A failed shipment has no approved standard-order terminal resolution policy.
  // Characterize the existing fail-closed boundary, not a new refund decision.
  it.each([
    [OrderStatus.PROCESSING, 'ORDER_INVALID_STATUS_TRANSITION'],
    [OrderStatus.DELIVERED, 'ORDER_INVALID_STATUS_TRANSITION'],
    [OrderStatus.RETURNED, 'ORDER_INVALID_STATUS_TRANSITION'],
    [OrderStatus.CANCELLED, 'ORDER_CANCEL_BLOCKED_SUPER_ADMIN_ONLY'],
  ] as const)('does not let a brand force a shipped order to %s', async (next, error) => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.SHIPPED,
      paymentStatus: PaymentStatus.PAID,
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });

    await expect(service.updateStatus('owner_1', 'order_1', next)).rejects.toThrow(error);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
    expect(refundService.initiateRefund).not.toHaveBeenCalled();
    expect(escrowService.releaseShipmentPortion).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('does not reuse the unshipped SLA cancellation endpoint for a paid shipped order', async () => {
    prisma.order.findUnique = jest.fn().mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.SHIPPED,
      paymentStatus: PaymentStatus.PAID,
      buyerId: 'buyer_1',
      brand: { ownerId: 'owner_1' },
    });

    await expect(service.cancelOverdueOrderByAdmin('order_1', 'admin_1')).rejects.toThrow(
      'Only an unshipped (pending/processing) order can be cancelled for an SLA breach.',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
    expect(refundService.initiateRefund).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it.each([
    'REQUESTED',
    'SUBMITTING',
    'PROCESSING',
    'FAILED',
    'NEEDS_ATTENTION',
    'SETTLED',
  ])(
    'projects the current %s refund without inventing settlement or exposing provider errors',
    async (status) => {
      const requestedAt = new Date('2026-10-28T10:00:00Z');
      const settledAt =
        status === 'SETTLED' ? new Date('2026-10-28T11:00:00Z') : null;
      prisma.escrowHold = {
        findUnique: jest.fn().mockResolvedValue({
          status: status === 'SETTLED' ? 'REFUNDED' : 'REFUND_PENDING',
          refund: {
            status,
            amount: 15000,
            currency: 'NGN',
            createdAt: requestedAt,
            settledAt,
          },
        }),
      };
      prisma.financialDocument = {
        findFirst: jest.fn().mockResolvedValue(null),
      };
      prisma.ledgerTransaction = { findMany: jest.fn().mockResolvedValue([]) };
      const result = await (service as any).buildStandardOrderFinanceSnapshot({
        id: 'order_1',
        totalAmount: 15000,
        currency: 'NGN',
      });
      expect(result.breakdown.refund).toEqual({
        status,
        amount: 15000,
        currency: 'NGN',
        requestedAt,
        processedAt: settledAt,
      });
      expect(prisma.escrowHold.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.escrowHold.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            refund: {
              select: {
                status: true,
                amount: true,
                currency: true,
                createdAt: true,
                settledAt: true,
              },
            },
          }),
        }),
      );
    },
  );

  it('omits synthetic staff attribution from both standard-order party details without moving money', async () => {
    const staffId = 'synthetic-staff-private-id';
    const order = {
      id: 'order_1',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.REFUNDED,
      paymentReference: null,
      totalAmount: 15000,
      currency: 'NGN',
      contactInfo: null,
      shippingAddress: null,
      orderItems: [],
      items: [],
    };
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue(order);
    prisma.escrowHold = {
      findUnique: jest.fn().mockResolvedValue({
        status: 'REFUNDED',
        currency: 'NGN',
        refund: {
          status: 'SETTLED',
          amount: 15000,
          currency: 'NGN',
          actorId: staffId,
          createdAt: new Date('2026-12-20T10:00:00Z'),
          settledAt: new Date('2026-12-20T11:00:00Z'),
        },
      }),
    };
    prisma.dispute = { findFirst: jest.fn().mockResolvedValue({ id: 'synthetic-private-review-case' }) };
    prisma.financialDocument = { findFirst: jest.fn().mockResolvedValue(null) };
    prisma.ledgerTransaction = {
      findMany: jest.fn().mockResolvedValue([{
        id: 'ledger-fixture',
        actorId: staffId,
        type: 'REFUND',
        description: 'Refund',
        totalAmount: 15000,
        currency: 'NGN',
        createdAt: new Date('2026-12-20T11:00:00Z'),
        entries: [{
          id: 'entry-fixture',
          amount: 15000,
          direction: 'DEBIT',
          account: { code: 'fixture-account', entityId: staffId },
        }],
      }]),
    };
    const shopperFinanceSync = { syncPaidOrdersByOrderIds: jest.fn() };
    const shopperService = new StoreService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      escrowService as StandardOrderEscrowService,
      shopperFinanceSync as unknown as StandardOrderFinanceSyncService,
    );
    const brand: any = await service.findOne('brand_1', 'order_1');
    const shopper: any = await shopperService.getMyOrder('buyer_1', 'order_1');
    expect(shopper.hasActiveOrderDispute).toBe(true);
    expect(brand).not.toHaveProperty('hasActiveOrderDispute');
    expect(JSON.stringify(shopper)).not.toContain('synthetic-private-review-case');
    for (const detail of [brand, shopper]) {
      expect(detail).not.toHaveProperty('timelineEvents');
      expect(detail).not.toHaveProperty('progressEvents');
      expect(detail.financeBreakdown.ledgerTransactions).toHaveLength(1);
      expect(JSON.stringify(detail)).not.toContain(staffId);
      expect(JSON.stringify(detail)).not.toMatch(/"actorId"|"changedById"/);
    }
    expect(prisma.order.findFirst.mock.calls[0][0].where).toEqual({
      id: 'order_1', brandId: 'brand_1',
    });
    expect(prisma.order.findFirst.mock.calls[1][0].where).toEqual({
      id: 'order_1', buyerId: 'buyer_1',
    });
    expect(financeSyncService.syncPaidOrdersByOrderIds).not.toHaveBeenCalled();
    expect(shopperFinanceSync.syncPaidOrdersByOrderIds).not.toHaveBeenCalled();
    expect(prisma.order.update).not.toHaveBeenCalled();
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
    expect(escrowService.releaseShipmentPortion).not.toHaveBeenCalled();
  });

  it('refuses a transition when a concurrent command already moved the order', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.PROCESSING,
      paymentStatus: 'PAID',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });
    prisma.order.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.updateStatus('owner_1', 'order_1', OrderStatus.SHIPPED),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(escrowService.releaseShipmentPortion).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('allows valid transitions from processing to shipped', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.PROCESSING,
      paymentStatus: 'PAID',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });
    prisma.order.findUniqueOrThrow.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.SHIPPED,
    });

    const result = await service.updateStatus(
      'owner_1',
      'order_1',
      OrderStatus.SHIPPED,
    );

    expect(prisma.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'order_1',
          status: OrderStatus.PROCESSING,
          paymentStatus: PaymentStatus.PAID,
        },
        data: expect.objectContaining({ status: OrderStatus.SHIPPED }),
      }),
    );
    expect(notifications.create).toHaveBeenCalled();
    expect(result).toEqual({
      id: 'order_1',
      status: OrderStatus.SHIPPED,
      contactMasked: false,
      contactMaskedUntil: null,
    });
  });

  it('refuses a shipment whose staff permission was revoked before commit (CYCLE-I-I08-01)', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.PROCESSING,
      paymentStatus: 'PAID',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });

    prisma.$queryRaw
      .mockResolvedValueOnce([{ id: 'member_1' }])
      .mockResolvedValueOnce([]);

    await expect(
      service.updateStatus(
        'brand_1',
        'order_1',
        OrderStatus.SHIPPED,
        'staff_1',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prisma.order.updateMany).not.toHaveBeenCalled();
    expect(escrowService.releaseShipmentPortion).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('releases the first escrow tranche when the brand confirms shipment', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.PROCESSING,
      paymentStatus: 'PAID',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: null,
    });
    prisma.order.update.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.SHIPPED,
    });

    await service.updateStatus('owner_1', 'order_1', OrderStatus.SHIPPED);

    expect(escrowService.releaseShipmentPortion).toHaveBeenCalledWith(
      prisma,
      'order_1',
    );
  });

  it('initiates refund when transitioning a paid delivered order to returned', async () => {
    prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
    prisma.order.findFirst.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.DELIVERED,
      paymentStatus: 'PAID',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      brand: { name: 'Brand' },
      deliveredAt: new Date('2026-03-01T10:00:00.000Z'),
    });
    prisma.order.update.mockResolvedValue({
      id: 'order_1',
      status: OrderStatus.RETURNED,
    });

    await service.updateStatus('owner_1', 'order_1', OrderStatus.RETURNED);

    expect(refundService.initiateRefund).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        orderId: 'order_1',
        reason: 'ORDER_RETURNED',
        trigger: 'RETURN',
        actorId: 'owner_1',
      }),
    );
    expect(notifications.create).toHaveBeenCalledWith(
      'buyer_1',
      expect.anything(),
      expect.objectContaining({
        payload: expect.objectContaining({ refundStatus: 'PENDING' }),
      }),
    );
  });

  it.each([
    PaymentStatus.PENDING,
    PaymentStatus.FAILED,
    PaymentStatus.REFUNDED,
  ])(
    'blocks fulfillment transitions when order paymentStatus is %s',
    async (paymentStatus) => {
      prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
      prisma.order.findFirst.mockResolvedValue({
        id: 'order_1',
        status: OrderStatus.PROCESSING,
        paymentStatus,
        brandId: 'brand_1',
        buyerId: 'buyer_1',
        brand: { name: 'Brand' },
        deliveredAt: null,
      });

      await expect(
        service.updateStatus('owner_1', 'order_1', OrderStatus.SHIPPED),
      ).rejects.toThrow('ORDER_PAYMENT_REQUIRED');
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
      expect(escrowService.releaseShipmentPortion).not.toHaveBeenCalled();
    },
  );

  describe('shopper contact before dispatch', () => {
    const contactInfo = {
      email: 'dami.ade@gmail.com',
      phone: '+2348012345678',
    };
    const shippingAddress = {
      firstName: 'Dami',
      lastName: 'Ade',
      street: '12 Allen Avenue',
      city: 'Lagos',
      state: 'Lagos',
      country: 'Nigeria',
      phone: '+2348012345678',
    };
    const maskedEmail = 'd\u2022\u2022\u2022@gmail.com';
    const maskedPhone = '\u2022\u2022\u2022\u2022 5678';
    const buildOrder = (overrides: Record<string, unknown> = {}) => ({
      id: 'order_1',
      brandId: 'brand_1',
      buyerId: 'buyer_1',
      customerName: 'Dami Ade',
      contactInfo,
      shippingAddress,
      status: OrderStatus.PROCESSING,
      paymentStatus: PaymentStatus.PAID,
      paymentReference: null,
      totalAmount: 1000,
      deliveredAt: null,
      orderItems: [],
      createdAt: new Date('2026-03-12T07:00:00.000Z'),
      ...overrides,
    });

    beforeEach(() => {
      prisma.brand.findFirst.mockResolvedValue({ id: 'brand_1' });
      prisma.order.findMany = jest.fn();
      prisma.order.count = jest.fn().mockResolvedValue(2);
      prisma.order.aggregate = jest
        .fn()
        .mockResolvedValue({ _count: { id: 2 }, _sum: { totalAmount: 2000 } });
      prisma.order.groupBy = jest.fn().mockResolvedValue([]);
      prisma.order.findUnique = jest.fn();
      jest
        .spyOn(service as any, 'buildStandardOrderFinanceSnapshot')
        .mockResolvedValue({ breakdown: null, receipt: null });
    });

    it.each([
      OrderStatus.PENDING,
      OrderStatus.PROCESSING,
      OrderStatus.CANCELLED,
    ])(
      'masks email and phone on the brand order detail while %s',
      async (status) => {
        prisma.order.findFirst.mockResolvedValue(buildOrder({ status }));

        const detail: any = await service.findOne('brand_1', 'order_1');

        expect(detail.customerEmail).toBe(maskedEmail);
        expect(detail.customerPhone).toBe(maskedPhone);
        expect(detail.contactInfo).toEqual({
          email: maskedEmail,
          phone: maskedPhone,
        });
        expect(detail.shippingAddress).toEqual({
          ...shippingAddress,
          phone: maskedPhone,
        });
        expect(detail.formattedShippingAddress).toBe(
          '12 Allen Avenue, Lagos, Lagos, Nigeria',
        );
        expect(detail.customerName).toBe('Dami Ade');
        expect(detail.contactMasked).toBe(true);
        expect(detail.contactMaskedUntil).toBe('DISPATCH');
        expect(JSON.stringify(detail)).not.toMatch(/dami\.ade|2348012345678/);
      },
    );

    it.each([OrderStatus.SHIPPED, OrderStatus.DELIVERED, OrderStatus.RETURNED])(
      'shows the brand the full contact once the order is %s',
      async (status) => {
        prisma.order.findFirst.mockResolvedValue(buildOrder({ status }));

        const detail: any = await service.findOne('brand_1', 'order_1');

        expect(detail.customerEmail).toBe('dami.ade@gmail.com');
        expect(detail.customerPhone).toBe('+2348012345678');
        expect(detail.contactInfo).toEqual(contactInfo);
        expect(detail.shippingAddress).toEqual(shippingAddress);
        expect(detail.contactMasked).toBe(false);
        expect(detail.contactMaskedUntil).toBeNull();
      },
    );

    it('leaves the admin order detail unmasked before dispatch', async () => {
      prisma.order.findUnique.mockResolvedValue(buildOrder());

      const detail: any = await service.findOneForAdmin('order_1');

      expect(detail.customerEmail).toBe('dami.ade@gmail.com');
      expect(detail.customerPhone).toBe('+2348012345678');
      expect(detail.shippingAddress.phone).toBe('+2348012345678');
      expect(detail).not.toHaveProperty('contactMasked');
    });

    it('masks list rows before dispatch and matches email searches only on dispatched orders', async () => {
      prisma.order.findMany.mockResolvedValue([
        buildOrder({ id: 'order_1', status: OrderStatus.PROCESSING }),
        buildOrder({ id: 'order_2', status: OrderStatus.SHIPPED }),
      ]);

      const result: any = await service.findAll(
        'brand_1',
        1,
        20,
        undefined,
        'dami',
      );
      const [early, shipped] = result.items;

      expect(early.customerEmail).toBe(maskedEmail);
      expect(early.customerPhone).toBe(maskedPhone);
      expect(early.contactInfo).toEqual({
        email: maskedEmail,
        phone: maskedPhone,
      });
      expect(early.shippingAddress.phone).toBe(maskedPhone);
      expect(early.contactMasked).toBe(true);
      expect(shipped.customerEmail).toBe('dami.ade@gmail.com');
      expect(shipped.shippingAddress.phone).toBe('+2348012345678');
      expect(shipped.contactMasked).toBe(false);

      const where = prisma.order.findMany.mock.calls[0][0].where;
      const emailClause = where.OR.find((clause: any) => clause.contactInfo);
      expect(emailClause.status).toEqual({
        in: [OrderStatus.SHIPPED, OrderStatus.DELIVERED, OrderStatus.RETURNED],
      });
    });

    it('masks the order the brand gets back from a status change before dispatch', async () => {
      prisma.order.findFirst.mockResolvedValue(
        buildOrder({
          status: OrderStatus.PENDING,
          brand: { name: 'Brand', ownerId: 'owner_1' },
        }),
      );
      prisma.order.findUniqueOrThrow.mockResolvedValue(
        buildOrder({ status: OrderStatus.PROCESSING }),
      );

      const updated: any = await service.updateStatus(
        'brand_1',
        'order_1',
        OrderStatus.PROCESSING,
        'owner_1',
      );

      expect(updated.contactInfo).toEqual({
        email: maskedEmail,
        phone: maskedPhone,
      });
      expect(updated.shippingAddress.phone).toBe(maskedPhone);
      expect(updated.contactMasked).toBe(true);
    });

    it('gives the brand the full contact on the shipping status change', async () => {
      prisma.order.findFirst.mockResolvedValue(
        buildOrder({
          status: OrderStatus.PROCESSING,
          brand: { name: 'Brand', ownerId: 'owner_1' },
        }),
      );
      prisma.order.findUniqueOrThrow.mockResolvedValue(
        buildOrder({ status: OrderStatus.SHIPPED }),
      );

      const updated: any = await service.updateStatus(
        'brand_1',
        'order_1',
        OrderStatus.SHIPPED,
        'owner_1',
      );

      expect(updated.contactInfo).toEqual(contactInfo);
      expect(updated.contactMasked).toBe(false);
    });
  });
});
