import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PaymentService } from './payment.service';

describe('PaymentService provider fee repair (PAY-FINAL-FIN-005)', () => {
  let service: any;
  let prisma: any;
  let tx: any;
  let ledger: any;
  let locked: any;

  const attempt = (overrides: Record<string, unknown> = {}) => ({
    id: 'attempt-1',
    reference: 'TH-UC-1',
    provider: 'PAYSTACK',
    status: 'PAID',
    providerTransactionId: '777',
    amount: new Prisma.Decimal('1000.00'),
    currency: 'NGN',
    responseSnapshot: {},
    ...overrides,
  });

  beforeEach(() => {
    locked = attempt();
    tx = {
      $queryRaw: jest.fn(async () => [locked]),
      paymentAttempt: { update: jest.fn(async ({ data }) => ({ ...locked, ...data })) },
      paymentEvent: { create: jest.fn() },
    };
    prisma = {
      ledgerTransaction: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (work: any) => work(tx)),
    };
    ledger = { postPaymentProviderFee: jest.fn(async () => ({ id: 'fee-1' })) };
    service = Object.create(PaymentService.prototype);
    service.prisma = prisma;
    service.ledgerService = ledger;
    service.logger = new Logger('test');
    service.verifyPaystackAttempt = jest.fn();
  });

  it('posts a missing fee from verified snapshot evidence under the canonical key', async () => {
    await service.repairMissingProviderFee(
      attempt({ responseSnapshot: { providerVerificationFeesMinor: 1500 } }),
      'corr-1',
    );

    expect(service.verifyPaystackAttempt).not.toHaveBeenCalled();
    expect(ledger.postPaymentProviderFee).toHaveBeenCalledWith(tx, expect.objectContaining({
      paymentAttemptId: 'attempt-1',
      currency: 'NGN',
      feeAmount: new Prisma.Decimal('15'),
    }));
    expect(tx.paymentEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: 'PROVIDER_FEE_REPAIRED' }),
    }));
  });

  it('verifies with the provider when no fee evidence was kept, and records it', async () => {
    service.verifyPaystackAttempt.mockResolvedValue({
      status: 'PAID', transactionId: '777', amount: 1000, currency: 'NGN', feesMinor: 2500,
    });

    await service.repairMissingProviderFee(attempt(), 'corr-1');

    expect(tx.paymentAttempt.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { responseSnapshot: expect.objectContaining({ providerVerificationFeesMinor: 2500 }) },
    }));
    expect(ledger.postPaymentProviderFee).toHaveBeenCalledWith(tx, expect.objectContaining({ feeAmount: new Prisma.Decimal('25') }));
  });

  it('does nothing once the fee posting exists', async () => {
    prisma.ledgerTransaction.findUnique.mockResolvedValue({ id: 'fee-1' });

    await service.repairMissingProviderFee(attempt({ responseSnapshot: { providerVerificationFeesMinor: 1500 } }), 'corr-1');

    expect(service.verifyPaystackAttempt).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses evidence for a different provider transaction', async () => {
    service.verifyPaystackAttempt.mockResolvedValue({
      status: 'PAID', transactionId: '999', amount: 1000, currency: 'NGN', feesMinor: 2500,
    });

    await service.repairMissingProviderFee(attempt(), 'corr-1');

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('skips a fee that is not smaller than the capture', async () => {
    await service.repairMissingProviderFee(
      attempt({ responseSnapshot: { providerVerificationFeesMinor: 100000 } }),
      'corr-1',
    );

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stops when the locked attempt is no longer the same paid capture', async () => {
    locked = attempt({ providerTransactionId: '888' });

    await service.repairMissingProviderFee(attempt({ responseSnapshot: { providerVerificationFeesMinor: 1500 } }), 'corr-1');

    expect(ledger.postPaymentProviderFee).not.toHaveBeenCalled();
  });

  it('leaves the attempt alone when provider verification is unavailable', async () => {
    service.verifyPaystackAttempt.mockRejectedValue(new Error('timeout'));

    await expect(service.repairMissingProviderFee(attempt(), 'corr-1')).resolves.toBeUndefined();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
