import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  AdminAuditAction,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  EscrowHoldStatus,
  LedgerEntryDirection,
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementPolicyScope,
  SettlementReleaseMode,
} from '@prisma/client';
import { AdminFinanceService } from './admin-finance.service';

describe('AdminFinanceService settlement policy management', () => {
  let service: AdminFinanceService;
  let prisma: any;
  let settlementPolicyService: any;
  let settlementCalculatorService: any;
  let ledgerService: any;

  const req: any = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'user-agent': 'jest-agent' },
  };

  beforeEach(() => {
    prisma = {
      adminAuditLog: {
        create: jest.fn().mockResolvedValue(undefined),
      },
      settlementSnapshot: {
        create: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      escrowHold: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      customOrderLedgerAllocation: {
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 75 }, _count: 2 }),
      },
      customOrderQueueRefund: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 25 } }),
      },
      ledgerEntry: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      payout: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
        count: jest.fn().mockResolvedValue(0),
      },
      paymentAttempt: {
        aggregate: jest
          .fn()
          .mockResolvedValue({ _sum: { settlementAmount: 0, amount: 0 } }),
      },
      ledgerTransaction: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 0 } }),
      },
      commissionRule: {
        findUnique: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      reconciliationItem: {
        count: jest.fn().mockResolvedValue(0),
      },
    };

    settlementPolicyService = {
      listPolicies: jest.fn().mockResolvedValue([{ id: 'policy_1' }]),
      getPolicy: jest.fn(),
      createPolicy: jest.fn(),
      updatePolicy: jest.fn(),
      deactivatePolicy: jest.fn(),
      activatePolicy: jest.fn(),
      resolveActivePolicy: jest.fn(),
      seedDefaults: jest.fn().mockResolvedValue(undefined),
    };

    settlementCalculatorService = {
      calculate: jest.fn(),
    };

    ledgerService = {
      postCustomOrderFinalRelease: jest.fn(),
    };

    service = new AdminFinanceService(
      prisma,
      {
        listRules: jest.fn().mockResolvedValue([]),
        createRule: jest.fn().mockResolvedValue({ id: 'rule_created' }),
        updateRule: jest.fn().mockResolvedValue({ id: 'rule_updated' }),
      } as any,
      { getNumber: jest.fn().mockResolvedValue(0) } as any,
      {
        listRuns: jest.fn().mockResolvedValue([]),
        listItems: jest.fn().mockResolvedValue([]),
      } as any,
      { listDocuments: jest.fn().mockResolvedValue([]) } as any,
      {} as any,
      ledgerService,
      settlementPolicyService,
      settlementCalculatorService,
      {
        ensureSettlementsPlatform: jest
          .fn()
          .mockResolvedValue({ scanned: 0, repaired: 0 }),
      } as any,
    );
  });

  it('lists settlement policies with filters', async () => {
    const result = await service.listSettlementPolicies({
      orderType: SettlementOrderType.CUSTOM_ORDER,
      scope: SettlementPolicyScope.PLATFORM,
      currency: 'NGN',
      isActive: true,
    });

    expect(settlementPolicyService.listPolicies).toHaveBeenCalledWith({
      orderType: SettlementOrderType.CUSTOM_ORDER,
      scope: SettlementPolicyScope.PLATFORM,
      currency: 'NGN',
      isActive: true,
    });
    expect(result).toEqual([{ id: 'policy_1' }]);
  });

  it('creates a valid settlement policy and writes an audit log', async () => {
    const created = {
      id: 'policy_created',
      orderType: SettlementOrderType.CUSTOM_ORDER,
      releaseMode: SettlementReleaseMode.SPLIT_RELEASE,
      upfrontReleaseEnabled: true,
      upfrontReleasePercent: 50,
    };
    settlementPolicyService.createPolicy.mockResolvedValue(created);

    await service.createSettlementPolicy('admin_1', req, {
      orderType: SettlementOrderType.CUSTOM_ORDER,
      releaseMode: SettlementReleaseMode.SPLIT_RELEASE,
      upfrontReleaseEnabled: true,
      upfrontReleasePercent: 50,
    });

    expect(settlementPolicyService.createPolicy).toHaveBeenCalledWith(
      'admin_1',
      expect.objectContaining({
        orderType: SettlementOrderType.CUSTOM_ORDER,
        upfrontReleasePercent: 50,
      }),
    );
    expect(prisma.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorUserId: 'admin_1',
        action: AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
        targetType: 'SettlementPolicy',
        targetId: 'policy_created',
        newState: created,
        ipAddress: '127.0.0.1',
        userAgent: 'jest-agent',
      }),
    });
  });

  it('rejects invalid hold-until-delivery settlement policies', async () => {
    settlementPolicyService.createPolicy.mockRejectedValue(
      new BadRequestException(
        'HOLD_UNTIL_DELIVERY policies must use an upfrontReleasePercent of 0',
      ),
    );

    await expect(
      service.createSettlementPolicy('admin_1', req, {
        orderType: SettlementOrderType.STANDARD_ORDER,
        releaseMode: SettlementReleaseMode.HOLD_UNTIL_DELIVERY,
        upfrontReleaseEnabled: false,
        upfrontReleasePercent: 10,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.adminAuditLog.create).not.toHaveBeenCalled();
  });

  it('rejects overlapping ambiguous active settlement policies', async () => {
    settlementPolicyService.createPolicy.mockRejectedValue(
      new ConflictException(
        'An active settlement policy already overlaps this order type, scope, brand, currency, and effective window',
      ),
    );

    await expect(
      service.createSettlementPolicy('admin_1', req, {
        orderType: SettlementOrderType.CUSTOM_ORDER,
        scope: SettlementPolicyScope.BRAND,
        brandId: 'brand_1',
        currency: 'NGN',
        releaseMode: SettlementReleaseMode.SPLIT_RELEASE,
        upfrontReleaseEnabled: true,
        upfrontReleasePercent: 55,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('returns a read-only settlement preview without writing snapshots or ledger data', async () => {
    settlementPolicyService.resolveActivePolicy.mockResolvedValue({
      id: 'policy_60',
      orderType: SettlementOrderType.CUSTOM_ORDER,
      releaseMode: SettlementReleaseMode.SPLIT_RELEASE,
      upfrontReleaseEnabled: true,
      upfrontReleasePercent: 60,
      settlementDelayHours: 48,
      autoReleaseDays: 7,
      finalReleaseTrigger: SettlementFinalReleaseTrigger.BUYER_CONFIRMATION,
    });
    settlementCalculatorService.calculate.mockResolvedValue({
      orderType: SettlementOrderType.CUSTOM_ORDER,
      brandId: 'brand_1',
      grossAmount: 1000,
      currency: 'NGN',
      commissionRuleId: 'commission_1',
      commissionSource: 'RULE',
      commissionScope: 'PLATFORM',
      commissionRate: 10,
      commissionAmount: 100,
      brandNetAmount: 900,
      settlementPolicyId: 'policy_60',
      releaseMode: SettlementReleaseMode.SPLIT_RELEASE,
      upfrontReleaseEnabled: true,
      upfrontReleasePercent: 60,
      upfrontReleaseGrossAmount: 600,
      finalReleaseGrossAmount: 400,
    });

    const result = await service.previewSettlementPolicy({
      orderType: SettlementOrderType.CUSTOM_ORDER,
      brandId: 'brand_1',
      currency: 'NGN',
      amount: 1000,
      effectiveAt: '2026-05-05T10:00:00.000Z',
    });

    expect(result.writesSnapshot).toBe(false);
    expect(result.writesLedger).toBe(false);
    expect(result.resolvedSettlementPolicy.id).toBe('policy_60');
    expect(result.settlementBreakdown.upfrontReleaseGrossAmount).toBe(600);
    expect(prisma.settlementSnapshot.create).not.toHaveBeenCalled();
    expect(ledgerService.postCustomOrderFinalRelease).not.toHaveBeenCalled();
  });

  it('updates settlement policy without mutating existing snapshots', async () => {
    const existing = {
      id: 'policy_1',
      orderType: SettlementOrderType.CUSTOM_ORDER,
    };
    const updated = {
      ...existing,
      upfrontReleasePercent: 50,
    };
    settlementPolicyService.getPolicy.mockResolvedValue(existing);
    settlementPolicyService.updatePolicy.mockResolvedValue(updated);

    await service.updateSettlementPolicy('policy_1', 'admin_1', req, {
      upfrontReleasePercent: 50,
    });

    expect(settlementPolicyService.updatePolicy).toHaveBeenCalled();
    expect(prisma.settlementSnapshot.update).not.toHaveBeenCalled();
    expect(prisma.adminAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        targetType: 'SettlementPolicy',
        targetId: 'policy_1',
        previousState: existing,
        newState: updated,
      }),
    });
  });

  it('includes settlement-state fields in finance overview', async () => {
    prisma.escrowHold.findMany.mockResolvedValue([
      {
        status: EscrowHoldStatus.PARTIALLY_RELEASED,
        totalAmount: 1000,
        firstReleaseAmount: 300,
        secondReleaseAmount: 700,
        firstReleasedAt: new Date('2026-05-05T10:00:00.000Z'),
        secondReleasedAt: null,
        secondReleaseEligibleAt: new Date('2099-05-06T10:00:00.000Z'),
      },
      {
        status: EscrowHoldStatus.FROZEN,
        totalAmount: 500,
        firstReleaseAmount: 0,
        secondReleaseAmount: 500,
        firstReleasedAt: null,
        secondReleasedAt: null,
        secondReleaseEligibleAt: null,
      },
    ]);
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      {
        allocationType:
          CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
        amount: 600,
        status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
      },
      {
        allocationType:
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
        amount: 400,
        status: CustomOrderLedgerAllocationStatus.HELD,
      },
    ]);
    prisma.ledgerEntry.findMany.mockResolvedValue([
      { direction: LedgerEntryDirection.CREDIT, amount: 900 },
      { direction: LedgerEntryDirection.DEBIT, amount: 100 },
    ]);
    prisma.payout.aggregate
      .mockResolvedValueOnce({ _sum: { amount: 250 } })
      .mockResolvedValueOnce({ _sum: { amount: 120 } })
      .mockResolvedValueOnce({ _sum: { amount: 80 } });

    const overview = await service.getOverview();

    expect(overview).toMatchObject({
      queuedCustomHeldAmount: 75,
      queuedCustomOrderCount: 2,
      pendingRefundAmount: 25,
    });
    expect(overview.settlementState).toEqual(
      expect.objectContaining({
        totalHeldFunds: 1100,
        upfrontReleasedFunds: 900,
        finalReleasePendingFunds: 1100,
        frozenFunds: 500,
        availableBrandWalletFunds: 800,
        payoutPendingFunds: 120,
        paidOutFunds: 80,
      }),
    );
  });

  it('rejects invalid commission rule bounds on createCommissionRule and partial updateCommissionRule (CYCLE-B-B02-03)', async () => {
    await expect(
      service.createCommissionRule('admin_1', req, {
        name: 'Too high',
        ratePercent: 120,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.createCommissionRule('admin_1', req, {
        name: 'Inverted min/max',
        ratePercent: 10,
        minFeeAmount: 5000,
        maxFeeAmount: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.commissionRule.findUnique.mockResolvedValue({
      id: 'rule_1',
      ratePercent: 10,
      minFeeAmount: 2000,
      maxFeeAmount: 5000,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      effectiveTo: null,
    });

    await expect(
      service.updateCommissionRule('rule_1', 'admin_1', req, {
        maxFeeAmount: 1000,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('locks custom-order allocation, checks disputes/Paystack chargebacks, and reconciles brand recoveries on releaseEscrowHold (CYCLE-B-B09-02)', async () => {
    const brandBalance = {
      lockBrand: jest.fn().mockResolvedValue(new Date()),
      reconcileRecoveries: jest.fn().mockResolvedValue(undefined),
    };
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      customOrderLedgerAllocation: {
        findUnique: jest
          .fn()
          .mockResolvedValueOnce({
            id: 'alloc_1',
            customOrderId: 'co_1',
            allocationType: CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            amount: 1000,
            commissionAmount: 100,
            netBrandAmount: 900,
            currency: 'NGN',
            status: CustomOrderLedgerAllocationStatus.HELD,
            customOrder: {
              id: 'co_1',
              brandId: 'brand_1',
              status: 'COMPLETED',
              paymentStatus: 'PAID',
              paymentReference: 'TH-CO-1',
              cancelledAt: null,
              disputes: [{ id: 'disp_open_1' }],
            },
          })
          .mockResolvedValueOnce({
            id: 'alloc_1',
            customOrderId: 'co_1',
            allocationType: CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
            amount: 1000,
            commissionAmount: 100,
            netBrandAmount: 900,
            currency: 'NGN',
            status: CustomOrderLedgerAllocationStatus.HELD,
            customOrder: {
              id: 'co_1',
              brandId: 'brand_1',
              status: 'COMPLETED',
              paymentStatus: 'PAID',
              paymentReference: 'TH-CO-1',
              cancelledAt: null,
              disputes: [],
            },
          })
          .mockResolvedValueOnce({
            id: 'alloc_1',
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      paymentAttempt: {
        findUnique: jest.fn().mockResolvedValue({ responseSnapshot: {} }),
      },
      customOrderTimelineEvent: { create: jest.fn().mockResolvedValue({}) },
      adminAuditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    prisma.adminAuditLog = tx.adminAuditLog;

    const svc = new AdminFinanceService(
      prisma,
      { listRules: jest.fn() } as any,
      { getNumber: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      ledgerService,
      settlementPolicyService,
      settlementCalculatorService,
      {} as any,
      brandBalance as any,
    );

    await expect(
      svc.releaseEscrowHold('alloc_1', 'admin_1', req, { holdType: 'CUSTOM_ORDER' }),
    ).rejects.toThrow('active dispute is open');
    expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();

    const released = await svc.releaseEscrowHold('alloc_1', 'admin_1', req, {
      holdType: 'CUSTOM_ORDER',
      note: 'Verified delivery',
    });
    expect(released).toMatchObject({ status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE });
    expect(brandBalance.lockBrand).toHaveBeenCalledWith(tx, 'brand_1');
    expect(brandBalance.reconcileRecoveries).toHaveBeenCalledWith(tx, 'brand_1', 'NGN');
  });
});
