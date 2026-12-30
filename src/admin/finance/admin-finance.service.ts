import { ACTIVE_DISPUTE_STATUSES } from 'src/custom-orders/custom-order-dispute-resolution.policy';
import { standardDeliveryPilotCapability, issueStandardDeliveryPilot, previewStandardDeliveryPilot, revokeStandardDeliveryPilot, type PilotScope, type PilotIssue } from 'src/payment/standard-delivery-pilot';
import { presentPaymentBreakdown } from 'src/payment/payment-breakdown';
import { adminPaymentCheckoutLinkSelect, confirmedPaymentFigures, linkedAdminPaymentOrders, safeAdminPaymentSnapshot } from './admin-payment-presentation';
import { withSecurityWrite, withSecurityTransaction } from 'src/auth/access/transactional-enforcement';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  AdminAuditAction,
  CustomOrderActorType,
  CustomOrderLedgerAllocationStatus,
  CustomOrderLedgerAllocationType,
  EscrowReleaseCondition,
  EscrowHoldStatus,
  LedgerEntryDirection,
  PayoutStatus,
  Prisma,
  Role,
  SettlementOrderType,
  SettlementPolicyScope,
} from '@prisma/client';
import { Request } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { CommissionService } from 'src/finance/commission.service';
import { FinancialDocumentsService } from 'src/finance/financial-documents.service';
import { LedgerService } from 'src/finance/ledger.service';
import { ReconciliationService } from 'src/finance/reconciliation.service';
import { SettlementCalculatorService } from 'src/finance/settlement-calculator.service';
import {
  SettlementPolicyAdminInput,
  SettlementPolicyService,
} from 'src/finance/settlement-policy.service';
import { StandardOrderEscrowService } from 'src/finance/standard-order-escrow.service';
import { BrandBalanceService } from 'src/finance/brand-balance.service';
import {
  loadDisputeFrozenByOrder,
  loadDisputeFrozenTotal,
} from 'src/finance/brand-position-query';
import { LateCaptureRecoveryService } from 'src/finance/late-capture-recovery.service';
import { ExcessCaptureRefundsService } from 'src/finance/excess-capture-refunds.service';
import { PaymentService } from 'src/payment/payment.service';
import { previewSandboxProviderFeeEvidence, sandboxProviderFeePreviewAvailable } from 'src/payment/paystack-readonly-evidence-preview';
import { fileReleasedBuyerFeeReview } from 'src/payment/released-buyer-fee-review';
import { readCheckoutStockBalance } from 'src/payment/checkout-stock-balance-query';
import { assertNoPaystackDisputeForReference } from 'src/finance/brand-financial-safety';
import { CustomOrderFinanceSyncService } from 'src/finance/custom-order-finance-sync.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { resolveWebAppBaseUrl } from 'src/common/utils/web-app-url';
import { SystemConfigService } from '../system-config/system-config.service';
import {
  adminUserDisplaySelect,
  mapAdminUserDisplay,
} from '../admin-user-display.helper';

const COMMISSION_RULE_SCOPE = {
  PLATFORM: 'PLATFORM',
  BRAND: 'BRAND',
} as const;

type CommissionRuleScope =
  (typeof COMMISSION_RULE_SCOPE)[keyof typeof COMMISSION_RULE_SCOPE];

type ReconciliationScope = 'PAYMENTS' | 'PAYOUTS' | 'LEDGER_INTEGRITY';

type ReconciliationRunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED';

const RECONCILIATION_ITEM_STATUS = {
  MATCHED: 'MATCHED',
  DISCREPANCY: 'DISCREPANCY',
  UNMATCHED_INTERNAL: 'UNMATCHED_INTERNAL',
  RESOLVED: 'RESOLVED',
} as const;

type ReconciliationItemStatus =
  (typeof RECONCILIATION_ITEM_STATUS)[keyof typeof RECONCILIATION_ITEM_STATUS];

type FinancialDocumentType =
  | 'BUYER_RECEIPT'
  | 'BRAND_SETTLEMENT_STATEMENT'
  | 'PLATFORM_COMMISSION_INVOICE'
  | 'CREDIT_NOTE';

type FinanceBuyerSummary = {
  id: string;
  firstName: string;
  lastName: string;
  username: string;
};

type EscrowCustomOrder = {
  status?: string | null;
  cancelledAt?: Date | null;
  disputes?: Array<{ id: string }>;
} | null;

/** The same test the release itself makes before it refuses. */
const hasOpenCustomOrderDispute = (order: EscrowCustomOrder): boolean =>
  ['DISPUTED', 'DELIVERY_ISSUE_REPORTED'].includes(
    String(order?.status || '').toUpperCase(),
  ) || (order?.disputes?.length ?? 0) > 0;

const isClosedCustomOrder = (order: EscrowCustomOrder): boolean =>
  Boolean(order?.cancelledAt) ||
  [
    'CANCELLED',
    'REFUND_IN_PROGRESS',
    'REFUNDED',
    'REFUNDED_AND_CLOSED',
  ].includes(String(order?.status || '').toUpperCase());

