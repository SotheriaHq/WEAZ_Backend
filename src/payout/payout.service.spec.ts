import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { PayoutService } from './payout.service';
import { PrismaService } from '../prisma/prisma.service';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { StandardOrderFinanceSyncService } from 'src/finance/standard-order-finance-sync.service';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { PasswordService } from 'src/auth/helper/password.service';
import { EmailService } from 'src/email/email.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import { AdminAuditService } from 'src/admin/services/admin-audit.service';
import { LedgerService } from 'src/finance/ledger.service';

const BRAND_ID = 'brand-1';
const USER_ID = 'user-1';

describe('PayoutService', () => {
  let service: PayoutService;
  let prisma: any;
  let emailService: { send: jest.Mock; getAppName: jest.Mock };
  let passwordService: { hashPassword: jest.Mock; verifyPassword: jest.Mock };

  beforeEach(async () => {
    prisma = {
      user: { findUnique: jest.fn() },
      brand: { findUnique: jest.fn() },
      emailLoginCode: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      payout: { create: jest.fn() },
      storePaymentAccount: { findUnique: jest.fn().mockResolvedValue({ destinationRevision: 1 }) },
      payoutDestinationOwnership: { findUnique: jest.fn().mockResolvedValue(null) },
      $queryRaw: jest.fn(),
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
    };

    emailService = {
      send: jest.fn().mockResolvedValue({ status: 'QUEUED' }),
      getAppName: jest.fn().mockReturnValue('ARU'),
    };
    passwordService = {
      hashPassword: jest.fn().mockResolvedValue('hashed-code'),
      verifyPassword: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PayoutService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StandardOrderEscrowService,
          useValue: { getReleasedBalance: jest.fn() },
        },
        {
          provide: StandardOrderFinanceSyncService,
          useValue: { syncPaidOrdersByOrderIds: jest.fn() },
        },
        {
          provide: CustomOrderFinanceSyncService,
          useValue: { syncBrand: jest.fn() },
        },
        { provide: PasswordService, useValue: passwordService },
        { provide: EmailService, useValue: emailService },
        {
          provide: BrandBalanceService,
          useValue: {
            getDebtSnapshot: jest.fn().mockResolvedValue({
              outstanding: 0,
              currency: 'NGN',
              count: 0,
              oldestAt: null,
              inDebt: false,
            }),
            applyEarningsToDebt: jest
              .fn()
              .mockResolvedValue({ recovered: 0, remaining: 0 }),
          },
        },
        {
          provide: AdminAuditService,
          useValue: {
            safeLogInTransaction: jest.fn(async (tx: any, entry: any) => {
              await tx.adminAuditLog?.create?.({ data: entry });
            }),
          },
        },
        {
          provide: LedgerService,
          useValue: {
            postPayoutDisbursed: jest.fn().mockResolvedValue({}),
          },
        },
      ],
    }).compile();

    service = module.get<PayoutService>(PayoutService);

    jest
      .spyOn(service as any, 'assertBrandExists')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'assertPayoutAccountReadyForRequest')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'syncFinanceSources')
      .mockResolvedValue(undefined);
    jest
      .spyOn(service as any, 'calculateAvailableBalance')
      .mockResolvedValue(50_000);
    jest
      .spyOn(service as any, 'reserveLedgerSources')
      .mockResolvedValue(undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  const verifiedUser = () =>
    prisma.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'brand@example.com',
      isEmailVerified: true,
    });

  it('takes the withdrawable balance from the ledger position alone', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          released: '1000.00',
          reserved: '200.00',
          paidOut: '300.00',
          manualNetDebit: '50.00',
        },
      ]),
      order: { findMany: jest.fn() },
    };
    const snapshot = await (service as any).calculateBalanceSnapshot(
      BRAND_ID,
      client,
    );
    expect(snapshot).toEqual({
      availableBalance: 450,
      releasedBalance: 1000,
      reservedPayoutBalance: 200,
      paidOutBalance: 300,
      frozenForDispute: 0,
      ledgerBalance: 450,
    });
    expect(client.order.findMany).not.toHaveBeenCalled();
  });

  it('keeps money frozen by an open dispute out of the withdrawable balance', async () => {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          released: '80440.00',
          frozenForDispute: '55440.00',
          reserved: '0.00',
          paidOut: '0.00',
          manualNetDebit: '0.00',
        },
      ]),
      order: { findMany: jest.fn() },
    };
    const snapshot = await (service as any).calculateBalanceSnapshot(
      BRAND_ID,
      client,
    );
    expect(snapshot).toEqual({
      availableBalance: 25000,
      releasedBalance: 80440,
      reservedPayoutBalance: 0,
      paidOutBalance: 0,
      frozenForDispute: 55440,
      ledgerBalance: 80440,
    });
    const sql = client.$queryRaw.mock.calls[0][0];
    const text = String(sql.strings?.join('?') ?? sql.sql ?? sql);
    expect(text).toContain('"CustomOrderDisputeFundsRelease"');
    expect(text).toContain("status = 'PAYOUT_ELIGIBLE'");
    expect(sql.values).toEqual(
      expect.arrayContaining([
        'OPEN',
        'BRAND_RESPONDED',
        'ADMIN_REVIEW',
        'AWAITING_PARTY_CONSENT',
      ]),
    );
  });

  // Scaled synthetic positions from the refund-after-payout financial
  // regression; use actual balance calculation, not the available mock.
  const debtPosition = (released: string) => {
    (service as any).calculateAvailableBalance.mockRestore();
    prisma.$queryRaw.mockResolvedValue([{
      released, reserved: '0.00', paidOut: '70000.00',
      manualNetDebit: '0.00', frozenForDispute: '0.00',
    }]);
  };

  describe('requestPayout', () => {
    it.each([['0.00', -70000], ['45000.00', -25000]])(
      'does not request a payout challenge while released earnings %s leave debt',
      async (released, available) => {
        verifiedUser();
        debtPosition(released);
        expect(await (service as any).calculateBalanceSnapshot(BRAND_ID)).toMatchObject({
          availableBalance: available, ledgerBalance: available,
        });
        await expect(service.requestPayout(BRAND_ID, 5000, USER_ID))
          .rejects.toThrow(`Insufficient balance. Available: ${available}`);
        expect(emailService.send).not.toHaveBeenCalled();
        expect(prisma.emailLoginCode.create).not.toHaveBeenCalled();
        expect(prisma.emailLoginCode.updateMany).not.toHaveBeenCalled();
        expect(prisma.payout.create).not.toHaveBeenCalled();
        expect((service as any).reserveLedgerSources).not.toHaveBeenCalled();
      },
    );

    it('allows only a mock payout challenge from excess earnings after the synthetic debt is recovered', async () => {
      verifiedUser();
      debtPosition('81000.00');
      expect(await (service as any).calculateBalanceSnapshot(BRAND_ID)).toMatchObject({
        availableBalance: 11000, ledgerBalance: 11000,
      });
      prisma.emailLoginCode.findFirst.mockResolvedValue(null);
      prisma.brand.findUnique.mockResolvedValue({ name: 'Synthetic brand' });
      await expect(service.requestPayout(BRAND_ID, 5000, USER_ID)).resolves.toMatchObject({
        challengeRequired: true, amount: 5000,
      });
      expect(emailService.send).toHaveBeenCalledTimes(1);
      expect(prisma.payout.create).not.toHaveBeenCalled();
      expect((service as any).reserveLedgerSources).not.toHaveBeenCalled();
    });


    it('emails a code and creates NO payout', async () => {
      verifiedUser();
      prisma.emailLoginCode.findFirst.mockResolvedValue(null);
      prisma.brand.findUnique.mockResolvedValue({ name: 'Danny' });

      const result = await service.requestPayout(BRAND_ID, 12_000, USER_ID);

      expect(result.challengeRequired).toBe(true);
      expect(result.amount).toBe(12_000);
      expect(result.emailHint).toBe('br***@example.com');
      expect(emailService.send).toHaveBeenCalledTimes(1);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('refuses when the account email is not verified', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: USER_ID,
        email: 'brand@example.com',
        isEmailVerified: false,
      });

      await expect(
        service.requestPayout(BRAND_ID, 12_000, USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('refuses without a signed-in actor, so no payout is unattributable', async () => {
      await expect(
        service.requestPayout(BRAND_ID, 12_000, null),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('supersedes any code still in flight, so only the newest one works', async () => {
      verifiedUser();
      prisma.emailLoginCode.findFirst.mockResolvedValue(null);
      prisma.brand.findUnique.mockResolvedValue({ name: 'Danny' });

      await service.requestPayout(BRAND_ID, 12_000, USER_ID);

      expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ usedAt: expect.any(Date) }),
        }),
      );
    });

    it('holds a cooldown so pressing again does not invalidate the code being read', async () => {
      verifiedUser();
      prisma.emailLoginCode.findFirst.mockResolvedValue({
        createdAt: new Date(Date.now() - 5_000),
      });

      await expect(
        service.requestPayout(BRAND_ID, 12_000, USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it('validates the payout BEFORE sending anything', async () => {
      verifiedUser();
      (service as any).calculateAvailableBalance.mockResolvedValue(1_000);

      await expect(
        service.requestPayout(BRAND_ID, 12_000, USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(emailService.send).not.toHaveBeenCalled();
    });
  });

  describe('confirmPayoutRequest', () => {
    const liveCode = (overrides: Record<string, unknown> = {}) => ({
      id: 'code-1',
      codeHash: 'hashed-code',
      attempts: 0,
      pendingValue: `${BRAND_ID}|12000.00`,
      ...overrides,
    });

    beforeEach(() => {
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
    });

    it('creates the payout for the amount the CODE authorised', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
      prisma.payout.create.mockResolvedValue({
        id: 'payout-1',
        currency: 'NGN',
        amount: 12_000,
        status: 'PENDING_APPROVAL',
      });

      await service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID);

      expect(prisma.payout.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ amount: 12_000, brandId: BRAND_ID }),
        }),
      );
    });

    it('spends the code in the same transaction that writes the payout', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 1 });
      prisma.payout.create.mockResolvedValue({
        id: 'payout-1',
        currency: 'NGN',
        amount: 12_000,
        status: 'PENDING_APPROVAL',
      });

      await service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID);

      expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'code-1', usedAt: null }),
        }),
      );
    });

    it('produces no payout when the code was already claimed', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      prisma.emailLoginCode.updateMany
        .mockResolvedValueOnce({ count: 1 }) // attempt reserved
        .mockResolvedValueOnce({ count: 0 }); // spend claim lost the race

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('rejects a code issued for a different brand', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(
        liveCode({ pendingValue: 'other-brand|12000.00' }),
      );

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('counts a wrong code against the attempt budget', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      passwordService.verifyPassword.mockResolvedValue(false);

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '000000', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'code-1',
          usedAt: null,
          expiresAt: { gt: expect.any(Date) },
          attempts: { lt: 5 },
        },
        data: { attempts: { increment: 1 } },
      });
      expect(prisma.emailLoginCode.update).not.toHaveBeenCalled();
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('never compares a code once the budget is spent (concurrent guesses)', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(
        liveCode({ attempts: 4 }),
      );
      prisma.emailLoginCode.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(passwordService.verifyPassword).not.toHaveBeenCalled();
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('burns the code once the attempt budget is spent', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(
        liveCode({ attempts: 4 }),
      );
      passwordService.verifyPassword.mockResolvedValue(false);

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '000000', USER_ID),
      ).rejects.toThrow(/Too many incorrect codes/);

      expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith({
        where: { id: 'code-1', usedAt: null, attempts: { gte: 5 } },
        data: { usedAt: expect.any(Date) },
      });
    });

    it.each([['0.00', -70000], ['45000.00', -25000]])(
      'rejects an otherwise valid pre-clawback payout challenge when released earnings %s leave debt',
      async (released, available) => {
        debtPosition(released);
        prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
        await expect(service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID))
          .rejects.toThrow(`Insufficient balance. Available: ${available}`);
        expect(passwordService.verifyPassword).toHaveBeenCalledTimes(1);
        // Count the security attempt normally, but never consume the challenge
        // as a successful payout or enter the financial write transaction.
        expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledTimes(1);
        expect(prisma.emailLoginCode.updateMany).toHaveBeenCalledWith(expect.objectContaining({
          data: { attempts: { increment: 1 } },
        }));
        expect(prisma.emailLoginCode.update).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.payout.create).not.toHaveBeenCalled();
        expect((service as any).reserveLedgerSources).not.toHaveBeenCalled();
        expect(emailService.send).not.toHaveBeenCalled();
      },
    );

    it('re-checks the balance at confirmation, not just at request', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      (service as any).calculateAvailableBalance.mockResolvedValue(1_000);

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('re-checks the payout account at confirmation', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      (service as any).assertPayoutAccountReadyForRequest.mockRejectedValue(
        new BadRequestException('nope'),
      );

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('rejects when there is no live code at all', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(null);

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    const created = { id: 'payout-1', currency: 'NGN', amount: 12_000, status: 'PENDING_APPROVAL' };

    it('records the destination revision the code authorised', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode({ pendingValue: `${BRAND_ID}|12000.00|r1` }));
      prisma.payout.create.mockResolvedValue(created);

      await service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID);

      expect(prisma.payout.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ destinationRevision: 1, destinationOwnershipId: null }),
        }),
      );
    });

    it('refuses when the payout account changed after the code was issued', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode({ pendingValue: `${BRAND_ID}|12000.00|r1` }));
      prisma.storePaymentAccount.findUnique.mockResolvedValue({ destinationRevision: 2 });

      await expect(service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID)).rejects.toThrow(
        ConflictException,
      );
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('accepts a code issued before destination binding, recording the current revision', async () => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode());
      prisma.storePaymentAccount.findUnique.mockResolvedValue({ destinationRevision: 3 });
      prisma.payout.create.mockResolvedValue(created);

      await service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID);

      expect(prisma.payout.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ destinationRevision: 3 }) }),
      );
    });

    it.each([
      ['a malformed revision', `${BRAND_ID}|12000.00|r0`],
      ['a non-numeric revision', `${BRAND_ID}|12000.00|rx`],
      ['an extra segment', `${BRAND_ID}|12000.00|r1|extra`],
    ])('rejects a code value with %s', async (_label, pendingValue) => {
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode({ pendingValue }));

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
    });

    it('refuses an unverified destination only when enforcement is on', async () => {
      process.env = { ...previousEnvironment, PAYOUT_DESTINATION_OWNERSHIP_ENFORCED: 'true' };
      prisma.emailLoginCode.findFirst.mockResolvedValue(liveCode({ pendingValue: `${BRAND_ID}|12000.00|r1` }));

      await expect(
        service.confirmPayoutRequest(BRAND_ID, '123456', USER_ID),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.payout.create).not.toHaveBeenCalled();
      process.env = previousEnvironment;
    });
  });

  describe('destination binding at request', () => {
    it('binds the emailed code to the current destination revision', async () => {
      verifiedUser();
      prisma.emailLoginCode.findFirst.mockResolvedValue(null);
      prisma.brand.findUnique.mockResolvedValue({ name: 'Danny' });
      prisma.storePaymentAccount.findUnique.mockResolvedValue({ destinationRevision: 4 });

      await service.requestPayout(BRAND_ID, 12_000, USER_ID);

      expect(prisma.emailLoginCode.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ pendingValue: `${BRAND_ID}|12000.00|r4` }),
        }),
      );
    });
  });

  const previousEnvironment = process.env;
  afterAll(() => { process.env = previousEnvironment; });
  describe('cancelFailedPayout (CYCLE-B-B09-01 / CYCLE-B-REV-06)', () => {
    it('enforces verified user, checks live Paystack transfer status outside DB locks, escalates unexpected SUCCESS without releasing, and writes audit logs on confirmed failure', async () => {
      process.env = { ...previousEnvironment };
      process.env.PAYSTACK_DEPLOYMENT = 'test';
      process.env.PAYSTACK_MERCHANT_ID = 'fixture';
      process.env.PAYSTACK_SECRET_KEY = 'sk_test_' + 'a'.repeat(40);
      prisma.brand.findUnique.mockResolvedValue({ ownerId: USER_ID });
      prisma.user.findUnique.mockResolvedValue({
        id: USER_ID,
        status: 'ACTIVE',
        isEmailVerified: true,
      });

      const unverifiedPrisma = prisma.user.findUnique;
      unverifiedPrisma.mockResolvedValueOnce({
        id: USER_ID,
        status: 'ACTIVE',
        isEmailVerified: false,
      });
      await expect(
        service.cancelFailedPayout(BRAND_ID, 'p_any', USER_ID),
      ).rejects.toThrow('verified active brand owner');

      prisma.payout = {
        create: jest.fn(),
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'p_uncertain',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            amount: 5000,
            currency: 'NGN',
            status: 'FAILED',
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date(),
            providerTransferReference: 'wiez-payout-p_uncertain',
            providerTransferStatus: 'OUTCOME_UNKNOWN',
          })
          // Unexpected Paystack SUCCESS outside lock -> inside lock reads current
          .mockResolvedValueOnce({
            id: 'p_paid_ext',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            amount: 5000,
            currency: 'NGN',
            status: 'FAILED',
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date(),
            providerTransferReference: 'wiez-payout-p_paid_ext',
            providerTransferStatus: 'OUTCOME_UNKNOWN',
          })
          .mockResolvedValueOnce({
            id: 'p_paid_ext',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            amount: 5000,
            currency: 'NGN',
            status: 'FAILED',
            transferLeaseToken: null,
          })
          // Confirmed failed -> outside lock + inside lock + final findUnique
          .mockResolvedValueOnce({
            id: 'p_failed',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            amount: 5000,
            currency: 'NGN',
            status: 'FAILED',
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date(),
            providerTransferReference: 'wiez-payout-p_failed',
            providerTransferCode: 'TRF_failed',
            providerTransferStatus: 'FAILED',
            failureReason: 'Bank rejected',
          })
          .mockResolvedValueOnce({
            id: 'p_failed',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            amount: 5000,
            currency: 'NGN',
            status: 'FAILED',
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date(),
            providerTransferReference: 'wiez-payout-p_failed',
            providerTransferCode: 'TRF_failed',
            providerTransferStatus: 'FAILED',
            failureReason: 'Bank rejected',
          })
          .mockResolvedValueOnce({
            id: 'p_failed',
            brandId: BRAND_ID, paystackMerchantId: 'fixture', paystackEnvironment: 'test',
            status: 'REJECTED',
          }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      prisma.customOrderLedgerAllocation = {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { netBrandAmount: 3000 },
          _count: { id: 1 },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      prisma.payoutLedgerSourceAllocation = {
        aggregate: jest.fn().mockResolvedValue({
          _sum: { amount: 2000 },
          _count: { id: 1 },
        }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      prisma.payoutEvent = {
        create: jest.fn().mockResolvedValue({}),
      };
      prisma.operationalAlert = {
        upsert: jest.fn().mockResolvedValue({}),
      };
      prisma.adminAuditLog = {
        create: jest.fn().mockResolvedValue({}),
      };

      (global as any).fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: true,
            data: {
              reference: 'wiez-payout-p_uncertain',
              amount: 500000,
              currency: 'NGN',
              status: 'pending',
            },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: true,
            data: {
              reference: 'wiez-payout-p_paid_ext',
              amount: 500000,
              currency: 'NGN',
              status: 'success',
            },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: true,
            data: {
              reference: 'wiez-payout-p_failed',
              transfer_code: 'TRF_failed',
              amount: 500000,
              currency: 'NGN',
              status: 'failed',
            },
          }),
        });

      await expect(
        service.cancelFailedPayout(BRAND_ID, 'p_uncertain', USER_ID),
      ).rejects.toThrow('Provider transfer outcome is not confirmed failed yet');

      await expect(
        service.cancelFailedPayout(BRAND_ID, 'p_paid_ext', USER_ID),
      ).rejects.toThrow('Provider confirmed this payout transfer succeeded');
      expect(prisma.payout.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'p_paid_ext' },
          data: expect.objectContaining({ status: 'RECONCILIATION_REVIEW' }),
        }),
      );
      expect(prisma.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();

      const cancelled = await service.cancelFailedPayout(
        BRAND_ID,
        'p_failed',
        USER_ID,
        {
          headers: { 'x-correlation-id': 'corr-cancel-1', 'user-agent': 'jest' },
          socket: { remoteAddress: '127.0.0.1' },
        } as any,
      );
      expect(cancelled).toMatchObject({ id: 'p_failed', status: 'REJECTED' });
      expect(prisma.customOrderLedgerAllocation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ payoutId: 'p_failed' }),
          data: { payoutId: null },
        }),
      );
      expect(prisma.payoutLedgerSourceAllocation.deleteMany).toHaveBeenCalledWith(
        { where: { payoutId: 'p_failed' } },
      );
      expect(prisma.adminAuditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            actorUserId: USER_ID,
            targetType: 'Payout',
            targetId: 'p_failed',
            metadata: expect.objectContaining({
              operation: 'CANCEL_FAILED_PAYOUT',
              releasedReservationAmount: 5000,
              providerVerificationOutcome: 'CONFIRMED_FAILED',
              correlationId: 'corr-cancel-1',
            }),
          }),
        }),
      );
    });
  });
});
