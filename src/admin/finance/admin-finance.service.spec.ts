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
      $queryRaw: jest.fn().mockResolvedValue([{ amount: 0 }]),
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
      customOrder: {
        count: jest.fn().mockResolvedValue(0),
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


  describe('unified payment administration read models', () => {
    const now = new Date('2026-12-22T13:00:00Z');
    const paid = {
      id: 'attempt', reference: 'TH-UC-fixture', subjectType: 'UNIFIED_CHECKOUT',
      provider: 'PAYSTACK', status: 'PAID', amount: 97500, currency: 'NGN', buyerId: null,
      orderIds: [], customOrderId: null, createdAt: now,
      checkoutSession: { status: 'COMPLETED', lines: [
        { status: 'COMMITTED', orderId: 'std', customOrderId: null },
        { status: 'COMMITTED', orderId: null, customOrderId: 'co1' },
        { status: 'COMMITTED', orderId: null, customOrderId: 'co2' },
        { status: 'COMMITTED', orderId: 'std', customOrderId: null },
        { status: 'RESERVED', orderId: 'uncommitted', customOrderId: null },
      ] },
      requestSnapshot: { customerFeePolicy: 'PAYSTACK_NG_LOCAL_AUTO_PASS_V1', cardNumber: 'hidden-card' },
      responseSnapshot: { providerCustomerFeeBreakdown: { outcome: 'PROVEN', orderNetMinor: 9750000, grossMinor: 9908630, feeMinor: 158630 }, providerAccessCode: 'secret-code' },
      nextAction: { type: 'REDIRECT', url: 'https://secret.example' }, bankAccount: { bankName: 'Example', accountNumber: 'hidden-account' },
    };
    const customOrders = [
      { id: 'co1', sourceTitleSnapshot: 'One', buyerId: null, brand: { id: 'b1', name: 'One' } },
      { id: 'co2', sourceTitleSnapshot: 'Two', buyerId: null, brand: { id: 'b2', name: 'Two' } },
    ];
    function fixture(attempt = paid) {
      prisma.paymentAttempt.findUnique = jest.fn().mockResolvedValue(attempt);
      prisma.paymentAttempt.findMany = jest.fn().mockResolvedValue([attempt]);
      prisma.order = { findMany: jest.fn().mockResolvedValue([{ id:'std', totalAmount: 25000, currency:'NGN', brand: {id:'b1',name:'One'} }]) };
      prisma.customOrder = { findMany: jest.fn().mockResolvedValue(customOrders) };
      prisma.paymentEvent = { findMany: jest.fn().mockResolvedValue([{ id:'event', type:'VERIFIED', source:'provider', createdAt: now, payload: {status:'success', amountMinor:9908630, authorization:{token:'secret'}, rawCard:'secret'} }]) };
      prisma.user = { findMany: jest.fn().mockResolvedValue([]) };
      prisma.settlementSnapshot.findMany.mockImplementation(async ({where}: any) => where.customOrderId ? [
        { id:'s1',customOrderId:'co1',grossAmount:40000, commissionAmount:4000,brandNetAmount:36000 },
        { id:'s2',customOrderId:'co2',grossAmount:32500, commissionAmount:3250,brandNetAmount:29250 },
      ] : []);
      prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
        {customOrderId:'co1', allocationType:'FINAL_COMPLETION_PORTION',status:'HELD',amount:36000},
        {customOrderId:'co2', allocationType:'FINAL_COMPLETION_PORTION',status:'HELD',amount:29250},
      ]);
    }
    it('lists committed mixed order links and independently projected settlement splits with proven captured fee', async () => {
      fixture();
      const list = await service.listPaymentAttempts();
      expect(list.items[0]).toMatchObject({orderCount:3, amount:97500, processingFee:1586.30,totalCharged:99086.30});
      expect(list.items[0].brands).toHaveLength(2);
      expect(list.items[0].orders.map(order => order.id).sort()).toEqual(['co1','co2','std']);
      const detail = await service.getPaymentAttempt(paid.reference);
      expect(detail.customOrders.map(order => order.id)).toEqual(['co1','co2']);
      expect(detail.settlementDetails).toEqual(expect.arrayContaining([
        expect.objectContaining({orderId:'std',settlementAvailable:false}),
        expect.objectContaining({customOrderId:'co1',grossAmount:40000,commissionAmount:4000,finalHeldAmount:36000,releaseStatus:'HELD'}),
        expect.objectContaining({customOrderId:'co2',grossAmount:32500,commissionAmount:3250,finalHeldAmount:29250,releaseStatus:'HELD'}),
      ]));
      expect(detail.requestSnapshot).toMatchObject({customerFeePolicy:'PAYSTACK_NG_LOCAL_AUTO_PASS_V1'});
      expect(JSON.stringify(detail)).not.toMatch(/hidden-card|secret-code|secret.example|hidden-account|rawCard/);
      expect(detail.events[0].payload).toEqual({status:'success',amountMinor:9908630});
    });
    it('projects actual queued placement and separate completed gross/net tranches without double-counting original capture', async () => {
      fixture();
      const eligibleAt = new Date('2026-12-22T14:00:00Z');
      prisma.settlementSnapshot.findMany.mockResolvedValue([]);
      prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
        {customOrderId:'co1', allocationType:'PLACEMENT_CAPTURE',status:'REVERSED',amount:139000,commissionAmount:0,netBrandAmount:0},
        {customOrderId:'co1', allocationType:'BRAND_ACCEPTANCE_PORTION',status:'PAYOUT_ELIGIBLE',amount:83400,commissionAmount:10008,netBrandAmount:73392},
        {customOrderId:'co1', allocationType:'FINAL_COMPLETION_PORTION',status:'PAYOUT_ELIGIBLE',amount:55600,commissionAmount:6672,netBrandAmount:48928,eligibleAt},
        {customOrderId:'co2', allocationType:'PLACEMENT_CAPTURE',status:'HELD',amount:32500,commissionAmount:0,netBrandAmount:0},
      ]);
      const detail = await service.getPaymentAttempt(paid.reference);
      expect(detail.settlementDetails).toEqual(expect.arrayContaining([
        expect.objectContaining({customOrderId:'co1',grossAmount:139000,commissionAmount:16680,brandNetAmount:122320,upfrontReleasedAmount:83400,upfrontReleasedNetAmount:73392,finalReleasedAmount:55600,finalReleasedNetAmount:48928,finalHeldAmount:0,finalHeldNetAmount:0,placementHeldAmount:0,finalEligibleAt:eligibleAt,releaseStatus:'PAYOUT_ELIGIBLE'}),
        expect.objectContaining({customOrderId:'co2',grossAmount:32500,placementHeldAmount:32500,finalReleasedAmount:null,finalReleasedNetAmount:null,finalEligibleAt:null,releaseStatus:'PLACEMENT_HELD'}),
      ]));
    });

    it('does not infer fee proof or committed links for a pending checkout; direct orders still work', async () => {
      fixture({...paid, status:'PROCESSING', checkoutSession:{...paid.checkoutSession,status:'PAYMENT_PROCESSING'}, orderIds:['std']});
      const list = await service.listPaymentAttempts();
      expect(list.items[0]).toMatchObject({orderCount:1, amount:97500});
      expect(list.items[0]).not.toHaveProperty('processingFee');
      expect(list.items[0].orders).toEqual([expect.objectContaining({id:'std'})]);
      expect(prisma.customOrder.findMany).not.toHaveBeenCalled();
    });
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

  it('counts custom orders with held allocations as open escrow', async () => {
    prisma.escrowHold.count.mockResolvedValue(1);
    prisma.customOrder.count.mockResolvedValue(2);

    const overview = await service.getOverview();

    expect(overview).toMatchObject({
      activeEscrowHolds: 3,
      activeStandardEscrowHolds: 1,
      activeCustomEscrowOrders: 2,
    });
    expect(prisma.customOrder.count).toHaveBeenCalledWith({
      where: {
        ledgerAllocations: {
          some: { status: CustomOrderLedgerAllocationStatus.HELD },
        },
      },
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
    prisma.$queryRaw.mockResolvedValue([{ amount: '55440.00' }]);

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
        frozenFunds: 55940,
        standardFrozenFunds: 500,
        disputeFrozenFunds: 55440,
        availableBrandWalletFunds: -54640,
        brandWalletBeforeDisputeHoldsFunds: 800,
        payoutPendingFunds: 120,
        paidOutFunds: 80,
      }),
    );
  });

  it('reports one refund figure: only gateway-confirmed refunds, never reversed allocations', async () => {
    prisma.escrowHold.findMany.mockResolvedValue([
      {
        status: EscrowHoldStatus.REFUNDED,
        totalAmount: 40000,
        firstReleaseAmount: 0,
        secondReleaseAmount: 40000,
        firstReleasedAt: null,
        secondReleasedAt: null,
        secondReleaseEligibleAt: null,
      },
    ]);
    prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
      // Placement capture reallocated to an active order: not a refund.
      {
        allocationType: CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE,
        amount: 546500,
        status: CustomOrderLedgerAllocationStatus.REVERSED,
      },
      // Cancelled order whose refund still needs attention: not returned yet.
      {
        allocationType: CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE,
        amount: 107500,
        status: CustomOrderLedgerAllocationStatus.REVERSED,
      },
    ]);
    prisma.ledgerTransaction.aggregate.mockResolvedValue({
      _sum: { totalAmount: 40000 },
    });

    const overview = await service.getOverview();

    expect(prisma.ledgerTransaction.aggregate).toHaveBeenCalledWith({
      where: { type: 'REFUND_ISSUED' },
      _sum: { totalAmount: true },
    });
    expect(overview.settlementState.refundedFunds).toBe(40000);
    expect(overview.totalRefunds).toBe(overview.settlementState.refundedFunds);
  });

  describe('the Escrow list and open disputes', () => {
    const allocation = (id: string, customOrder: Record<string, unknown>) => ({
      id: `final-${id}`,
      customOrderId: id,
      amount: 40000,
      commissionAmount: 4000,
      netBrandAmount: 36000,
      currency: 'NGN',
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
      customOrder: {
        id,
        sourceTitleSnapshot: 'Gown',
        buyerId: null,
        status: 'IN_PRODUCTION',
        paymentStatus: 'PAID',
        cancelledAt: null,
        disputes: [],
        brand: { id: 'brand_1', name: 'Brand' },
        ledgerAllocations: [
          {
            amount: 61600,
            commissionAmount: 6160,
            netBrandAmount: 55440,
            status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          },
        ],
        ...customOrder,
      },
    });

    beforeEach(() => {
      prisma.escrowHold.findMany.mockResolvedValue([]);
      prisma.customOrderLedgerAllocation.findMany.mockResolvedValue([
        allocation('disputed', { disputes: [{ id: 'dispute_1' }] }),
        allocation('calm', {}),
        allocation('refunding', { status: 'REFUND_IN_PROGRESS' }),
      ]);
      prisma.$queryRaw.mockResolvedValue([
        { customOrderId: 'disputed', amount: '55440.00' },
      ]);
    });

    it('shows a disputed order as frozen, with its released money held and no release', async () => {
      const { items } = await service.listEscrowHolds();
      expect(items.find((item) => item.referenceId === 'disputed')).toEqual(
        expect.objectContaining({
          status: 'FROZEN',
          frozenReason: 'A dispute is open on this order.',
          canManualRelease: false,
          releasedNetAmount: 0,
          heldNetAmount: 91440,
          netBrandAmount: 91440,
        }),
      );
    });

    it('leaves an order without a dispute as it was', async () => {
      const { items } = await service.listEscrowHolds();
      expect(items.find((item) => item.referenceId === 'calm')).toEqual(
        expect.objectContaining({
          status: 'HELD',
          frozenReason: null,
          canManualRelease: true,
          releasedNetAmount: 55440,
          heldNetAmount: 36000,
        }),
      );
    });

    it('offers no release while a refund is under way', async () => {
      const { items } = await service.listEscrowHolds();
      expect(
        items.find((item) => item.referenceId === 'refunding'),
      ).toEqual(expect.objectContaining({ canManualRelease: false }));
    });

    it('filters custom orders by the chosen status too', async () => {
      const frozen = await service.listEscrowHolds({ status: 'FROZEN' });
      expect(frozen.items.map((item) => item.referenceId)).toEqual(['disputed']);
      const held = await service.listEscrowHolds({ status: 'HELD' });
      expect(held.items.map((item) => item.referenceId)).toEqual([
        'calm',
        'refunding',
      ]);
    });

    it('keeps money an administrator released for that dispute as released', async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      const { items } = await service.listEscrowHolds();
      expect(items.find((item) => item.referenceId === 'disputed')).toEqual(
        expect.objectContaining({
          status: 'FROZEN',
          canManualRelease: false,
          releasedNetAmount: 55440,
          heldNetAmount: 36000,
        }),
      );
    });
  });

  it('takes open-dispute holds off the brand wallet figure like brand Finance does', async () => {
    prisma.ledgerEntry.findMany.mockResolvedValue([
      { direction: LedgerEntryDirection.CREDIT, amount: 490540 },
    ]);
    prisma.$queryRaw.mockResolvedValue([{ amount: '106920.00' }]);

    const { settlementState } = await service.getOverview();

    expect(settlementState).toEqual(
      expect.objectContaining({
        brandWalletBeforeDisputeHoldsFunds: 490540,
        disputeFrozenFunds: 106920,
        availableBrandWalletFunds: 383620,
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
          .mockImplementationOnce(async ({ select }: any) => ({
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
              disputes: select.customOrder.select.disputes.where.status.in.includes('AWAITING_PARTY_CONSENT')
                ? [{ id: 'disp_consent_pending' }] : [],
            },
          }))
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
              status: 'DISPUTED',
              paymentStatus: 'PAID',
              paymentReference: 'TH-CO-1',
              cancelledAt: null,
              disputes: [],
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
    expect(tx.customOrderLedgerAllocation.findUnique.mock.calls[0][0].select.customOrder.select.disputes.where.status.in).toEqual(
      expect.arrayContaining(['OPEN', 'BRAND_RESPONDED', 'ADMIN_REVIEW', 'AWAITING_PARTY_CONSENT']),
    );

    expect(String(tx.$queryRaw.mock.calls[0][0])).toContain('FOR UPDATE OF o');
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.customOrderLedgerAllocation.findUnique.mock.invocationCallOrder[0],
    );
    await expect(
      svc.releaseEscrowHold('alloc_1', 'admin_1', req, { holdType: 'CUSTOM_ORDER' }),
    ).rejects.toThrow('active dispute is open');
    expect(tx.customOrderLedgerAllocation.updateMany).not.toHaveBeenCalled();
    expect(ledgerService.postCustomOrderFinalRelease).not.toHaveBeenCalled();

    const released = await svc.releaseEscrowHold('alloc_1', 'admin_1', req, {
      holdType: 'CUSTOM_ORDER',
      note: 'Verified delivery',
    });
    expect(released).toMatchObject({ status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE });
    expect(brandBalance.lockBrand).toHaveBeenCalledWith(tx, 'brand_1');
    expect(brandBalance.reconcileRecoveries).toHaveBeenCalledWith(tx, 'brand_1', 'NGN');
  });
});