@Injectable()
export class AdminFinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commissionService: CommissionService,
    private readonly systemConfigService: SystemConfigService,
    private readonly reconciliationService: ReconciliationService,
    private readonly financialDocumentsService: FinancialDocumentsService,
    private readonly standardOrderEscrowService: StandardOrderEscrowService,
    private readonly ledgerService: LedgerService,
    private readonly settlementPolicyService: SettlementPolicyService,
    private readonly settlementCalculatorService: SettlementCalculatorService,
    private readonly customOrderFinanceSyncService: CustomOrderFinanceSyncService,
    @Optional() private readonly brandBalance?: BrandBalanceService,
    @Optional()
    private readonly lateCaptureRecovery?: LateCaptureRecoveryService,
    @Optional() private readonly paymentService?: PaymentService,
    @Optional()
    private readonly excessCaptureRefunds?: ExcessCaptureRefundsService,
  ) {}

  getStandardDeliveryPilotCapability() {
    return standardDeliveryPilotCapability(this.prisma);
  }

  previewStandardDeliveryPilot(actorId: string, scope: PilotScope) {
    return this.prisma.$transaction(tx => previewStandardDeliveryPilot(tx, actorId, scope));
  }

  issueStandardDeliveryPilot(actorId: string, scope: PilotIssue) {
    return withSecurityTransaction(this.prisma, tx => issueStandardDeliveryPilot(tx, actorId, scope));
  }

  revokeStandardDeliveryPilot(actorId: string, id: string) {
    return withSecurityTransaction(this.prisma, tx => revokeStandardDeliveryPilot(tx, actorId, id));
  }

  getProviderFeeEvidence(reference: string) {
    return previewSandboxProviderFeeEvidence(this.prisma, reference);
  }

  private requireExcessCaptureRefunds() {
    if (!this.excessCaptureRefunds) {
      throw new ConflictException('Additional capture refund service unavailable');
    }
    return this.excessCaptureRefunds;
  }

  listAdditionalCaptures(params?: {
    status?: string;
    take?: number;
    cursor?: string;
  }) {
    return this.requireExcessCaptureRefunds().list(params);
  }

  getAdditionalCapture(id: string) {
    return this.requireExcessCaptureRefunds().detail(id);
  }

  refundAdditionalCapture(
    id: string,
    actorId: string,
    req: Request,
    dto?: { reason?: string; expectedReference?: string },
  ) {
    return this.requireExcessCaptureRefunds().requestRefund(id, actorId, req, dto);
  }

  pollAdditionalCaptureRefund(id: string, actorId: string) {
    return this.requireExcessCaptureRefunds().pollRefund(id, actorId);
  }

  resubmitAdditionalCaptureRefund(id: string, actorId: string, req: Request) {
    return this.requireExcessCaptureRefunds().resubmit(id, actorId, req);
  }

  reconcileAdditionalCaptureRefund(
    id: string,
    providerRefundId: string,
    actorId: string,
    req: Request,
  ) {
    return this.requireExcessCaptureRefunds().reconcile(
      id,
      providerRefundId,
      actorId,
      req,
    );
  }

  async repairCustomOrderSettlements(
    actorId: string,
    req: Request,
    limit = 50,
  ) {
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    await this.settlementPolicyService.seedDefaults();
    const result =
      await this.customOrderFinanceSyncService.ensureSettlementsPlatform(
        safeLimit,
      );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RUN,
      {
        targetId: 'custom-order-settlement-repair',
        targetType: 'SettlementRepair',
        newState: result,
      },
    );

    return {
      ...result,
      limit: safeLimit,
      message:
        result.repaired > 0
          ? `Repaired settlement for ${result.repaired} of ${result.scanned} paid custom orders.`
          : `Scanned ${result.scanned} paid custom orders; none needed repair.`,
    };
  }

  async getOverview() {
    const [
      paidAttempts,
      paidPayouts,
      commissionEntries,
      activeRules,
      unresolvedItems,
      recentRuns,
      recentDocuments,
      pendingPayouts,
      activeStandardEscrowHolds,
      activeCustomEscrowOrders,
      settlementState,
      queueCaptures,
      queueRefunds,
    ] = await Promise.all([
      this.prisma.paymentAttempt.aggregate({
        where: { status: 'PAID' },
        _sum: { settlementAmount: true, amount: true },
      }),
      this.prisma.payout.aggregate({
        where: { status: 'PAID' },
        _sum: { amount: true },
      }),
      this.prisma.ledgerEntry.findMany({
        where: {
          account: { subType: 'PLATFORM_COMMISSION' },
        },
        select: { direction: true, amount: true },
      }),
      (this.prisma as any).commissionRule.count({ where: { isActive: true } }),
      (this.prisma as any).reconciliationItem.count({
        where: {
          status: {
            in: [
              RECONCILIATION_ITEM_STATUS.UNMATCHED_INTERNAL,
              RECONCILIATION_ITEM_STATUS.DISCREPANCY,
            ],
          },
        },
      }),
      this.reconciliationService.listRuns({ take: 5 }),
      this.financialDocumentsService.listDocuments({ take: 6 }),
      this.prisma.payout.count({
        where: {
          status: {
            in: [
              'PENDING_APPROVAL',
              'APPROVED',
              'PROCESSING',
              'ON_HOLD',
              'RECONCILIATION_REVIEW',
            ] as any,
          },
        },
      }),
      this.prisma.escrowHold.count({
        where: {
          status: {
            in: [
              EscrowHoldStatus.HELD,
              EscrowHoldStatus.PARTIALLY_RELEASED,
              EscrowHoldStatus.FROZEN,
            ],
          },
        },
      }),
      // Custom orders keep escrow as HELD ledger allocations, not EscrowHold
      // rows; count each order with held funds once.
      this.prisma.customOrder.count({
        where: {
          ledgerAllocations: {
            some: { status: CustomOrderLedgerAllocationStatus.HELD },
          },
        },
      }),
      this.getSettlementStateSummary(),
      this.prisma.customOrderLedgerAllocation.aggregate({ where: { allocationType: 'PLACEMENT_CAPTURE', status: 'HELD', customOrder: { lane: { in: ['PENDING', 'UP_NEXT'] } } }, _sum: { amount: true }, _count: true }),
      this.prisma.customOrderQueueRefund.aggregate({ where: { status: { not: 'SETTLED' } }, _sum: { amount: true } }),
    ]);

    const totalCommissions = this.roundMoney(
      commissionEntries.reduce((sum, entry) => {
        const amount = Number(entry.amount);
        return sum + (entry.direction === 'CREDIT' ? amount : -amount);
      }, 0),
    );

    const gmv = this.roundMoney(
      Number(
        paidAttempts._sum.settlementAmount ?? paidAttempts._sum.amount ?? 0,
      ),
    );

    return {
      currency: 'NGN',
      gmv,
      totalCommissions,
      totalPayouts: this.roundMoney(Number(paidPayouts._sum.amount ?? 0)),
      // Same figure as settlementState.refundedFunds: money a gateway
      // confirmed as returned to the payer.
      totalRefunds: settlementState.refundedFunds,
      activeCommissionRules: activeRules,
      unresolvedReconciliationItems: unresolvedItems,
      pendingPayouts,
      activeEscrowHolds: activeStandardEscrowHolds + activeCustomEscrowOrders,
      activeStandardEscrowHolds,
      activeCustomEscrowOrders,
      settlementState,
      queuedCustomHeldAmount: Number(queueCaptures._sum.amount ?? 0),
      queuedCustomOrderCount: queueCaptures._count,
      pendingRefundAmount: Number(queueRefunds._sum.amount ?? 0),
      recentRuns,
      recentDocuments,
    };
  }

  async listSettlementPolicies(params?: {
    orderType?: SettlementOrderType;
    scope?: SettlementPolicyScope;
    brandId?: string | null;
    currency?: string | null;
    isActive?: boolean;
    take?: number;
  }) {
    return this.settlementPolicyService.listPolicies(params);
  }

  async getSettlementPolicy(id: string) {
    return this.settlementPolicyService.getPolicy(id);
  }

  async createSettlementPolicy(
    actorId: string,
    req: Request,
    dto: SettlementPolicyAdminInput,
  ) {
    const created = await this.settlementPolicyService.createPolicy(
      actorId,
      this.normalizeSettlementPolicyDto(dto),
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
      {
        targetType: 'SettlementPolicy',
        targetId: created.id,
        newState: created,
      },
    );

    return created;
  }

  async updateSettlementPolicy(
    id: string,
    actorId: string,
    req: Request,
    dto: Partial<SettlementPolicyAdminInput>,
  ) {
    const existing = await this.settlementPolicyService.getPolicy(id);
    const updated = await this.settlementPolicyService.updatePolicy(
      id,
      actorId,
      this.normalizeSettlementPolicyDto({
        ...dto,
        orderType: dto.orderType ?? existing.orderType,
      }),
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
      {
        targetType: 'SettlementPolicy',
        targetId: updated.id,
        previousState: existing,
        newState: updated,
      },
    );

    return updated;
  }

  async deactivateSettlementPolicy(id: string, actorId: string, req: Request) {
    const existing = await this.settlementPolicyService.getPolicy(id);
    const updated = await this.settlementPolicyService.deactivatePolicy(
      id,
      actorId,
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
      {
        targetType: 'SettlementPolicy',
        targetId: updated.id,
        previousState: existing,
        newState: updated,
      },
    );

    return updated;
  }

  async activateSettlementPolicy(id: string, actorId: string, req: Request) {
    const existing = await this.settlementPolicyService.getPolicy(id);
    const updated = await this.settlementPolicyService.activatePolicy(
      id,
      actorId,
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_SYSTEM_SETTINGS_UPDATE,
      {
        targetType: 'SettlementPolicy',
        targetId: updated.id,
        previousState: existing,
        newState: updated,
      },
    );

    return updated;
  }

  async previewSettlementPolicy(dto: {
    orderType: SettlementOrderType;
    brandId: string;
    currency: string;
    amount: number;
    effectiveAt?: string | Date;
  }) {
    const orderType = dto.orderType;
    const brandId = String(dto.brandId ?? '').trim();
    const currency = String(dto.currency ?? '')
      .trim()
      .toUpperCase();
    const grossAmount = Number(dto.amount);
    const effectiveAt = dto.effectiveAt
      ? new Date(dto.effectiveAt)
      : new Date();

    if (!Object.values(SettlementOrderType).includes(orderType)) {
      throw new BadRequestException('orderType is invalid');
    }
    if (!brandId) {
      throw new BadRequestException('brandId is required');
    }
    if (!currency) {
      throw new BadRequestException('currency is required');
    }
    if (!Number.isFinite(grossAmount) || grossAmount <= 0) {
      throw new BadRequestException('amount must be greater than 0');
    }
    if (Number.isNaN(effectiveAt.getTime())) {
      throw new BadRequestException('effectiveAt must be a valid date');
    }

    const [resolvedPolicy, calculation] = await Promise.all([
      this.settlementPolicyService.resolveActivePolicy({
        orderType,
        brandId,
        currency,
        at: effectiveAt,
      }),
      this.settlementCalculatorService.calculate({
        orderType,
        brandId,
        grossAmount,
        currency,
        effectiveAt,
      }),
    ]);

    return {
      writesSnapshot: false,
      writesLedger: false,
      resolvedSettlementPolicy: resolvedPolicy,
      settlementBreakdown: calculation,
      commissionBreakdown: {
        commissionRuleId: calculation.commissionRuleId,
        commissionSource: calculation.commissionSource,
        commissionScope: calculation.commissionScope,
        commissionRate: calculation.commissionRate,
        commissionAmount: calculation.commissionAmount,
      },
    };
  }

  async listCommissionRules() {
    const rules = await this.commissionService.listRules();
    if (Array.isArray(rules) && rules.length > 0) {
      return rules;
    }

    const [defaultRate, standardRate, customRate] = await Promise.all([
      this.systemConfigService.getNumber('finance.commission.defaultPercent'),
      this.systemConfigService.getNumber(
        'finance.commission.standardOrderPercent',
      ),
      this.systemConfigService.getNumber(
        'finance.commission.customOrderPercent',
      ),
    ]);

    const nowIso = new Date().toISOString();
    return [
      this.buildSystemCommissionFallbackRule({
        idSuffix: 'default',
        name: 'System default commission',
        ratePercent: defaultRate,
        isDefault: true,
        createdAt: nowIso,
      }),
      this.buildSystemCommissionFallbackRule({
        idSuffix: 'standard-order',
        name: 'System standard-order commission',
        ratePercent: standardRate,
        isDefault: false,
        createdAt: nowIso,
      }),
      this.buildSystemCommissionFallbackRule({
        idSuffix: 'custom-order',
        name: 'System custom-order commission',
        ratePercent: customRate,
        isDefault: false,
        createdAt: nowIso,
      }),
    ];
  }

  private parseBoundedCommissionNumber(
    value: unknown,
    field: string,
    min: number,
    max?: number,
  ): number {
    const numeric = typeof value === 'number' ? value : Number(value);
    if (
      !Number.isFinite(numeric) ||
      numeric < min ||
      (max !== undefined && numeric > max)
    ) {
      throw new BadRequestException(
        max !== undefined
          ? `${field} must be between ${min} and ${max}`
          : `${field} must be >= ${min}`,
      );
    }
    return numeric;
  }

  private parseValidCommissionDate(value: unknown, field: string): Date {
    const parsed = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`${field} must be a valid ISO date`);
    }
    return parsed;
  }

  async createCommissionRule(
    actorId: string,
    req: Request,
    dto: {
      name: string;
      scope?: CommissionRuleScope;
      brandId?: string | null;
      currency?: string | null;
      ratePercent: number;
      minFeeAmount?: number | null;
      maxFeeAmount?: number | null;
      isDefault?: boolean;
      isActive?: boolean;
      effectiveFrom?: string;
      effectiveTo?: string | null;
    },
  ) {
    const name = String(dto.name ?? '').trim();
    if (!name || name.length > 120) {
      throw new BadRequestException(
        'Commission rule name must be between 1 and 120 characters',
      );
    }
    const ratePercent = this.parseBoundedCommissionNumber(
      dto.ratePercent,
      'ratePercent',
      0,
      100,
    );
    const minFeeAmount =
      dto.minFeeAmount != null
        ? this.parseBoundedCommissionNumber(dto.minFeeAmount, 'minFeeAmount', 0)
        : null;
    const maxFeeAmount =
      dto.maxFeeAmount != null
        ? this.parseBoundedCommissionNumber(dto.maxFeeAmount, 'maxFeeAmount', 0)
        : null;
    if (
      minFeeAmount !== null &&
      maxFeeAmount !== null &&
      minFeeAmount > maxFeeAmount
    ) {
      throw new BadRequestException(
        'minFeeAmount cannot exceed maxFeeAmount',
      );
    }
    const currency = dto.currency?.trim()
      ? dto.currency.trim().toUpperCase()
      : null;
    if (currency !== null && !/^[A-Z]{3}$/.test(currency)) {
      throw new BadRequestException(`Invalid currency code: ${dto.currency}`);
    }
    const effectiveFrom = dto.effectiveFrom
      ? this.parseValidCommissionDate(dto.effectiveFrom, 'effectiveFrom')
      : new Date();
    const effectiveTo = dto.effectiveTo
      ? this.parseValidCommissionDate(dto.effectiveTo, 'effectiveTo')
      : null;
    if (effectiveTo && effectiveFrom.getTime() > effectiveTo.getTime()) {
      throw new BadRequestException(
        'effectiveFrom cannot be later than effectiveTo',
      );
    }

    const created = await this.commissionService.createRule({
      name,
      scope: dto.scope ?? COMMISSION_RULE_SCOPE.PLATFORM,
      brandId: dto.brandId ?? null,
      currency,
      ratePercent: new Prisma.Decimal(ratePercent.toFixed(2)),
      minFeeAmount:
        minFeeAmount != null
          ? new Prisma.Decimal(minFeeAmount.toFixed(2))
          : null,
      maxFeeAmount:
        maxFeeAmount != null
          ? new Prisma.Decimal(maxFeeAmount.toFixed(2))
          : null,
      isDefault: Boolean(dto.isDefault),
      isActive: dto.isActive !== false,
      effectiveFrom,
      effectiveTo,
      createdById: actorId,
      updatedById: actorId,
    });

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_COMMISSION_RULE_CREATE,
      {
        targetId: created.id,
        newState: created,
      },
    );

    return created;
  }

  async updateCommissionRule(
    ruleId: string,
    actorId: string,
    req: Request,
    dto: {
      name?: string;
      currency?: string | null;
      ratePercent?: number;
      minFeeAmount?: number | null;
      maxFeeAmount?: number | null;
      isDefault?: boolean;
      isActive?: boolean;
      effectiveFrom?: string;
      effectiveTo?: string | null;
    },
  ) {
    const existing = await (this.prisma as any).commissionRule.findUnique({
      where: { id: ruleId },
    });
    if (!existing) {
      throw new NotFoundException('Commission rule not found');
    }

    const ratePercent =
      dto.ratePercent !== undefined
        ? this.parseBoundedCommissionNumber(dto.ratePercent, 'ratePercent', 0, 100)
        : undefined;
    const minFeeAmount =
      dto.minFeeAmount !== undefined
        ? dto.minFeeAmount != null
          ? this.parseBoundedCommissionNumber(dto.minFeeAmount, 'minFeeAmount', 0)
          : null
        : undefined;
    const maxFeeAmount =
      dto.maxFeeAmount !== undefined
        ? dto.maxFeeAmount != null
          ? this.parseBoundedCommissionNumber(dto.maxFeeAmount, 'maxFeeAmount', 0)
          : null
        : undefined;
    const nextMin =
      minFeeAmount !== undefined
        ? minFeeAmount
        : existing.minFeeAmount != null
          ? Number(existing.minFeeAmount)
          : null;
    const nextMax =
      maxFeeAmount !== undefined
        ? maxFeeAmount
        : existing.maxFeeAmount != null
          ? Number(existing.maxFeeAmount)
          : null;
    if (nextMin !== null && nextMax !== null && nextMin > nextMax) {
      throw new BadRequestException(
        'minFeeAmount cannot exceed maxFeeAmount',
      );
    }

    const currency =
      dto.currency !== undefined
        ? dto.currency?.trim()
          ? dto.currency.trim().toUpperCase()
          : null
        : undefined;
    if (currency !== undefined && currency !== null && !/^[A-Z]{3}$/.test(currency)) {
      throw new BadRequestException(`Invalid currency code: ${dto.currency}`);
    }

    const effectiveFrom =
      dto.effectiveFrom !== undefined
        ? this.parseValidCommissionDate(dto.effectiveFrom, 'effectiveFrom')
        : undefined;
    const effectiveTo =
      dto.effectiveTo !== undefined
        ? dto.effectiveTo
          ? this.parseValidCommissionDate(dto.effectiveTo, 'effectiveTo')
          : null
        : undefined;
    const nextEffectiveFrom =
      effectiveFrom ?? new Date(existing.effectiveFrom);
    const nextEffectiveTo =
      effectiveTo !== undefined
        ? effectiveTo
        : existing.effectiveTo
          ? new Date(existing.effectiveTo)
          : null;
    if (
      nextEffectiveTo &&
      nextEffectiveFrom.getTime() > nextEffectiveTo.getTime()
    ) {
      throw new BadRequestException(
        'effectiveFrom cannot be later than effectiveTo',
      );
    }

    const updated = await this.commissionService.updateRule(ruleId, {
      ...(dto.name !== undefined
        ? (() => {
            const normalizedName = String(dto.name ?? '').trim();
            if (!normalizedName || normalizedName.length > 120) {
              throw new BadRequestException(
                'Commission rule name must be between 1 and 120 characters',
              );
            }
            return { name: normalizedName };
          })()
        : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(ratePercent !== undefined
        ? { ratePercent: new Prisma.Decimal(ratePercent.toFixed(2)) }
        : {}),
      ...(minFeeAmount !== undefined
        ? {
            minFeeAmount:
              minFeeAmount != null
                ? new Prisma.Decimal(minFeeAmount.toFixed(2))
                : null,
          }
        : {}),
      ...(maxFeeAmount !== undefined
        ? {
            maxFeeAmount:
              maxFeeAmount != null
                ? new Prisma.Decimal(maxFeeAmount.toFixed(2))
                : null,
          }
        : {}),
      ...(dto.isDefault !== undefined ? { isDefault: dto.isDefault } : {}),
      ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      ...(effectiveFrom !== undefined ? { effectiveFrom } : {}),
      ...(effectiveTo !== undefined ? { effectiveTo } : {}),
      updatedById: actorId,
    });

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_COMMISSION_RULE_UPDATE,
      {
        targetId: updated.id,
        previousState: existing,
        newState: updated,
      },
    );

    return updated;
  }

  async createReconciliationRun(
    actorId: string,
    req: Request,
    dto: { scope: ReconciliationScope },
  ) {
    const run = await this.reconciliationService.createRun({
      scope: dto.scope,
      actorId,
    });

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RUN,
      {
        targetId: run.id,
        newState: { scope: dto.scope, status: run.status },
      },
    );

    return run;
  }

  async getReconciliationRun(runId: string) {
    return this.reconciliationService.getRun(runId);
  }

  async resumeReconciliationRun(runId: string, actorId: string, req: Request) {
    const run = await this.reconciliationService.resumeRun(runId);
    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RUN,
      {
        targetId: run.id,
        newState: { resumed: true, status: run.status },
      },
    );
    return run;
  }

  async listReconciliationRuns(params?: {
    scope?: ReconciliationScope;
    status?: ReconciliationRunStatus;
    take?: number;
    cursor?: string;
    paged?: boolean;
  }) {
    return this.reconciliationService.listRuns(params);
  }

  async listReconciliationItems(params: {
    runId?: string;
    status?: ReconciliationItemStatus;
    take?: number;
    cursor?: string;
    paged?: boolean;
  }) {
    return this.reconciliationService.listItems(params);
  }

  async claimReconciliationItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
  ) {
    return this.reconciliationService.claimItem(itemId, actorId, actorRole, req);
  }

  async releaseReconciliationItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
    reason?: string,
  ) {
    return this.reconciliationService.releaseItem(
      itemId,
      actorId,
      actorRole,
      reason,
      req,
    );
  }

  async resolveReconciliationItem(
    itemId: string,
    actorId: string,
    actorRole: Role,
    req: Request,
    note: string,
  ) {
    return this.reconciliationService.resolveItem(
      itemId,
      actorId,
      actorRole,
      note,
      req,
    );
  }

  async listDocuments(params?: {
    type?: FinancialDocumentType;
    payoutId?: string;
    paymentAttemptId?: string;
    take?: number;
  }) {
    return this.financialDocumentsService.listDocuments(params);
  }

  async getDocument(id: string) {
    const document = await this.financialDocumentsService.getDocument(id);
    if (!document) {
      throw new NotFoundException('Financial document not found');
    }
    return document;
  }

  async listPaymentAttempts(params?: {
    status?: string;
    gateway?: string;
    subjectType?: string;
    q?: string;
    brandId?: string;
    take?: number;
  }) {
    const take = Math.min(params?.take ?? 50, 100);
    const attempts = await this.prisma.paymentAttempt.findMany({
      where: {
        ...(params?.status ? { status: params.status } : {}),
        ...(params?.gateway ? { provider: params.gateway } : {}),
        ...(params?.subjectType
          ? { subjectType: params.subjectType as any }
          : {}),
        ...(params?.q
          ? {
              OR: [
                { reference: { contains: params.q, mode: 'insensitive' } },
                { provider: { contains: params.q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      take,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        reference: true,
        provider: true,
        providerMode: true,
        providerTransactionId: true,
        paymentMethod: true,
        channel: true,
        status: true,
        amount: true,
        currency: true,
        settlementAmount: true,
        settlementCurrency: true,
        subjectType: true,
        customOrderId: true,
        orderIds: true,
        confirmedAt: true,
        lastVerifiedAt: true,
        createdAt: true,
        buyerId: true,
        requestSnapshot: true,
        responseSnapshot: true,
        checkoutSession: { select: adminPaymentCheckoutLinkSelect },
      },
    });

    const orderIds = Array.from(
      new Set(
        attempts.flatMap((attempt) => linkedAdminPaymentOrders(attempt).orderIds).filter(Boolean),
      ),
    );
    const customOrderIds = Array.from(
      new Set(
        attempts
          .flatMap((attempt) => linkedAdminPaymentOrders(attempt).customOrderIds),
      ),
    );
    const attemptBuyerIds = Array.from(
      new Set(
        attempts
          .map((attempt) => attempt.buyerId)
          .filter((value): value is string => Boolean(value)),
      ),
    );

    const [orders, customOrders] = await Promise.all([
      orderIds.length > 0
        ? this.prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              customerName: true,
              brandId: true,
              brand: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
      customOrderIds.length > 0
        ? this.prisma.customOrder.findMany({
            where: { id: { in: customOrderIds } },
            select: {
              id: true,
              sourceTitleSnapshot: true,
              brandId: true,
              buyerId: true,
              brand: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
    ]);
    const buyerIds = Array.from(
      new Set([
        ...attemptBuyerIds,
        ...customOrders
          .map((order) => order.buyerId)
          .filter((value): value is string => Boolean(value)),
      ]),
    );
    const buyers = buyerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: buyerIds } },
          select: adminUserDisplaySelect,
        })
      : [];

    const ordersById = new Map(orders.map((order) => [order.id, order]));
    const customOrdersById = new Map(
      customOrders.map((order) => [String(order.id), order]),
    );
    const buyersById = new Map(
      buyers.map((buyer) => {
        const display = mapAdminUserDisplay(buyer);
        return [display.id, display] as const;
      }),
    );

    const items = attempts
      .map((attempt) => {
        const links = linkedAdminPaymentOrders(attempt);
        const linkedOrders = links.orderIds
          .map((orderId) => ordersById.get(orderId))
          .filter((order): order is NonNullable<typeof order> =>
            Boolean(order),
          );
        const linkedCustomOrders = links.customOrderIds.map(id => customOrdersById.get(id)).filter((order): order is NonNullable<typeof order> => Boolean(order));
        const brands = Array.from(new Map([...linkedOrders, ...linkedCustomOrders]
          .filter(order => order.brand?.id)
          .map(order => [String(order.brand?.id), order.brand])).values());

        const buyer =
          (linkedCustomOrders[0]?.buyerId
            ? buyersById.get(linkedCustomOrders[0].buyerId)
            : null) ??
          (attempt.buyerId ? buyersById.get(attempt.buyerId) : null) ??
          null;

        return {
          id: attempt.id,
          reference: attempt.reference,
          gateway: attempt.provider,
          providerMode: attempt.providerMode,
          paymentMethod: attempt.paymentMethod,
          channel: attempt.channel,
          status: attempt.status,
          amount: Number(attempt.amount ?? 0),
          ...confirmedPaymentFigures(attempt),
          paymentBreakdown: presentPaymentBreakdown(attempt),
          currency: attempt.currency,
          settlementAmount: Number(
            attempt.settlementAmount ?? attempt.amount ?? 0,
          ),
          settlementCurrency: attempt.settlementCurrency,
          subjectType: attempt.subjectType,
          createdAt: attempt.createdAt,
          confirmedAt: attempt.confirmedAt,
          lastVerifiedAt: attempt.lastVerifiedAt,
          buyer: this.toBuyerSummary(buyer),
          brands: brands
            .filter((brand): brand is { id: string; name: string | null } =>
              Boolean(brand?.id),
            )
            .map((brand) => ({
              id: brand.id,
              name: brand.name,
            })),
          orderCount: linkedOrders.length + linkedCustomOrders.length,
          orders: [
            ...linkedCustomOrders.map(order => ({ id: order.id, type: 'CUSTOM_ORDER', title: this.formatCustomOrderTitle(order) })),
            ...linkedOrders.map(order => ({ id: order.id, type: 'ORDER', title: `Order #${order.id.slice(0, 8).toUpperCase()}` })),
          ],
        };
      })
      .filter((item) => {
        if (!params?.brandId) {
          return true;
        }
        return item.brands.some((brand) => brand.id === params.brandId);
      });

    return {
      items,
      total: items.length,
    };
  }

  async fileReleasedBuyerFeeReview(reference: string, actorId: string, req: Request, dto: { expectedReference: string; expectedTransactionId: string; expectedGrossMinor: number; expectedFeeMinor: number; reason: string }) {
    return fileReleasedBuyerFeeReview(this.prisma, reference, dto, {
      actorId,
      ipAddress: req.socket?.remoteAddress ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
  }

  async previewLegacyBuyerFeeReconciliation(reference: string) {
    if (!this.paymentService) throw new ConflictException('Payment review service unavailable');
    return this.paymentService.previewLegacyBuyerFeeReconciliation(reference);
  }

  async reconcileLegacyBuyerFee(reference: string, actorId: string, req: Request, dto: {expectedReference:string;expectedTransactionId:string;expectedGrossMinor:number;expectedFeeMinor:number;reason:string}) {
    if (!this.paymentService) throw new ConflictException('Payment review service unavailable');
    return this.paymentService.reconcileLegacyBuyerFee(reference, actorId, {
      ...dto, ipAddress: req.socket?.remoteAddress ?? null, userAgent: req.headers['user-agent'] ?? null,
    });
  }

  async getPaymentAttempt(reference: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference },
      include: { checkoutSession: { select: adminPaymentCheckoutLinkSelect } },
    });

    if (!attempt) {
      throw new NotFoundException('Payment attempt not found');
    }

    const links = linkedAdminPaymentOrders(attempt);
    const [orders, customOrders, events] = await Promise.all([
      links.orderIds.length
        ? this.prisma.order.findMany({
            where: { id: { in: links.orderIds } },
            select: {
              id: true,
              customerName: true,
              totalAmount: true,
              currency: true,
              brand: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          })
        : Promise.resolve([]),
      links.customOrderIds.length
        ? this.prisma.customOrder.findMany({
            where: { id: { in: links.customOrderIds } },
            select: {
              id: true,
              sourceTitleSnapshot: true,
              buyerId: true,
              brand: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          })
        : Promise.resolve([]),
      this.prisma.paymentEvent.findMany({
        where: { paymentAttemptId: attempt.id },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    const buyerIds = Array.from(
      new Set(
        [attempt.buyerId, ...customOrders.map(order => order.buyerId)].filter(
          (value): value is string => Boolean(value),
        ),
      ),
    );
    const buyers = buyerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: buyerIds } },
          select: adminUserDisplaySelect,
        })
      : [];
    const buyersById = new Map(
      buyers.map((buyer) => {
        const display = mapAdminUserDisplay(buyer);
        return [display.id, display] as const;
      }),
    );
    const settlementDetails = await this.buildPaymentSettlementDetails(orders, customOrders);

    return {
      id: attempt.id,
      reference: attempt.reference,
      gateway: attempt.provider,
      providerMode: attempt.providerMode,
      providerFeeEvidencePreviewAvailable: sandboxProviderFeePreviewAvailable(attempt),
      paymentMethod: attempt.paymentMethod,
      channel: attempt.channel,
      status: attempt.status,
      amount: Number(attempt.amount ?? 0),
      ...confirmedPaymentFigures(attempt),
          paymentBreakdown: presentPaymentBreakdown(attempt),
      currency: attempt.currency,
      settlementAmount: Number(attempt.settlementAmount ?? attempt.amount ?? 0),
      settlementCurrency: attempt.settlementCurrency,
      subjectType: attempt.subjectType,
      createdAt: attempt.createdAt,
      confirmedAt: attempt.confirmedAt,
      lastVerifiedAt: attempt.lastVerifiedAt,
      requestSnapshot: safeAdminPaymentSnapshot(attempt.requestSnapshot, 'request'),
      responseSnapshot: safeAdminPaymentSnapshot(attempt.responseSnapshot, 'response'),
      nextAction: safeAdminPaymentSnapshot(attempt.nextAction, 'next'),
      bankAccount: safeAdminPaymentSnapshot(attempt.bankAccount, 'bank'),
      failureCode: attempt.failureCode,
      failureMessage: attempt.failureMessage,
      buyer: attempt.buyerId ? (buyersById.get(attempt.buyerId) ?? null) : null,
      orders,
      customOrder: customOrders[0] ? { ...customOrders[0], buyer: buyersById.get(customOrders[0].buyerId) ?? null } : null,
      customOrders: customOrders.map(order => ({ ...order, buyer: buyersById.get(order.buyerId) ?? null })),
      settlementDetails,
      events: events.map(event => ({ id: event.id, type: event.type, source: event.source, createdAt: event.createdAt, payload: safeAdminPaymentSnapshot(event.payload, 'event') })),
    };
  }

  async getPaymentAttemptTimeline(reference: string) {
    const attempt = await this.prisma.paymentAttempt.findUnique({
      where: { reference },
    });

    if (!attempt) {
      throw new NotFoundException('Payment attempt not found');
    }

    const [events, checkoutSession] = await Promise.all([
      this.prisma.paymentEvent.findMany({
        where: { paymentAttemptId: attempt.id },
        orderBy: { createdAt: 'asc' },
      }),
      attempt.checkoutIntentId
        ? this.prisma.customOrderCheckoutSession.findUnique({
            where: { checkoutIntentId: attempt.checkoutIntentId },
            select: {
              id: true,
              status: true,
              checkoutIntentId: true,
              customOrderId: true,
              lastAttemptReference: true,
              lastAttemptStatus: true,
              attemptsCount: true,
              resumeToken: true,
              resumePath: true,
              submittedAt: true,
              paymentInitiatedAt: true,
              paidConfirmedAt: true,
              abandonedAt: true,
            },
          })
        : Promise.resolve(null),
    ]);

    const timeline = [
      {
        type: 'ATTEMPT_CREATED',
        source: 'system',
        createdAt: attempt.createdAt,
        status: attempt.status,
      },
      ...events.map((event) => ({
        type: event.type,
        source: event.source,
        providerEventType: event.providerEventType,
        providerEventReceivedAt: event.providerEventReceivedAt,
        processedAt: event.processedAt,
        createdAt: event.createdAt,
        payload: event.payload,
      })),
    ];

    if (attempt.finalizedAt) {
      timeline.push({
        type: 'ATTEMPT_FINALIZED',
        source: 'system',
        createdAt: attempt.finalizedAt,
        status: attempt.status,
      });
    }

    const responseSnapshot = this.asObject(attempt.responseSnapshot);
    const webhookSummary = responseSnapshot?.providerWebhookVerified
      ? {
          gateway: responseSnapshot.providerWebhookGateway ?? attempt.provider,
          status: responseSnapshot.providerWebhookStatus,
          event: responseSnapshot.providerWebhookEvent,
          receivedAt: responseSnapshot.providerWebhookReceivedAt,
          amount: responseSnapshot.providerWebhookAmount,
          currency: responseSnapshot.providerWebhookCurrency,
        }
      : null;

    return {
      reference: attempt.reference,
      gateway: attempt.provider,
      status: attempt.status,
      amount: Number(attempt.amount ?? 0),
      currency: attempt.currency,
      subjectType: attempt.subjectType,
      buyerId: attempt.buyerId ?? null,
      checkoutIntentId: attempt.checkoutIntentId ?? null,
      customOrderId: attempt.customOrderId ?? null,
      createdAt: attempt.createdAt,
      confirmedAt: attempt.confirmedAt,
      finalizedAt: attempt.finalizedAt,
      lastVerifiedAt: attempt.lastVerifiedAt,
      failureCode: attempt.failureCode,
      failureMessage: attempt.failureMessage,
      timeline,
      webhookSummary,
      checkoutSession: checkoutSession
        ? {
            ...checkoutSession,
            resumeUrl: this.buildCheckoutResumeUrl(checkoutSession.resumeToken),
          }
        : null,
    };
  }

  async listTransactionsDetailed(params?: {
    type?: string;
    referenceType?: string;
    dateFrom?: string;
    dateTo?: string;
    take?: number;
  }) {
    const take = Math.min(params?.take ?? 50, 100);
    const transactions = await this.prisma.ledgerTransaction.findMany({
      where: {
        ...(params?.type ? { type: params.type as any } : {}),
        ...(params?.referenceType
          ? { referenceType: params.referenceType }
          : {}),
        ...(params?.dateFrom || params?.dateTo
          ? {
              createdAt: {
                ...(params?.dateFrom ? { gte: new Date(params.dateFrom) } : {}),
                ...(params?.dateTo ? { lte: new Date(params.dateTo) } : {}),
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      include: {
        entries: {
          include: {
            account: true,
          },
        },
      },
    });

    const orderIds = Array.from(
      new Set(
        transactions
          .filter(
            (transaction) =>
              transaction.referenceType === 'Order' && transaction.referenceId,
          )
          .map((transaction) => String(transaction.referenceId)),
      ),
    );
    const customOrderIds = Array.from(
      new Set(
        transactions
          .filter(
            (transaction) =>
              transaction.referenceType === 'CustomOrder' &&
              transaction.referenceId,
          )
          .map((transaction) => String(transaction.referenceId)),
      ),
    );
    const payoutIds = Array.from(
      new Set(
        transactions
          .filter(
            (transaction) =>
              transaction.referenceType === 'Payout' && transaction.referenceId,
          )
          .map((transaction) => String(transaction.referenceId)),
      ),
    );

    const [orders, customOrders, payouts] = await Promise.all([
      orderIds.length > 0
        ? this.prisma.order.findMany({
            where: { id: { in: orderIds } },
            select: {
              id: true,
              customerName: true,
              brand: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
      customOrderIds.length > 0
        ? this.prisma.customOrder.findMany({
            where: { id: { in: customOrderIds } },
            select: {
              id: true,
              sourceTitleSnapshot: true,
              buyerId: true,
              brand: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
      payoutIds.length > 0
        ? this.prisma.payout.findMany({
            where: { id: { in: payoutIds } },
            select: {
              id: true,
              brand: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
    ]);
    const buyerIds = Array.from(
      new Set(
        customOrders
          .map((order) => order.buyerId)
          .filter((value): value is string => Boolean(value)),
      ),
    );
    const buyers = buyerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: buyerIds } },
          select: adminUserDisplaySelect,
        })
      : [];

    const orderById = new Map(orders.map((order) => [order.id, order]));
    const customOrderById = new Map(
      customOrders.map((order) => [String(order.id), order]),
    );
    const payoutById = new Map(payouts.map((payout) => [payout.id, payout]));
    const buyersById = new Map(
      buyers.map((buyer) => {
        const display = mapAdminUserDisplay(buyer);
        return [display.id, display] as const;
      }),
    );

    return {
      items: transactions.map((transaction) => {
        const customOrder =
          transaction.referenceType === 'CustomOrder' && transaction.referenceId
            ? customOrderById.get(String(transaction.referenceId))
            : null;
        const order =
          transaction.referenceType === 'Order' && transaction.referenceId
            ? orderById.get(String(transaction.referenceId))
            : null;
        const payout =
          transaction.referenceType === 'Payout' && transaction.referenceId
            ? payoutById.get(String(transaction.referenceId))
            : null;
        const buyer = customOrder?.buyerId
          ? (buyersById.get(customOrder.buyerId) ?? null)
          : null;

        const buyerName = customOrder
          ? this.formatBuyerName(buyer)
          : (order?.customerName ?? null);

        return {
          ...transaction,
          brand: customOrder?.brand ?? order?.brand ?? payout?.brand ?? null,
          buyerName,
          referenceTitle:
            customOrder?.sourceTitleSnapshot ||
            (order ? `Order #${order.id.slice(0, 8).toUpperCase()}` : null),
        };
      }),
      total: transactions.length,
    };
  }

  private asObject(value: unknown) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : null;
  }

  private buildCheckoutResumeUrl(token: string) {
    const baseUrl = resolveWebAppBaseUrl();
    return `${baseUrl}/custom-orders/resume/${encodeURIComponent(token)}`;
  }

  private async getSettlementStateSummary() {
    const now = new Date();
    const [
      standardHolds,
      customAllocations,
      brandWalletEntries,
      pendingPayouts,
      paidPayouts,
      disputeFrozen,
      confirmedRefunds,
    ] = await Promise.all([
      this.prisma.escrowHold.findMany({
        select: {
          status: true,
          totalAmount: true,
          firstReleaseAmount: true,
          secondReleaseAmount: true,
          firstReleasedAt: true,
          secondReleasedAt: true,
          secondReleaseEligibleAt: true,
        },
      }),
      this.prisma.customOrderLedgerAllocation.findMany({
        select: {
          allocationType: true,
          amount: true,
          status: true,
        },
      }),
      this.prisma.ledgerEntry.findMany({
        where: { account: { subType: 'BRAND_AVAILABLE' } },
        select: {
          direction: true,
          amount: true,
        },
      }),
      this.prisma.payout.aggregate({
        where: {
          status: {
            in: [
              PayoutStatus.PENDING_APPROVAL,
              PayoutStatus.APPROVED,
              PayoutStatus.PROCESSING,
              PayoutStatus.ON_HOLD,
              PayoutStatus.RECONCILIATION_REVIEW,
            ],
          },
        },
        _sum: { amount: true },
      }),
      this.prisma.payout.aggregate({
        where: { status: PayoutStatus.PAID },
        _sum: { amount: true },
      }),
      loadDisputeFrozenTotal(this.prisma, 'NGN'),
      // Refunds count only once the gateway confirms them (REFUND_ISSUED is
      // posted on settlement for every refund path). Reversed custom-order
      // allocations are not refunds: a placement capture is reversed when it
      // is reallocated to an active order, and cancellation reversals happen
      // before any money has gone back.
      this.prisma.ledgerTransaction.aggregate({
        where: { type: 'REFUND_ISSUED' },
        _sum: { totalAmount: true },
      }),
    ]);
    const customDisputeFrozen = Number(disputeFrozen.toFixed(2));

    let standardHeld = 0;
    let standardUpfrontReleased = 0;
    let standardFinalPending = 0;
    let standardFinalEligible = 0;
    let standardFrozen = 0;

    for (const hold of standardHolds) {
      const firstAmount = Number(hold.firstReleaseAmount ?? 0);
      const secondAmount = Number(hold.secondReleaseAmount ?? 0);
      const firstUnreleased = hold.firstReleasedAt ? 0 : firstAmount;
      const secondUnreleased = hold.secondReleasedAt ? 0 : secondAmount;

      if (hold.firstReleasedAt) {
        standardUpfrontReleased += firstAmount;
      }
      if (hold.status === EscrowHoldStatus.REFUNDED) {
        continue;
      }
      if (hold.status === EscrowHoldStatus.FROZEN) {
        standardFrozen += firstUnreleased + secondUnreleased;
        continue;
      }
      if (
        hold.status === EscrowHoldStatus.HELD ||
        hold.status === EscrowHoldStatus.PARTIALLY_RELEASED
      ) {
        standardHeld += firstUnreleased + secondUnreleased;
        if (secondUnreleased > 0) {
          if (
            hold.secondReleaseEligibleAt &&
            hold.secondReleaseEligibleAt <= now
          ) {
            standardFinalEligible += secondUnreleased;
          } else {
            standardFinalPending += secondUnreleased;
          }
        }
      }
    }

    let customHeld = 0;
    let customUpfrontReleased = 0;
    let customFinalPending = 0;
    let customFinalEligible = 0;

    for (const allocation of customAllocations) {
      const amount = Number(allocation.amount ?? 0);
      if (allocation.status === CustomOrderLedgerAllocationStatus.HELD) {
        customHeld += amount;
        if (
          allocation.allocationType ===
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION
        ) {
          customFinalPending += amount;
        }
      }
      if (
        allocation.status ===
          CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE ||
        allocation.status === CustomOrderLedgerAllocationStatus.PAID_OUT
      ) {
        if (
          allocation.allocationType ===
          CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION
        ) {
          customUpfrontReleased += amount;
        } else {
          customFinalEligible +=
            allocation.status ===
            CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE
              ? amount
              : 0;
        }
      }
    }

    const availableBrandWalletFunds = brandWalletEntries.reduce(
      (sum, entry) =>
        sum +
        (entry.direction === LedgerEntryDirection.CREDIT
          ? Number(entry.amount ?? 0)
          : -Number(entry.amount ?? 0)),
      0,
    );

    return {
      currency: 'NGN',
      totalHeldFunds: this.roundMoney(standardHeld + customHeld),
      upfrontReleasedFunds: this.roundMoney(
        standardUpfrontReleased + customUpfrontReleased,
      ),
      finalReleasePendingFunds: this.roundMoney(
        standardFinalPending + customFinalPending,
      ),
      finalReleaseEligibleFunds: this.roundMoney(
        standardFinalEligible + customFinalEligible,
      ),
      frozenFunds: this.roundMoney(standardFrozen + customDisputeFrozen),
      standardFrozenFunds: this.roundMoney(standardFrozen),
      disputeFrozenFunds: this.roundMoney(customDisputeFrozen),
      refundedFunds: this.roundMoney(
        Number(confirmedRefunds._sum.totalAmount ?? 0),
      ),
      // Matches the brand Finance balance: open-dispute holds come off.
      availableBrandWalletFunds: this.roundMoney(
        availableBrandWalletFunds - customDisputeFrozen,
      ),
      brandWalletBeforeDisputeHoldsFunds: this.roundMoney(
        availableBrandWalletFunds,
      ),
      payoutPendingFunds: this.roundMoney(
        Number(pendingPayouts._sum.amount ?? 0),
      ),
      paidOutFunds: this.roundMoney(Number(paidPayouts._sum.amount ?? 0)),
    };
  }

  async listEscrowHolds(params?: {
    status?: string;
    brandId?: string;
    take?: number;
  }) {
    const take = Math.min(params?.take ?? 100, 200);
    const [standardHolds, customHeldAllocations] = await Promise.all([
      this.prisma.escrowHold.findMany({
        where: {
          ...(params?.brandId ? { brandId: params.brandId } : {}),
          ...(params?.status
            ? { status: params.status as EscrowHoldStatus }
            : {}),
          status: params?.status
            ? (params.status as EscrowHoldStatus)
            : {
                in: [
                  EscrowHoldStatus.HELD,
                  EscrowHoldStatus.PARTIALLY_RELEASED,
                  EscrowHoldStatus.FROZEN,
                ],
              },
        },
        orderBy: { createdAt: 'desc' },
        take,
        select: {
          id: true,
          orderId: true,
          brandId: true,
          currency: true,
          totalAmount: true,
          commissionAmount: true,
          netBrandAmount: true,
          firstReleaseAmount: true,
          firstReleaseNetAmount: true,
          secondReleaseAmount: true,
          secondReleaseNetAmount: true,
          firstReleasedAt: true,
          secondReleaseEligibleAt: true,
          secondReleaseCondition: true,
          status: true,
          frozenReason: true,
          createdAt: true,
          brand: { select: { id: true, name: true } },
          order: { select: { id: true, customerName: true } },
        },
      }),
      this.prisma.customOrderLedgerAllocation.findMany({
        where: {
          allocationType:
            CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
          status: CustomOrderLedgerAllocationStatus.HELD,
          ...(params?.brandId
            ? { customOrder: { brandId: params.brandId } }
            : {}),
        },
        orderBy: { createdAt: 'desc' },
        take,
        select: {
          id: true,
          customOrderId: true,
          amount: true,
          commissionAmount: true,
          netBrandAmount: true,
          currency: true,
          createdAt: true,
          customOrder: {
            select: {
              id: true,
              sourceTitleSnapshot: true,
              buyerId: true,
              status: true,
              paymentStatus: true,
              cancelledAt: true,
              disputes: {
                where: { status: { in: [...ACTIVE_DISPUTE_STATUSES] } },
                select: { id: true },
                take: 1,
              },
              brand: { select: { id: true, name: true } },
              ledgerAllocations: {
                where: {
                  allocationType:
                    CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
                },
                orderBy: { createdAt: 'asc' },
                take: 1,
                select: {
                  amount: true,
                  commissionAmount: true,
                  netBrandAmount: true,
                  status: true,
                },
              },
            },
          },
        },
      }),
    ]);
    const buyerIds = Array.from(
      new Set(
        customHeldAllocations
          .map((allocation) => allocation.customOrder?.buyerId)
          .filter((value): value is string => Boolean(value)),
      ),
    );
    const buyers = buyerIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: buyerIds } },
          select: adminUserDisplaySelect,
        })
      : [];
    const buyersById = new Map(
      buyers.map((buyer) => {
        const display = mapAdminUserDisplay(buyer);
        return [display.id, display] as const;
      }),
    );

    const disputedOrderIds = customHeldAllocations
      .filter((allocation) => hasOpenCustomOrderDispute(allocation.customOrder))
      .map((allocation) => allocation.customOrderId);
    const frozenByOrder = await loadDisputeFrozenByOrder(
      this.prisma,
      disputedOrderIds,
    );

    const customItems = customHeldAllocations.map((allocation) => {
      const buyer = allocation.customOrder?.buyerId
        ? (buyersById.get(allocation.customOrder.buyerId) ?? null)
        : null;
      const acceptanceAllocation =
        allocation.customOrder?.ledgerAllocations?.[0] ?? null;
      const acceptanceStatus = acceptanceAllocation?.status ?? null;
      const acceptanceGrossAmount = Number(acceptanceAllocation?.amount ?? 0);
      const acceptanceCommissionAmount = Number(
        acceptanceAllocation?.commissionAmount ?? 0,
      );
      const acceptanceNetAmount = Number(
        acceptanceAllocation?.netBrandAmount ?? 0,
      );
      const isDisputed = hasOpenCustomOrderDispute(allocation.customOrder);
      // The same rule as the dispute page: money already released to the brand
      // but not yet paid out goes back to held while the dispute is open.
      const acceptanceIsFrozen =
        acceptanceStatus ===
          CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE &&
        (frozenByOrder.get(allocation.customOrderId)?.greaterThan(0) ?? false);
      const acceptanceIsReleased =
        !acceptanceIsFrozen &&
        (acceptanceStatus ===
          CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE ||
          acceptanceStatus === CustomOrderLedgerAllocationStatus.PAID_OUT);
      const acceptanceIsHeld =
        acceptanceIsFrozen ||
        acceptanceStatus === CustomOrderLedgerAllocationStatus.HELD;
      const finalGrossAmount = Number(allocation.amount ?? 0);
      const finalCommissionAmount = Number(allocation.commissionAmount ?? 0);
      const finalNetAmount = Number(allocation.netBrandAmount ?? 0);
      const releasedGrossAmount = acceptanceIsReleased
        ? acceptanceGrossAmount
        : 0;
      const releasedNetAmount = acceptanceIsReleased
        ? acceptanceNetAmount
        : 0;
      const heldGrossAmount =
        finalGrossAmount + (acceptanceIsHeld ? acceptanceGrossAmount : 0);
      const heldNetAmount =
        finalNetAmount + (acceptanceIsHeld ? acceptanceNetAmount : 0);
      const grossAmount = acceptanceGrossAmount + finalGrossAmount;
      const commissionAmount =
        acceptanceCommissionAmount + finalCommissionAmount;
      const netBrandAmount = this.roundMoney(
        releasedNetAmount + heldNetAmount,
      );

      return {
        id: allocation.id,
        holdType: 'CUSTOM_ORDER',
        referenceId: allocation.customOrderId,
        title: this.formatCustomOrderTitle(
          allocation.customOrder
            ? {
                id: allocation.customOrder.id,
                sourceTitleSnapshot:
                  allocation.customOrder.sourceTitleSnapshot,
              }
            : {
                id: allocation.customOrderId,
                sourceTitleSnapshot: null,
              },
        ),
        brand: allocation.customOrder?.brand ?? null,
        buyerName: this.formatBuyerName(buyer),
        currency: allocation.currency,
        grossAmount: this.roundMoney(grossAmount),
        commissionAmount: this.roundMoney(commissionAmount),
        netBrandAmount,
        releasedGrossAmount: this.roundMoney(releasedGrossAmount),
        releasedNetAmount: this.roundMoney(releasedNetAmount),
        heldGrossAmount: this.roundMoney(heldGrossAmount),
        heldNetAmount: this.roundMoney(heldNetAmount),
        status: isDisputed ? 'FROZEN' : 'HELD',
        nextReleaseAt: null,
        releaseCondition: 'BUYER_DELIVERY_CONFIRMED',
        frozenReason: isDisputed ? 'A dispute is open on this order.' : null,
        canManualRelease:
          !isDisputed &&
          allocation.customOrder?.paymentStatus === 'PAID' &&
          !isClosedCustomOrder(allocation.customOrder),
        createdAt: allocation.createdAt,
      };
    });

    const items = [
      ...standardHolds.map((hold) => ({
        id: hold.id,
        holdType: 'STANDARD_ORDER',
        referenceId: hold.orderId,
        title: hold.order?.id
          ? `Order #${hold.order.id.slice(0, 8).toUpperCase()}`
          : 'Standard order hold',
        brand: hold.brand,
        buyerName: hold.order?.customerName ?? 'Buyer',
        currency: hold.currency,
        grossAmount: Number(hold.totalAmount ?? 0),
        commissionAmount: Number(hold.commissionAmount ?? 0),
        netBrandAmount: Number(hold.netBrandAmount ?? 0),
        releasedGrossAmount: hold.firstReleasedAt
          ? Number(hold.firstReleaseAmount ?? 0)
          : 0,
        releasedNetAmount: hold.firstReleasedAt
          ? Number(hold.firstReleaseNetAmount ?? 0)
          : 0,
        heldGrossAmount: Number(hold.secondReleaseAmount ?? 0),
        heldNetAmount: Number(hold.secondReleaseNetAmount ?? 0),
        status: hold.status,
        nextReleaseAt: hold.secondReleaseEligibleAt,
        releaseCondition: hold.secondReleaseCondition,
        frozenReason: hold.frozenReason ?? null,
        canManualRelease:
          hold.status !== EscrowHoldStatus.RELEASED &&
          hold.status !== EscrowHoldStatus.REFUNDED &&
          Boolean(hold.orderId),
        createdAt: hold.createdAt,
      })),
      ...customItems.filter(
        (item) => !params?.status || item.status === params.status,
      ),
    ].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    return {
      items,
      total: items.length,
    };
  }

  async releaseEscrowHold(
    id: string,
    actorId: string,
    req: Request,
    params: { holdType: 'STANDARD_ORDER' | 'CUSTOM_ORDER'; note?: string },
  ) {
    const now = new Date();

    if (params.holdType === 'STANDARD_ORDER') {
      const hold = await this.prisma.escrowHold.findUnique({
        where: { id },
        select: { id: true, orderId: true, status: true },
      });
      if (!hold?.orderId) {
        throw new NotFoundException('Escrow hold not found');
      }

      return withSecurityTransaction(this.prisma, async (tx) => {
        const released =
          await this.standardOrderEscrowService.releaseFinalPortionNow(
            tx,
            hold.orderId!,
            EscrowReleaseCondition.MANUAL_ADMIN,
          );
        if (!released || released.id !== id || released.status !== 'RELEASED' || !released.secondReleasedAt) {
          throw new BadRequestException('Escrow hold could not be released');
        }
        await tx.adminAuditLog.create({
          data: {
            id: uuidv4(),
            actorUserId: actorId,
            action: AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RESOLVE,
            targetType: 'Finance',
            targetId: id,
            newState: {
              holdType: params.holdType,
              releasedAt: released.secondReleasedAt.toISOString(),
              note: params.note ?? null,
            },
            ipAddress: req.socket?.remoteAddress ?? null,
            userAgent: req.headers['user-agent'] ?? null,
          },
        });
        return released;
      });
    }

    const updated = await withSecurityTransaction(this.prisma, async (tx) => {
      if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
        await tx.$queryRaw`SELECT o."id" FROM "CustomOrder" o JOIN "CustomOrderLedgerAllocation" a ON a."customOrderId" = o."id" WHERE a."id" = ${id}::uuid FOR UPDATE OF o`;
        await tx.$queryRaw`SELECT "id" FROM "CustomOrderLedgerAllocation" WHERE "id" = ${id}::uuid FOR UPDATE`;
      }

      const allocation = await tx.customOrderLedgerAllocation.findUnique({
        where: { id },
        select: {
          id: true,
          customOrderId: true,
          allocationType: true,
          amount: true,
          commissionAmount: true,
          netBrandAmount: true,
          currency: true,
          status: true,
          customOrder: {
            select: {
              id: true,
              brandId: true,
              status: true,
              paymentStatus: true,
              paymentReference: true,
              cancelledAt: true,
              disputes: {
                where: {
                  status: {
                    in: [...ACTIVE_DISPUTE_STATUSES],
                  },
                },
                select: { id: true },
                take: 1,
              },
            },
          },
        },
      });

      if (
        !allocation ||
        allocation.allocationType !==
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION ||
        allocation.status !== CustomOrderLedgerAllocationStatus.HELD
      ) {
        throw new NotFoundException('Custom-order held allocation not found');
      }

      if (allocation.customOrder.paymentStatus !== 'PAID') {
        throw new ConflictException('CUSTOM_ORDER_PAYMENT_REQUIRED');
      }

      if (
        allocation.customOrder.cancelledAt ||
        [
          'CANCELLED',
          'REFUND_IN_PROGRESS',
          'REFUNDED',
          'REFUNDED_AND_CLOSED',
        ].includes(String(allocation.customOrder.status || '').toUpperCase())
      ) {
        throw new ConflictException(
          'Custom-order escrow cannot be released on a cancelled or refunding order',
        );
      }

      if (
        ['DISPUTED', 'DELIVERY_ISSUE_REPORTED'].includes(String(allocation.customOrder.status || '').toUpperCase()) ||
        (allocation.customOrder.disputes?.length ?? 0) > 0
      ) {
        throw new ConflictException(
          'Custom-order escrow cannot be released while an active dispute is open',
        );
      }

      await assertNoPaystackDisputeForReference(
        tx,
        allocation.customOrder.paymentReference,
      );

      if (this.brandBalance) {
        await this.brandBalance.lockBrand(tx, allocation.customOrder.brandId);
      }

      const releaseGuard = await tx.customOrderLedgerAllocation.updateMany({
        where: {
          id,
          status: CustomOrderLedgerAllocationStatus.HELD,
        },
        data: {
          status: CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE,
          eligibleAt: now,
        },
      });

      if ((releaseGuard?.count ?? 0) !== 1) {
        throw new ConflictException(
          'Custom-order held allocation was already released or modified',
        );
      }

      const released = await tx.customOrderLedgerAllocation.findUnique({
        where: { id },
      });

      if (this.brandBalance) {
        await this.brandBalance.reconcileRecoveries(
          tx,
          allocation.customOrder.brandId,
          allocation.currency,
        );
      }

      await this.ledgerService.postCustomOrderFinalRelease(tx, {
        customOrderId: allocation.customOrderId,
        brandId: allocation.customOrder.brandId,
        currency: allocation.currency,
        amount: Number(allocation.amount ?? 0),
        commissionAmount: Number(allocation.commissionAmount ?? 0),
        netBrandAmount: Number(allocation.netBrandAmount ?? 0),
      });

      await tx.customOrderTimelineEvent.create({
        data: {
          customOrderId: allocation.customOrderId,
          actorType: CustomOrderActorType.ADMIN,
          actorId,
          eventType: 'ADMIN_ESCALATED',
          payloadJson: {
            action: 'MANUAL_FINAL_ESCROW_RELEASE',
            note: params.note?.trim() || null,
          } as Prisma.InputJsonValue,
        },
      });

      return released;
    });

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RESOLVE,
      {
        targetId: id,
        newState: {
          holdType: params.holdType,
          releasedAt: now.toISOString(),
          note: params.note ?? null,
        },
      },
    );

    return updated;
  }

  async freezeEscrowHold(
    id: string,
    actorId: string,
    req: Request,
    reason: string,
  ) {
    const hold = await this.prisma.escrowHold.findUnique({
      where: { id },
      select: { id: true, orderId: true },
    });
    if (!hold?.orderId) {
      throw new NotFoundException('Escrow hold not found');
    }
    if (!reason.trim()) {
      throw new BadRequestException('Freeze reason is required');
    }

    const updated = await withSecurityTransaction(this.prisma, (tx) =>
      this.standardOrderEscrowService.freezeHold(
        tx,
        hold.orderId!,
        actorId,
        reason,
      ),
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_CLAIM,
      {
        targetId: id,
        newState: {
          status: EscrowHoldStatus.FROZEN,
          reason,
        },
      },
    );

    return updated;
  }

  async unfreezeEscrowHold(id: string, actorId: string, req: Request) {
    const hold = await this.prisma.escrowHold.findUnique({
      where: { id },
      select: { id: true, orderId: true },
    });
    if (!hold?.orderId) {
      throw new NotFoundException('Escrow hold not found');
    }

    const updated = await withSecurityTransaction(this.prisma, (tx) =>
      this.standardOrderEscrowService.unfreezeHold(tx, hold.orderId!),
    );

    await this.recordAudit(
      req,
      actorId,
      AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RELEASE,
      {
        targetId: id,
        newState: {
          status: updated?.status ?? null,
        },
      },
    );

    return updated;
  }

  private toBuyerSummary(buyer: FinanceBuyerSummary | null | undefined) {
    if (!buyer) {
      return null;
    }

    return {
      id: buyer.id,
      name: this.formatBuyerName(buyer),
      username: buyer.username,
    };
  }

  private formatBuyerName(
    buyer:
      | Pick<FinanceBuyerSummary, 'firstName' | 'lastName' | 'username'>
      | null
      | undefined,
  ) {
    if (!buyer) {
      return 'Buyer';
    }

    const fullName = [buyer.firstName, buyer.lastName]
      .map((value) => String(value || '').trim())
      .filter(Boolean)
      .join(' ');

    return fullName || String(buyer.username || 'Buyer');
  }

  private formatCustomOrderTitle(
    customOrder:
      | {
          id: string;
          sourceTitleSnapshot?: string | null;
        }
      | null
      | undefined,
  ) {
    if (!customOrder) {
      return 'Custom order';
    }

    return (
      customOrder.sourceTitleSnapshot ||
      `Custom Order #${String(customOrder.id).slice(0, 8).toUpperCase()}`
    );
  }

  private buildSystemCommissionFallbackRule(params: {
    idSuffix: string;
    name: string;
    ratePercent: number;
    isDefault: boolean;
    createdAt: string;
  }) {
    const ratePercent = this.roundMoney(
      Number(params.ratePercent) || 0,
    ).toFixed(2);
    return {
      id: `system-config-${params.idSuffix}`,
      name: params.name,
      scope: COMMISSION_RULE_SCOPE.PLATFORM,
      brandId: null,
      currency: null,
      ratePercent,
      minFeeAmount: null,
      maxFeeAmount: null,
      isDefault: params.isDefault,
      isActive: true,
      effectiveFrom: params.createdAt,
      effectiveTo: null,
      createdById: null,
      updatedById: null,
      createdAt: params.createdAt,
      updatedAt: params.createdAt,
    };
  }

  private normalizeSettlementPolicyDto(
    dto: Partial<SettlementPolicyAdminInput>,
  ): SettlementPolicyAdminInput {
    return {
      ...(dto as SettlementPolicyAdminInput),
      ...(dto.effectiveFrom !== undefined
        ? { effectiveFrom: new Date(dto.effectiveFrom) }
        : {}),
      ...(dto.effectiveTo !== undefined
        ? { effectiveTo: dto.effectiveTo ? new Date(dto.effectiveTo) : null }
        : {}),
    };
  }

  private async buildPaymentSettlementDetails(
    orders: Array<{
      id: string;
      totalAmount: Prisma.Decimal;
      currency: string;
      brand: { id: string; name: string | null } | null;
    }>,
    customOrders: Array<{
      id: string;
      brand: { id: string; name: string | null } | null;
    }>,
  ) {
    const orderIds = orders.map(order => order.id);
    const customOrderIds = customOrders.map(order => order.id);

    const [
      standardSnapshots,
      standardHolds,
      customSnapshots,
      customAllocations,
    ] = await Promise.all([
      orderIds.length
        ? this.prisma.settlementSnapshot.findMany({
            where: { orderId: { in: orderIds } },
          })
        : Promise.resolve([]),
      orderIds.length
        ? this.prisma.escrowHold.findMany({
            where: { orderId: { in: orderIds } },
          })
        : Promise.resolve([]),
      customOrderIds.length
        ? this.prisma.settlementSnapshot.findMany({
            where: { customOrderId: { in: customOrderIds } },
          })
        : Promise.resolve([]),
      customOrderIds.length
        ? this.prisma.customOrderLedgerAllocation.findMany({
            where: { customOrderId: { in: customOrderIds } },
            orderBy: { createdAt: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    const snapshotsByOrderId = new Map(
      standardSnapshots
        .filter((snapshot) => snapshot.orderId)
        .map((snapshot) => [snapshot.orderId as string, snapshot]),
    );
    const holdsByOrderId = new Map(
      standardHolds
        .filter((hold) => hold.orderId)
        .map((hold) => [hold.orderId as string, hold]),
    );

    const standardDetails = orders.map((order) => {
      const snapshot = snapshotsByOrderId.get(order.id) ?? null;
      const hold = holdsByOrderId.get(order.id) ?? null;
      const upfrontReleasedAmount = hold?.firstReleasedAt
        ? Number(hold.firstReleaseAmount ?? 0)
        : 0;
      const finalHeldAmount = hold?.secondReleasedAt
        ? 0
        : Number(
            hold?.secondReleaseAmount ?? snapshot?.finalReleaseGrossAmount ?? 0,
          );

      return {
        orderType: SettlementOrderType.STANDARD_ORDER,
        orderId: order.id,
        customOrderId: null,
        brand: order.brand,
        settlementAvailable: Boolean(snapshot || hold),
        grossAmount: Number(
          snapshot?.grossAmount ?? hold?.totalAmount ?? order.totalAmount ?? 0,
        ),
        commissionAmount: Number(
          snapshot?.commissionAmount ?? hold?.commissionAmount ?? 0,
        ),
        brandNetAmount: Number(
          snapshot?.brandNetAmount ?? hold?.netBrandAmount ?? 0,
        ),
        releaseMode: snapshot?.releaseMode ?? null,
        upfrontReleasePercent: Number(snapshot?.upfrontReleasePercent ?? 0),
        upfrontReleasedAmount,
        upfrontReleasedNetAmount: hold ? (hold.firstReleasedAt ? Number(hold.firstReleaseNetAmount) : 0) : null,
        finalHeldAmount,
        finalHeldNetAmount: hold ? (!hold.secondReleasedAt &&
          (hold.status === EscrowHoldStatus.HELD || hold.status === EscrowHoldStatus.PARTIALLY_RELEASED || hold.status === EscrowHoldStatus.FROZEN)
          ? Number(hold.secondReleaseNetAmount) : 0) : null,
        finalReleasedAmount: hold ? (hold.secondReleasedAt ? Number(hold.secondReleaseAmount) : 0) : null,
        finalReleasedNetAmount: hold ? (hold.secondReleasedAt ? Number(hold.secondReleaseNetAmount) : 0) : null,
        finalEligibleAt: hold?.secondReleaseEligibleAt ?? null,
        placementHeldAmount: null,
        snapshotId: snapshot?.id ?? null,
        settlementPolicyId: snapshot?.settlementPolicyId ?? null,
        commissionRuleId: snapshot?.commissionRuleId ?? null,
        releaseStatus: hold?.status ?? 'NO_HOLD',
      };
    });

    const snapshotsByCustomId = new Map(customSnapshots.map(snapshot => [snapshot.customOrderId, snapshot]));
    const allocationsByCustomId = new Map<string, typeof customAllocations>();
    for (const allocation of customAllocations) {
      const group = allocationsByCustomId.get(allocation.customOrderId) ?? [];
      group.push(allocation);
      allocationsByCustomId.set(allocation.customOrderId, group);
    }

    const customDetails = customOrders.map(customOrder => {
      const customOrderId = customOrder.id;
      const customSnapshot = snapshotsByCustomId.get(customOrderId) ?? null;
      const allocations = allocationsByCustomId.get(customOrderId) ?? [];
      const acceptanceAllocation =
      allocations.find(
        (allocation) =>
          allocation.allocationType ===
          CustomOrderLedgerAllocationType.BRAND_ACCEPTANCE_PORTION,
      ) ?? null;
    const finalAllocation =
      allocations.find(
        (allocation) =>
          allocation.allocationType ===
          CustomOrderLedgerAllocationType.FINAL_COMPLETION_PORTION,
      ) ?? null;
    const placementAllocation = allocations.find(allocation =>
      allocation.allocationType === CustomOrderLedgerAllocationType.PLACEMENT_CAPTURE) ?? null;
    const tranches = [acceptanceAllocation, finalAllocation].filter(
      (allocation): allocation is NonNullable<typeof allocation> => allocation !== null,
    );
    const fallbackAllocations = tranches.length ? tranches : placementAllocation ? [placementAllocation] : [];
    const released = (allocation: typeof finalAllocation) => allocation &&
      (allocation.status === CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE ||
       allocation.status === CustomOrderLedgerAllocationStatus.PAID_OUT);

      return {
        orderType: SettlementOrderType.CUSTOM_ORDER,
        orderId: null,
        customOrderId,
        brand: customOrder.brand,
        settlementAvailable: Boolean(customSnapshot || allocations.length),
        grossAmount: Number(
          customSnapshot?.grossAmount ??
            fallbackAllocations.reduce(
              (sum, allocation) => sum + Number(allocation.amount ?? 0),
              0,
            ),
        ),
        commissionAmount: Number(
          customSnapshot?.commissionAmount ??
            fallbackAllocations.reduce(
              (sum, allocation) =>
                sum + Number(allocation.commissionAmount ?? 0),
              0,
            ),
        ),
        brandNetAmount: Number(
          customSnapshot?.brandNetAmount ??
            fallbackAllocations.reduce(
              (sum, allocation) => sum + Number(allocation.netBrandAmount ?? 0),
              0,
            ),
        ),
        releaseMode: customSnapshot?.releaseMode ?? null,
        upfrontReleasePercent: Number(
          customSnapshot?.upfrontReleasePercent ?? 0,
        ),
        upfrontReleasedAmount:
          acceptanceAllocation &&
          (acceptanceAllocation.status ===
            CustomOrderLedgerAllocationStatus.PAYOUT_ELIGIBLE ||
            acceptanceAllocation.status ===
              CustomOrderLedgerAllocationStatus.PAID_OUT)
            ? Number(acceptanceAllocation.amount ?? 0)
            : 0,
        upfrontReleasedNetAmount: acceptanceAllocation
          ? (released(acceptanceAllocation) ? Number(acceptanceAllocation.netBrandAmount ?? 0) : 0)
          : null,
        finalHeldAmount:
          finalAllocation?.status === CustomOrderLedgerAllocationStatus.HELD
            ? Number(finalAllocation.amount ?? 0)
            : 0,
        finalHeldNetAmount: finalAllocation
          ? (finalAllocation.status === CustomOrderLedgerAllocationStatus.HELD ? Number(finalAllocation.netBrandAmount ?? 0) : 0)
          : null,
        finalReleasedAmount: finalAllocation
          ? (released(finalAllocation) ? Number(finalAllocation.amount ?? 0) : 0)
          : null,
        finalReleasedNetAmount: finalAllocation
          ? (released(finalAllocation) ? Number(finalAllocation.netBrandAmount ?? 0) : 0)
          : null,
        finalEligibleAt: finalAllocation?.eligibleAt ?? null,
        placementHeldAmount: placementAllocation
          ? (placementAllocation.status === CustomOrderLedgerAllocationStatus.HELD ? Number(placementAllocation.amount ?? 0) : 0)
          : null,
        snapshotId: customSnapshot?.id ?? null,
        settlementPolicyId: customSnapshot?.settlementPolicyId ?? null,
        commissionRuleId: customSnapshot?.commissionRuleId ?? null,
        releaseStatus: finalAllocation?.status ??
          (placementAllocation?.status === CustomOrderLedgerAllocationStatus.HELD ? 'PLACEMENT_HELD' :
            placementAllocation ? placementAllocation.status : 'NO_ALLOCATION'),
      };
    });
    return [...standardDetails, ...customDetails];
  }

  private async recordAudit(
    req: Request,
    actorId: string,
    action: AdminAuditAction,
    params: {
      targetId: string;
      targetType?: string;
      previousState?: unknown;
      newState?: unknown;
    },
  ) {
    await withSecurityWrite(this.prisma, async (tx) => (tx as any).adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: actorId,
        action,
        targetType: params.targetType ?? 'Finance',
        targetId: params.targetId,
        previousState: params.previousState ?? null,
        newState: params.newState ?? null,
        ipAddress: req.socket?.remoteAddress ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      },
    }));
  }

  async getWebhookReceiptHealth() {
    if (!this.paymentService) {
      throw new ConflictException('Payment service unavailable');
    }
    return this.paymentService.getWebhookReceiptHealth();
  }

  async getCheckoutStockBalance() {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`SET LOCAL statement_timeout = '10s'`;
        return readCheckoutStockBalance(tx);
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        timeout: 15_000,
        maxWait: 5_000,
      },
    );
  }

  async redriveWebhookReceipt(receiptId: string, actorId: string, req: Request) {
    if (!this.paymentService) {
      throw new ConflictException('Payment service unavailable');
    }
    const result = await this.paymentService.redriveWebhookReceipt(receiptId, actorId);
    if (!result.redriven) {
      throw new ConflictException('Webhook receipt is not awaiting review');
    }
    await this.recordAudit(req, actorId, AdminAuditAction.ADMIN_FINANCE_RECONCILIATION_RESOLVE, {
      targetId: receiptId,
      targetType: 'PaymentWebhookReceipt',
      previousState: { reviewRequired: true },
      newState: { redriven: true },
    });
    return result;
  }

  async listLateCaptureRecoveries(params?: {
    status?: string;
    gateway?: string;
    q?: string;
    take?: number;
  }) {
    if (!this.lateCaptureRecovery) {
      throw new ConflictException('Late-capture recovery service unavailable');
    }
    return this.lateCaptureRecovery.listRecoveries(params);
  }

  async getLateCaptureRecovery(idOrReference: string) {
    if (!this.lateCaptureRecovery) {
      throw new ConflictException('Late-capture recovery service unavailable');
    }
    return this.lateCaptureRecovery.getRecovery(idOrReference);
  }

  async refundLateCaptureRecovery(
    idOrReference: string,
    actorId: string,
    req: Request,
    dto?: { reason?: string; expectedReference?: string },
  ) {
    if (!this.lateCaptureRecovery) {
      throw new ConflictException('Late-capture recovery service unavailable');
    }
    return this.lateCaptureRecovery.initiateRefund(
      idOrReference,
      actorId,
      req,
      dto,
    );
  }

  async pollLateCaptureRecoveryRefund(
    idOrReference: string,
    actorId: string,
    req: Request,
  ) {
    if (!this.lateCaptureRecovery) {
      throw new ConflictException('Late-capture recovery service unavailable');
    }
    return this.lateCaptureRecovery.pollRefund(idOrReference, actorId, req);
  }

  async reconcileLateCaptureRecoveryToPaid(
    idOrReference: string,
    actorId: string,
    req: Request,
    dto?: { note?: string; expectedReference?: string },
  ) {
    if (!this.paymentService) {
      throw new ConflictException(
        'Payment reconciliation execution service unavailable',
      );
    }
    return this.paymentService.reconcileLateCaptureToPaid(
      idOrReference,
      actorId,
      {
        note: dto?.note,
        expectedReference: dto?.expectedReference,
        ipAddress: req.socket?.remoteAddress ?? null,
        userAgent: req.headers['user-agent'] ?? null,
      },
    );
  }

  private roundMoney(value: number) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }
}
