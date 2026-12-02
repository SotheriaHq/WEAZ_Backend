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
});
