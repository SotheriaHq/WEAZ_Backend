import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { PayoutStatus, Role } from '@prisma/client';
import { createHmac } from 'crypto';
import { AdminPayoutsService } from './admin-payouts.service';
import { LedgerService } from 'src/finance/ledger.service';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import { verifyPaystackTransferForRelease } from 'src/finance/payout-reservation-release';
import * as destinationOwnership from 'src/payout/destination-ownership/destination-ownership.store';

describe('AdminPayoutsService', () => {
  const prisma = {
    payout: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    payoutEvent: {
      create: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    webhookIngressAudit: {
      create: jest.fn(),
    },
    storePaymentAccount: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  } as any;

  const ledgerService = {
    postPayoutDisbursed: jest.fn(),
    postPayoutReversed: jest.fn(),
  } as any;

  const financialDocumentsService = {
    issuePayoutSettlementStatement: jest.fn(),
    issueCommissionInvoice: jest.fn(),
  } as any;

  const webhookEventsQueue = {
    enqueuePayoutWebhook: jest.fn(),
  } as any;

  const service = new AdminPayoutsService(
    prisma,
    ledgerService as LedgerService,
    financialDocumentsService as FinancialDocumentsService,
    webhookEventsQueue,
  );

  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'user-agent': 'jest' },
  } as any;

  const originalEnv = process.env;
  afterEach(() => { process.env = originalEnv; });
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, PAYSTACK_DEPLOYMENT:'sit', PAYSTACK_MERCHANT_ID:'fixture',
      PAYSTACK_SECRET_KEY:['sk','test','a'.repeat(40)].join('_'), PAYSTACK_EXECUTION_SUSPENDED:'false',
      PAYSTACK_PAYOUT_FINALIZE_ENABLED:'true', PAYSTACK_LEGACY_WEBHOOK_UNTIL:new Date(Date.now()+60000).toISOString() };
    process.env.PAYSTACK_PAYOUT_TRANSFERS_ENABLED = 'true';
    (global as any).fetch = jest.fn();
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        ...prisma,
        $queryRaw: jest.fn().mockResolvedValue([]),
        adminAuditLog: { create: jest.fn() },
      }),
    );
  });

  it.each([null, 'foreign-merchant'])('keeps reservations when transfer origin is %s', async (merchantId) => {
    const result = await verifyPaystackTransferForRelease({
      amount: 5000,
      currency: 'NGN',
      providerTransferInitiatedAt: new Date(),
      providerTransferReference: 'wiez-payout-origin-test',
      paystackMerchantId: merchantId,
      paystackEnvironment: 'test',
    });
    expect(result.outcome).toBe('AMBIGUOUS');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('blocks non-superadmin claim when payout is owned by another admin', async () => {
    prisma.payout.findUnique.mockResolvedValue({
      id: 'p_1',
      status: PayoutStatus.PENDING_APPROVAL,
      assignedAdminId: 'admin_1',
    });

    await expect(
      service.claim('p_1', 'admin_2', Role.Admin, req),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires ownership before non-superadmin status updates', async () => {
    prisma.payout.findUnique.mockResolvedValue({
      id: 'p_1',
      status: PayoutStatus.PENDING_APPROVAL,
      assignedAdminId: null,
      statusReason: null,
    });

    await expect(
      service.updateStatus(
        'p_1',
        { status: PayoutStatus.APPROVED },
        'admin_1',
        Role.Admin,
        req,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses approval when the payout now needs money frozen by an open dispute', async () => {
    prisma.payout.findUnique.mockResolvedValue({
      id: 'p_frozen',
      brandId: 'brand_1',
      amount: 80440,
      currency: 'NGN',
      status: PayoutStatus.PENDING_APPROVAL,
      assignedAdminId: 'admin_1',
      statusReason: null,
      providerTransferInitiatedAt: null,
    });
    const update = jest.fn();
    const queryRaw = jest.fn(async (sql: any) => {
      const text = String(sql?.strings?.join('?') ?? sql?.sql ?? '');
      if (text.includes('"frozenForDispute"')) {
        // Requested before the dispute: 80,440 reserved against 80,440
        // released, of which 55,440 is now frozen.
        return [
          {
            released: '80440.00',
            frozenForDispute: '55440.00',
            reserved: '80440.00',
            paidOut: '0.00',
            manualNetDebit: '0.00',
          },
        ];
      }
      return [];
    });
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        $queryRaw: queryRaw,
        payout: { findUnique: prisma.payout.findUnique, update },
        payoutEvent: { create: jest.fn(), findFirst: jest.fn() },
        adminAuditLog: { create: jest.fn() },
      }),
    );

    await expect(
      service.updateStatus(
        'p_frozen',
        { status: PayoutStatus.APPROVED },
        'admin_1',
        Role.Admin,
        req,
      ),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'PAYOUT_FUNDS_FROZEN_FOR_DISPUTE',
        frozenForDispute: '55440.00',
        shortfall: '55440.00',
      }),
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('updates payout status when owned by actor', async () => {
    prisma.payout.findUnique.mockResolvedValue({
      id: 'p_1',
      brandId: 'brand_1',
      amount: 2500,
      currency: 'NGN',
      status: PayoutStatus.PENDING_APPROVAL,
      assignedAdminId: 'admin_1',
      statusReason: null,
      failureReason: null,
      paidAt: null,
      processedAt: null,
      approvedAt: null,
      providerTransferFinalizedAt: null,
      providerTransferReversedAt: null,
    });

    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        $queryRaw: jest.fn().mockResolvedValue([]),
        payout: {
          findUnique: prisma.payout.findUnique,
          update: jest.fn().mockResolvedValue({
            id: 'p_1',
            brandId: 'brand_1',
            amount: 2500,
            currency: 'NGN',
            status: PayoutStatus.APPROVED,
            brand: { id: 'brand_1', name: 'Brand One' },
          }),
        },
        payoutEvent: {
          create: jest.fn().mockResolvedValue(undefined),
        },
        adminAuditLog: {
          create: jest.fn().mockResolvedValue(undefined),
        },
      }),
    );

    const result = await service.updateStatus(
      'p_1',
      { status: PayoutStatus.APPROVED, reason: 'Approved for payout' },
      'admin_1',
      Role.Admin,
      req,
    );

    expect(result).toEqual({
      id: 'p_1',
      brandId: 'brand_1',
      amount: 2500,
      currency: 'NGN',
      status: PayoutStatus.APPROVED,
      brand: { id: 'brand_1', name: 'Brand One' },
    });
  });

  it('requires an active payment account before transfer initiation', async () => {
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        $queryRaw: jest.fn().mockResolvedValue(undefined),
        payout: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'p_1',
            brandId: 'brand_1',
            amount: 2500,
            currency: 'NGN',
            status: PayoutStatus.APPROVED,
            assignedAdminId: 'admin_1',
            providerTransferCode: null,
            providerTransferReference: null,
          }),
        },
        storePaymentAccount: {
          findUnique: jest.fn().mockResolvedValue(null),
        },
      }),
    );

    await expect(
      service.initiateTransfer('p_1', 'admin_1', Role.Admin, req),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  it.each(['initiate', 'finalize'])(
    'blocks %s transfer execution during a brand safety suspension',
    async (operation) => {
      const sourceCheck = jest
        .spyOn(service as any, 'assertPayoutSourceReservations')
        .mockResolvedValue(undefined);
      prisma.$transaction.mockImplementation(async (callback: any) =>
        callback({
          $queryRaw: jest.fn().mockResolvedValue(undefined),
          payout: {
            findUnique: jest.fn().mockResolvedValue({
              id: 'p_1',
              brandId: 'brand_1',
              amount: 6000,
              currency: 'NGN',
              status:
                operation === 'finalize'
                  ? PayoutStatus.PROCESSING
                  : PayoutStatus.APPROVED,
              assignedAdminId: 'admin_1',
              providerTransferCode: 'TRF_pending',
              providerTransferStatus: 'otp',
            }),
          },
          storePaymentAccount: {
            findUnique: jest.fn().mockResolvedValue({
              status: 'ACTIVE',
              paystackMerchantId: 'fixture', paystackEnvironment: 'test', bankCode: '058',
              transferRecipientCode: 'RCP_1',
              transferRecipientActive: true,
            }),
          },
          brand: {
            findUnique: jest.fn().mockResolvedValue({
              verificationStatus: 'APPROVED',
              owner: { status: 'SUSPENDED' },
            }),
          },
        }),
      );
      try {
        const request =
          operation === 'initiate'
            ? service.initiateTransfer('p_1', 'admin_1', Role.Admin, req)
            : service.finalizeTransferOtp(
                'p_1',
                '123456',
                'admin_1',
                Role.Admin,
                req,
              );
        await expect(request).rejects.toMatchObject({
          response: { code: 'PAYOUT_SAFETY_HOLD' },
        });
        expect((global as any).fetch).not.toHaveBeenCalled();
      } finally {
        sourceCheck.mockRestore();
      }
    },
  );

  it('rejects transfer initiation after the locked payout has already moved to processing', async () => {
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        $queryRaw: jest.fn().mockResolvedValue(undefined),
        payout: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'p_1',
            brandId: 'brand_1',
            amount: 2500,
            currency: 'NGN',
            status: PayoutStatus.PROCESSING,
            assignedAdminId: 'admin_1',
            providerTransferCode: 'TRF_locked',
            providerTransferReference: 'wiez-payout-locked',
          }),
        },
      }),
    );

    await expect(
      service.initiateTransfer('p_1', 'admin_1', Role.Admin, req),
    ).rejects.toBeInstanceOf(ConflictException);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  describe('OTP finalisation re-checks the destination and test subjects (PAY-FINAL-SEC-001, ENV-001)', () => {
    const otpPayout = {
      id: 'p_1',
      brandId: 'brand_1',
      amount: 2500,
      currency: 'NGN',
      status: PayoutStatus.PROCESSING,
      assignedAdminId: 'admin_1',
      providerTransferCode: 'TRF_otp',
      providerTransferStatus: 'otp',
      providerRecipientCode: 'RCP_1',
      destinationRevision: 3,
    };
    let payoutUpdate: jest.Mock;
    const arrange = (account: Record<string, unknown>, ownerId = 'owner_1') => {
      payoutUpdate = jest.fn();
      jest.spyOn(service as any, 'assertTransferFunds').mockResolvedValue(undefined);
      prisma.$transaction.mockImplementation(async (callback: any) =>
        callback({
          $queryRaw: jest.fn().mockResolvedValue([]),
          payout: { findUnique: jest.fn().mockResolvedValue(otpPayout), update: payoutUpdate },
          brand: { findUnique: jest.fn().mockResolvedValue({ ownerId }) },
          storePaymentAccount: {
            findUnique: jest.fn().mockResolvedValue({
              status: 'ACTIVE',
              destinationRevision: 3,
              transferRecipientCode: 'RCP_1',
              transferRecipientActive: true,
              ...account,
            }),
          },
          adminAuditLog: { create: jest.fn() },
        }),
      );
    };
    const finalize = () => service.finalizeTransferOtp('p_1', '123456', 'admin_1', Role.Admin, req);

    beforeEach(() => {
      process.env.PAYSTACK_SANDBOX_ACTOR_IDS = 'OWNER_1, admin_1';
    });
    afterEach(() => jest.restoreAllMocks());

    it('refuses when ownership approval lapsed while Paystack waited for the OTP', async () => {
      arrange({});
      jest.spyOn(destinationOwnership, 'assertDestinationEligible').mockRejectedValue(
        new BadRequestException({ code: 'PAYOUT_DESTINATION_NOT_VERIFIED' }),
      );
      await expect(finalize()).rejects.toMatchObject({ response: { code: 'PAYOUT_DESTINATION_NOT_VERIFIED' } });
      expect(payoutUpdate).not.toHaveBeenCalled();
      expect((global as any).fetch).not.toHaveBeenCalled();
    });

    it('refuses when the brand changed its bank account after the transfer started', async () => {
      arrange({ transferRecipientCode: 'RCP_2' });
      const eligible = jest.spyOn(destinationOwnership, 'assertDestinationEligible').mockResolvedValue({ revision: 3, ownershipId: null });
      await expect(finalize()).rejects.toMatchObject({ response: { code: 'PAYOUT_DESTINATION_CHANGED' } });
      expect(eligible).not.toHaveBeenCalled();
      expect(payoutUpdate).not.toHaveBeenCalled();
    });

    it('checks the payout revision against the current destination', async () => {
      arrange({});
      const eligible = jest.spyOn(destinationOwnership, 'assertDestinationEligible').mockResolvedValue({ revision: 3, ownershipId: null });
      await expect(finalize()).rejects.toMatchObject({ response: { code: 'PAYOUT_TRANSFER_IN_PROGRESS' } });
      expect(eligible).toHaveBeenCalledWith(expect.anything(), 'brand_1', 3);
      expect((global as any).fetch).not.toHaveBeenCalled();
    });

    it.each([
      ['a brand owner outside the SIT test list', 'stranger', 'admin_1'],
      ['an operator approving their own payout', 'admin_1', 'admin_1'],
    ])('refuses %s before any provider call', async (_label, ownerId) => {
      arrange({}, ownerId);
      jest.spyOn(destinationOwnership, 'assertDestinationEligible').mockResolvedValue({ revision: 3, ownershipId: null });
      await expect(finalize()).rejects.toMatchObject({ response: { code: 'PAYSTACK_SANDBOX_SUBJECT_NOT_ALLOWED' } });
      expect(payoutUpdate).not.toHaveBeenCalled();
      expect((global as any).fetch).not.toHaveBeenCalled();
    });
  });

  it('requires a payout to remain in otp state before transfer finalization', async () => {
    prisma.$transaction.mockImplementation(async (callback: any) =>
      callback({
        $queryRaw: jest.fn().mockResolvedValue(undefined),
        payout: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'p_1',
            brandId: 'brand_1',
            amount: 2500,
            currency: 'NGN',
            status: PayoutStatus.PROCESSING,
            assignedAdminId: 'admin_1',
            providerTransferCode: 'TRF_pending',
            providerTransferStatus: 'PENDING',
          }),
        },
      }),
    );

    await expect(
      service.finalizeTransferOtp('p_1', '123456', 'admin_1', Role.Admin, req),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((global as any).fetch).not.toHaveBeenCalled();
  });

  it('ignores duplicate payout webhook events after durable receipt is recorded', async () => {
    const rawBody = JSON.stringify({
      event: 'transfer.success',
      data: {
        transfer_code: 'TRF_123',
        reference: 'wiez-payout-ref',
        status: 'success',
      },
    });
    const signature = createHmac(
      'sha512',
      process.env.PAYSTACK_SECRET_KEY as string,
    )
      .update(rawBody)
      .digest('hex');

    prisma.payout.findFirst.mockResolvedValue({
      id: 'p_1',
      brandId: 'brand_1',
      amount: 2500,
      currency: 'NGN',
      status: PayoutStatus.PROCESSING,
      assignedAdminId: 'admin_1',
      providerTransferCode: 'TRF_123',
      providerTransferReference: 'wiez-payout-ref',
      gatewayReference: 'wiez-payout-ref',
    });
    prisma.payoutEvent.create.mockRejectedValue(
      new Error('Unique constraint failed on the fields: (`providerEventKey`)'),
    );
    prisma.payoutEvent.findFirst.mockResolvedValue({ processedAt: new Date() });

    await expect(
      service.handlePaystackWebhook(
        {
          event: 'transfer.success',
          data: {
            transfer_code: 'TRF_123',
            reference: 'wiez-payout-ref',
            status: 'success',
          },
        },
        {
          headers: { 'x-paystack-signature': signature },
          rawBody,
          remoteAddress: '52.31.139.75',
        },
      ),
    ).resolves.toBeUndefined();

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('falls back to inline processing when payout webhook queue enqueue fails', async () => {
    const payload = {
      event: 'transfer.success',
      data: {
        transfer_code: 'TRF_123',
        reference: 'wiez-payout-ref',
        status: 'success',
      },
    };
    const receipt = {
      payoutId: 'p_1',
      providerEventKey: 'PAYSTACK:transfer.success:p_1',
      providerEventType: 'transfer.success',
      correlationId: 'corr-payout-1',
      processedAt: null,
    };
    const context = {
      headers: { 'x-paystack-signature': 'sig' },
      rawBody: JSON.stringify(payload),
    } as any;

    jest
      .spyOn(service as any, 'recordPaystackWebhookReceipt')
      .mockResolvedValue(receipt);
    webhookEventsQueue.enqueuePayoutWebhook.mockRejectedValue(
      new Error('Queue unavailable'),
    );
    const fallbackSpy = jest
      .spyOn(service, 'processQueuedPaystackWebhook')
      .mockResolvedValue(undefined);

    await expect(
      service.enqueuePaystackWebhook(payload, context),
    ).resolves.toBeUndefined();

    expect(webhookEventsQueue.enqueuePayoutWebhook).toHaveBeenCalledWith({
      payload,
      providerEventKey: receipt.providerEventKey,
      payoutId: receipt.payoutId,
      providerEventType: receipt.providerEventType,
      correlationId: receipt.correlationId,
    });
    expect(fallbackSpy).toHaveBeenCalledWith({
      payload,
      providerEventKey: receipt.providerEventKey,
      payoutId: receipt.payoutId,
      providerEventType: receipt.providerEventType,
      correlationId: receipt.correlationId,
    });
  });

  it('auto-rejects non-retriable ABANDONED Paystack transfer failures and reconciles stale confirmed FAILED payouts while skipping ambiguous ones (CYCLE-B-B09-01)', async () => {
    const customAllocUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const stdAllocDeleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx: any = {
      payout: {
        update: jest.fn().mockResolvedValue({
          id: 'p_abandoned',
          status: PayoutStatus.REJECTED,
          currency: 'NGN',
          amount: 5000,
        }),
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'p_ambiguous',
            status: PayoutStatus.FAILED,
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
            providerTransferStatus: 'OUTCOME_UNKNOWN',
          })
          .mockResolvedValueOnce({
            id: 'p_confirmed_stale',
            status: PayoutStatus.FAILED,
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
            providerTransferStatus: 'FAILED',
            failureReason: 'Invalid recipient bank',
          }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      customOrderLedgerAllocation: { updateMany: customAllocUpdateMany },
      payoutLedgerSourceAllocation: { deleteMany: stdAllocDeleteMany },
      payoutEvent: { create: jest.fn().mockResolvedValue({}) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };

    const synced = await (service as any).applyProviderTransferSync(
      tx,
      {
        id: 'p_abandoned',
        status: PayoutStatus.PROCESSING,
        currency: 'NGN',
        amount: 5000,
        providerTransferReference: 'wiez-payout-p_abandoned',
        providerTransferCode: 'TRF_abandoned',
      },
      {
        reference: 'wiez-payout-p_abandoned',
        transfer_code: 'TRF_abandoned',
        amount: 500000,
        currency: 'NGN',
        status: 'abandoned',
      },
      'provider-fetch',
    );
    expect(synced.status).toBe(PayoutStatus.REJECTED);
    expect(customAllocUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ payoutId: 'p_abandoned' }),
        data: { payoutId: null },
      }),
    );
    expect(stdAllocDeleteMany).toHaveBeenCalledWith({
      where: { payoutId: 'p_abandoned' },
    });

    (prisma as any).payout.findMany = jest
      .fn()
      .mockResolvedValue([
        {
          id: 'p_ambiguous',
          paystackMerchantId: 'fixture',
          paystackEnvironment: 'test',
          status: PayoutStatus.FAILED,
          amount: 5000,
          currency: 'NGN',
          transferLeaseToken: null,
          providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
          providerTransferReference: 'wiez-payout-p_ambiguous',
          providerTransferStatus: 'OUTCOME_UNKNOWN',
        },
        {
          id: 'p_confirmed_stale',
          paystackMerchantId: 'fixture',
          paystackEnvironment: 'test',
          status: PayoutStatus.FAILED,
          amount: 5000,
          currency: 'NGN',
          transferLeaseToken: null,
          providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
          providerTransferCode: 'TRF_stale',
          providerTransferReference: 'wiez-payout-p_confirmed_stale',
          providerTransferStatus: 'FAILED',
          failureReason: 'Invalid recipient bank',
        },
      ]);
    (prisma as any).payout.findUnique = jest
      .fn()
      .mockImplementation(async ({ where }: any) => {
        if (where?.id === 'p_ambiguous') {
          return {
            id: 'p_ambiguous',
            paystackMerchantId: 'fixture',
            paystackEnvironment: 'test',
            status: PayoutStatus.FAILED,
            amount: 5000,
            currency: 'NGN',
            transferLeaseToken: null,
            providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
            providerTransferReference: 'wiez-payout-p_ambiguous',
            providerTransferStatus: 'OUTCOME_UNKNOWN',
          };
        }
        return {
          id: 'p_confirmed_stale',
          paystackMerchantId: 'fixture',
          paystackEnvironment: 'test',
          status: PayoutStatus.FAILED,
          amount: 5000,
          currency: 'NGN',
          transferLeaseToken: null,
          providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
          providerTransferCode: 'TRF_stale',
          providerTransferReference: 'wiez-payout-p_confirmed_stale',
          providerTransferStatus: 'FAILED',
          failureReason: 'Invalid recipient bank',
        };
      });
    tx.payout.findUnique = (prisma as any).payout.findUnique;
    prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));
    jest.clearAllMocks();
    (global as any).fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            reference: 'wiez-payout-p_ambiguous',
            amount: 500000,
            currency: 'NGN',
            status: 'otp',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            reference: 'wiez-payout-p_confirmed_stale',
            transfer_code: 'TRF_stale',
            amount: 500000,
            currency: 'NGN',
            status: 'failed',
          },
        }),
      });

    const sweep = await service.reconcileStaleFailedPayouts(24);
    expect(sweep.releasedCount).toBe(1);
    expect(sweep.skippedCount).toBe(1);
    expect(customAllocUpdateMany).toHaveBeenCalledTimes(1);
    expect(customAllocUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ payoutId: 'p_confirmed_stale' }),
        data: { payoutId: null },
      }),
    );
  });

  it('escalates delayed transfer.success after REJECTED into RECONCILIATION_REVIEW with idempotent ledger recovery and rejects duplicate success (CYCLE-B-REV-01)', async () => {
    const payoutUpdate = jest.fn().mockResolvedValue({
      id: 'p_rejected',
      brandId: 'brand_1',
      status: PayoutStatus.RECONCILIATION_REVIEW,
      amount: 7500,
      currency: 'NGN',
      providerTransferReference: 'wiez-payout-p_rejected',
      providerTransferCode: 'TRF_rejected',
    });
    const payoutEventCreate = jest.fn().mockResolvedValue({});
    const operationalAlertUpsert = jest.fn().mockResolvedValue({});
    const tx: any = {
      payout: { update: payoutUpdate },
      payoutEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: payoutEventCreate,
      },
      operationalAlert: { upsert: operationalAlertUpsert },
      customOrderLedgerAllocation: { updateMany: jest.fn(), aggregate: jest.fn().mockResolvedValue({ _sum: { netBrandAmount: 0 }, _count: { id: 0 } }) },
      payoutLedgerSourceAllocation: { updateMany: jest.fn(), aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } }) },
    };

    const reconciled = await (service as any).applyProviderTransferSync(
      tx,
      {
        id: 'p_rejected',
        brandId: 'brand_1',
        status: PayoutStatus.REJECTED,
        amount: 7500,
        currency: 'NGN',
        providerTransferReference: 'wiez-payout-p_rejected',
        providerTransferCode: 'TRF_rejected',
        providerRecipientCode: 'RCP_1',
      },
      {
        reference: 'wiez-payout-p_rejected',
        transfer_code: 'TRF_rejected',
        recipient: 'RCP_1',
        amount: 750000,
        currency: 'NGN',
        status: 'success',
      },
      'provider-webhook',
      'transfer.success',
      'corr-rev-01',
    );

    expect(reconciled.status).toBe(PayoutStatus.RECONCILIATION_REVIEW);
    expect(payoutUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: PayoutStatus.RECONCILIATION_REVIEW,
          paidAt: null,
        }),
      }),
    );
    expect(ledgerService.postPayoutDisbursed).toHaveBeenCalledTimes(1);
    expect(payoutEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'LATE_SUCCESS_AFTER_REJECTION',
        }),
      }),
    );
    expect(operationalAlertUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { dedupeKey: 'late-payout-success:p_rejected' },
      }),
    );

    tx.payoutEvent.findFirst.mockResolvedValueOnce({ id: 'evt_existing' });
    jest.clearAllMocks();
    const dup = await (service as any).applyProviderTransferSync(
      tx,
      {
        id: 'p_rejected',
        brandId: 'brand_1',
        status: PayoutStatus.RECONCILIATION_REVIEW,
        amount: 7500,
        currency: 'NGN',
        providerTransferReference: 'wiez-payout-p_rejected',
        providerTransferCode: 'TRF_rejected',
        providerRecipientCode: 'RCP_1',
      },
      {
        reference: 'wiez-payout-p_rejected',
        transfer_code: 'TRF_rejected',
        recipient: 'RCP_1',
        amount: 750000,
        currency: 'NGN',
        status: 'success',
      },
      'provider-webhook',
      'transfer.success',
      'corr-rev-01-dup',
    );
    expect(dup.status).toBe(PayoutStatus.RECONCILIATION_REVIEW);
    expect(payoutUpdate).not.toHaveBeenCalled();
    expect(ledgerService.postPayoutDisbursed).not.toHaveBeenCalled();
    expect(payoutEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: 'STALE_TRANSFER_RESPONSE' }),
      }),
    );
  });

  it('reconcileStaleFailedPayouts moves Paystack-confirmed SUCCESS to PAID without releasing reservations and isolates per-item failures (CYCLE-B-REV-03)', async () => {
    const customAllocUpdateMany = jest.fn();
    (prisma as any).payout.findMany = jest.fn().mockResolvedValue([
      {
        id: 'p_throw',
        paystackMerchantId: 'fixture',
        paystackEnvironment: 'test',
        status: PayoutStatus.FAILED,
        amount: 4000,
        currency: 'NGN',
        transferLeaseToken: null,
        providerTransferReference: 'wiez-payout-p_throw',
      },
      {
        id: 'p_paid_at_paystack',
        paystackMerchantId: 'fixture',
        paystackEnvironment: 'test',
        brandId: 'brand_1',
        status: PayoutStatus.FAILED,
        amount: 4000,
        currency: 'NGN',
        transferLeaseToken: null,
        providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
        providerTransferReference: 'wiez-payout-p_paid',
        providerTransferCode: 'TRF_paid',
        providerTransferStatus: 'OUTCOME_UNKNOWN',
      },
    ]);
    (global as any).fetch = jest
      .fn()
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            reference: 'wiez-payout-p_paid',
            transfer_code: 'TRF_paid',
            amount: 400000,
            currency: 'NGN',
            status: 'success',
          },
        }),
      });
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      payout: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'p_paid_at_paystack',
          paystackMerchantId: 'fixture',
          paystackEnvironment: 'test',
          brandId: 'brand_1',
          status: PayoutStatus.FAILED,
          amount: 4000,
          currency: 'NGN',
          transferLeaseToken: null,
          providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
          providerTransferReference: 'wiez-payout-p_paid',
          providerTransferCode: 'TRF_paid',
        }),
        update: jest.fn().mockResolvedValue({
          id: 'p_paid_at_paystack',
          brandId: 'brand_1',
          status: PayoutStatus.PAID,
          amount: 4000,
          currency: 'NGN',
        }),
      },
      customOrderLedgerAllocation: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { netBrandAmount: 0 }, _count: { id: 0 } }),
        updateMany: customAllocUpdateMany,
      },
      payoutLedgerSourceAllocation: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 }, _count: { id: 0 } }),
        updateMany: jest.fn(),
      },
      payoutEvent: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(async (cb: any) => cb(tx));

    const sweep = await service.reconcileStaleFailedPayouts(24);
    expect(sweep.scanned).toBe(2);
    expect(sweep.skippedCount).toBe(1);
    expect(sweep.reconciledPaidCount).toBe(1);
    expect(sweep.releasedCount).toBe(0);
    expect(customAllocUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { payoutId: null } }),
    );
    expect(ledgerService.postPayoutDisbursed).toHaveBeenCalledTimes(1);
  });

  it('posts a compensating ledger reversal when a paid transfer is reversed, once per reversal event (PAY-P06-F001)', async () => {
    const reversedAt = new Date('2026-12-07T10:00:00Z');
    const payoutUpdate = jest.fn().mockResolvedValue({
      id: 'p_paid',
      brandId: 'brand_1',
      status: PayoutStatus.RECONCILIATION_REVIEW,
      amount: 7500,
      currency: 'NGN',
      providerTransferReference: 'aru-payout-p_paid',
      providerTransferCode: 'TRF_paid',
      providerTransferReversedAt: reversedAt,
    });
    const tx: any = {
      payout: { update: payoutUpdate },
      payoutEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({}),
      },
    };
    const paidPayout = {
      id: 'p_paid',
      brandId: 'brand_1',
      status: PayoutStatus.PAID,
      amount: 7500,
      currency: 'NGN',
      providerTransferReference: 'aru-payout-p_paid',
      providerTransferCode: 'TRF_paid',
      providerRecipientCode: 'RCP_1',
      providerTransferReversedAt: null,
    };
    const reversedPayload = {
      reference: 'aru-payout-p_paid',
      transfer_code: 'TRF_paid',
      recipient: 'RCP_1',
      amount: 750000,
      currency: 'NGN',
      status: 'reversed',
    };

    const result = await (service as any).applyProviderTransferSync(
      tx,
      paidPayout,
      reversedPayload,
      'provider-webhook',
      'transfer.reversed',
      'corr-reversal-1',
    );

    expect(result.status).toBe(PayoutStatus.RECONCILIATION_REVIEW);
    expect(ledgerService.postPayoutReversed).toHaveBeenCalledTimes(1);
    expect(ledgerService.postPayoutReversed).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ id: 'p_paid', brandId: 'brand_1' }),
    );
    expect(ledgerService.postPayoutDisbursed).not.toHaveBeenCalled();
  });

  it('does not post a ledger reversal for a transition that has no recorded reversal', async () => {
    const tx: any = {
      customOrderLedgerAllocation: { updateMany: jest.fn() },
    };
    await (service as any).applyPayoutStatusSideEffects(
      tx,
      { id: 'p_1', status: PayoutStatus.PROCESSING },
      { id: 'p_1', status: PayoutStatus.FAILED, providerTransferReversedAt: null },
      new Date(),
      PayoutStatus.FAILED,
    );
    expect(ledgerService.postPayoutReversed).not.toHaveBeenCalled();
  });

  it('blocks manual RECONCILIATION_REVIEW -> FAILED and FAILED -> REJECTED when confirmed external transfer success exists, while permitting legitimate FAILED -> REJECTED', async () => {
    prisma.payoutEvent.create.mockResolvedValue({});
    prisma.payoutLedgerSourceAllocation = {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    };
    prisma.escrowHold = { updateMany: jest.fn().mockResolvedValue({ count: 0 }) };
    prisma.customOrderLedgerAllocation = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    };

    prisma.payout.findUnique.mockResolvedValueOnce({
      id: 'p_rev_1',
      status: PayoutStatus.RECONCILIATION_REVIEW,
      assignedAdminId: 'admin_1',
      transferLeaseToken: null,
      providerTransferStatus: 'SUCCESS',
      providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
    });
    await expect(
      service.updateStatus(
        'p_rev_1',
        { status: PayoutStatus.FAILED, reason: 'Try override' },
        'admin_1',
        Role.Admin,
        req,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    prisma.payout.findUnique.mockResolvedValueOnce({
      id: 'p_late_ev_1',
      status: PayoutStatus.FAILED,
      assignedAdminId: 'admin_1',
      transferLeaseToken: null,
      providerTransferStatus: 'FAILED',
      providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
    });
    prisma.payoutEvent.findFirst
      .mockResolvedValueOnce({ id: 'ev-late-1' }) // LATE_SUCCESS_AFTER_REJECTION
      .mockResolvedValueOnce(null); // LATE_SUCCESS_RECONCILIATION_RESOLVED
    await expect(
      service.updateStatus(
        'p_late_ev_1',
        { status: PayoutStatus.REJECTED, reason: 'Try reject' },
        'admin_1',
        Role.Admin,
        req,
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    prisma.payout.findUnique.mockResolvedValueOnce({
      id: 'p_legit_failed_1',
      status: PayoutStatus.FAILED,
      assignedAdminId: 'admin_1',
      transferLeaseToken: null,
      providerTransferStatus: 'FAILED',
      providerTransferInitiatedAt: new Date('2026-11-28T00:00:00Z'),
    });
    prisma.payoutEvent.findFirst.mockResolvedValueOnce(null);
    prisma.payout.update.mockResolvedValueOnce({
      id: 'p_legit_failed_1',
      status: PayoutStatus.REJECTED,
      brand: { id: 'b1', name: 'B1', email: 'b1@example.com' },
      ledgerAllocations: [],
    });
    const res = await service.updateStatus(
      'p_legit_failed_1',
      { status: PayoutStatus.REJECTED, reason: 'Confirmed failed at provider' },
      'admin_1',
      Role.Admin,
      req,
    );
    expect(res.status).toBe(PayoutStatus.REJECTED);
  });
});
