import { ConflictException } from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { assertSharedCaptureRefundCeiling } from './capture-refund-ceiling';
import { StandardOrderRefundsService } from './standard-order-refunds.service';

describe('Shared capture refund ceiling across standard & custom engines (CYCLE-B-B07-01)', () => {
  it('blocks a standard-order refund when prior custom-order refunds consume the shared capture headroom', async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue({ paymentReference: 'TH-UC-mix-1' }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'ord-1',
          paymentStatus: PaymentStatus.PAID,
          totalAmount: new Prisma.Decimal('6000.00'),
          currency: 'NGN',
        }),
      },
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: 'attempt-mix-1',
          reference: 'TH-UC-mix-1',
          provider: 'PAYSTACK',
          status: 'PAID',
          amount: new Prisma.Decimal('10000.00'),
          currency: 'NGN',
          settlementAmount: new Prisma.Decimal('10000.00'),
          settlementCurrency: 'NGN',
          responseSnapshot: {},
        },
      ]),
      standardOrderRefund: {
        findUnique: jest.fn().mockResolvedValue(null),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: new Prisma.Decimal('0.00') } }),
        create: jest.fn(),
      },
      customOrderQueueRefund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: new Prisma.Decimal('5000.00') } }),
      },
    };
    const escrow: any = {
      lockHoldByOrderId: jest.fn().mockResolvedValue({
        id: 'hold-1',
        totalAmount: new Prisma.Decimal('6000.00'),
        currency: 'NGN',
      }),
    };
    const service = new StandardOrderRefundsService(
      {} as any,
      escrow,
      {} as any,
      {} as any,
    );

    await expect(
      service.requestInTransaction(tx, {
        orderId: 'ord-1',
        trigger: 'ADMIN',
        reason: 'Mixed cart refund overrun',
      }),
    ).rejects.toThrow(ConflictException);
    expect(tx.standardOrderRefund.create).not.toHaveBeenCalled();
  });

  it('blocks custom/standard refunds when capture has an active Paystack dispute or lost chargeback consuming headroom', async () => {
    const baseTx = (stdSum: number, cusSum: number): any => ({
      standardOrderRefund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: stdSum } }),
      },
      customOrderQueueRefund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: cusSum } }),
      },
    });

    await expect(
      assertSharedCaptureRefundCeiling(baseTx(0, 0), {
        paymentAttemptId: 'attempt-1',
        captureAmount: new Prisma.Decimal('10000.00'),
        captureCurrency: 'NGN',
        captureSnapshot: { hasActivePaystackDispute: true },
        newRefundAmount: 3000,
        newRefundCurrency: 'NGN',
      }),
    ).rejects.toThrow('CAPTURE_HAS_ACTIVE_PROVIDER_DISPUTE');

    await expect(
      assertSharedCaptureRefundCeiling(baseTx(2000, 1000), {
        paymentAttemptId: 'attempt-1',
        captureAmount: new Prisma.Decimal('10000.00'),
        captureCurrency: 'NGN',
        captureSettlementAmount: new Prisma.Decimal('10000.00'),
        captureSettlementCurrency: 'NGN',
        captureSnapshot: {
          hasLostPaystackChargeback: true,
          paystackDisputes: { d1: { outcome: 'LOST', refundAmount: 5000 } },
        },
        newRefundAmount: 2500,
        newRefundCurrency: 'NGN',
      }),
    ).rejects.toThrow('ORDER_REFUND_EXCEEDS_CAPTURE');

    await expect(
      assertSharedCaptureRefundCeiling(baseTx(2000, 1000), {
        paymentAttemptId: 'attempt-1',
        captureAmount: new Prisma.Decimal('10000.00'),
        captureCurrency: 'NGN',
        captureSettlementAmount: new Prisma.Decimal('10000.00'),
        captureSettlementCurrency: 'NGN',
        captureSnapshot: {
          hasLostPaystackChargeback: true,
          paystackDisputes: { d1: { outcome: 'LOST', refundAmount: 5000 } },
        },
        newRefundAmount: 2000,
        newRefundCurrency: 'NGN',
      }),
    ).resolves.toBeUndefined();
  });
});
