import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  Role,
  SettlementFinalReleaseTrigger,
  SettlementOrderType,
  SettlementPolicyScope,
  SettlementReleaseMode,
} from '@prisma/client';
import { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { ADMIN_PERMISSIONS } from '../constants/permissions';
import { RequirePermissions } from '../decorators/require-permissions.decorator';
import { AdminPermissionGuard } from '../guards/admin-permission.guard';
import { AdminFinanceService } from './admin-finance.service';

type CommissionRuleScope = 'PLATFORM' | 'BRAND';

type ReconciliationScope = 'PAYMENTS' | 'PAYOUTS' | 'LEDGER_INTEGRITY';

type ReconciliationRunStatus = 'RUNNING' | 'COMPLETED' | 'FAILED';

type ReconciliationItemStatus =
  | 'MATCHED'
  | 'DISCREPANCY'
  | 'UNMATCHED_INTERNAL'
  | 'RESOLVED';

type FinancialDocumentType =
  | 'BUYER_RECEIPT'
  | 'BRAND_SETTLEMENT_STATEMENT'
  | 'PLATFORM_COMMISSION_INVOICE'
  | 'CREDIT_NOTE';

type SettlementPolicyDto = {
  orderType: SettlementOrderType;
  scope?: SettlementPolicyScope;
  brandId?: string | null;
  currency?: string | null;
  releaseMode?: SettlementReleaseMode;
  upfrontReleaseEnabled?: boolean;
  upfrontReleasePercent?: number;
  settlementDelayHours?: number;
  autoReleaseDays?: number;
  finalReleaseTrigger?: SettlementFinalReleaseTrigger;
  isDefault?: boolean;
  isActive?: boolean;
  effectiveFrom?: string;
  effectiveTo?: string | null;
};

@Controller('admin/finance')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
@Throttle({ default: { limit: 60, ttl: 60000 } })
export class AdminFinanceController {
  constructor(private readonly financeService: AdminFinanceService) {}

  @Get('overview')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  getOverview() {
    return this.financeService.getOverview();
  }

  @Post('settlement-repair/custom-orders')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  repairCustomOrderSettlements(
    @Body() dto: { limit?: number },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.repairCustomOrderSettlements(
      actorId,
      req,
      dto?.limit,
    );
  }

  @Get('payments')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  listPayments(
    @Query('status') status?: string,
    @Query('gateway') gateway?: string,
    @Query('subjectType') subjectType?: string,
    @Query('q') q?: string,
    @Query('brandId') brandId?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listPaymentAttempts({
      status,
      gateway,
      subjectType,
      q,
      brandId,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Get('payments/:reference')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getPayment(@Param('reference') reference: string) {
    return this.financeService.getPaymentAttempt(reference);
  }

  @Get('payments/:reference/timeline')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getPaymentTimeline(@Param('reference') reference: string) {
    return this.financeService.getPaymentAttemptTimeline(reference);
  }

  @Get('transactions')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  listTransactions(
    @Query('type') type?: string,
    @Query('referenceType') referenceType?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listTransactionsDetailed({
      type,
      referenceType,
      dateFrom,
      dateTo,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Get('escrow-holds')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  listEscrowHolds(
    @Query('status') status?: string,
    @Query('brandId') brandId?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listEscrowHolds({
      status,
      brandId,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Post('escrow-holds/:id/release')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  releaseEscrowHold(
    @Param('id') id: string,
    @Body() dto: { holdType: 'STANDARD_ORDER' | 'CUSTOM_ORDER'; note?: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.releaseEscrowHold(id, actorId, req, dto);
  }

  @Post('escrow-holds/:id/freeze')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  freezeEscrowHold(
    @Param('id') id: string,
    @Body() dto: { reason: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.freezeEscrowHold(id, actorId, req, dto.reason);
  }

  @Post('escrow-holds/:id/unfreeze')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  unfreezeEscrowHold(@Param('id') id: string, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.unfreezeEscrowHold(id, actorId, req);
  }

  @Get('settlement-policies')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listSettlementPolicies(
    @Query('orderType') orderType?: SettlementOrderType,
    @Query('scope') scope?: SettlementPolicyScope,
    @Query('brandId') brandId?: string,
    @Query('currency') currency?: string,
    @Query('isActive') isActive?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listSettlementPolicies({
      orderType,
      scope,
      brandId: brandId === '' ? null : brandId,
      currency: currency === '' ? null : currency,
      isActive:
        isActive === undefined
          ? undefined
          : String(isActive).toLowerCase() === 'true',
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Post('settlement-policies/preview')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  previewSettlementPolicy(
    @Body()
    dto: {
      orderType: SettlementOrderType;
      brandId: string;
      currency: string;
      amount: number;
      effectiveAt?: string;
    },
  ) {
    return this.financeService.previewSettlementPolicy(dto);
  }

  @Get('settlement-policies/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getSettlementPolicy(@Param('id') id: string) {
    return this.financeService.getSettlementPolicy(id);
  }

  @Post('settlement-policies')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  createSettlementPolicy(
    @Body() dto: SettlementPolicyDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.createSettlementPolicy(actorId, req, dto);
  }

  @Patch('settlement-policies/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  updateSettlementPolicy(
    @Param('id') id: string,
    @Body() dto: Partial<SettlementPolicyDto>,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.updateSettlementPolicy(id, actorId, req, dto);
  }

  @Post('settlement-policies/:id/deactivate')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  deactivateSettlementPolicy(@Param('id') id: string, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.deactivateSettlementPolicy(id, actorId, req);
  }

  @Post('settlement-policies/:id/activate')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  activateSettlementPolicy(@Param('id') id: string, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.activateSettlementPolicy(id, actorId, req);
  }

  @Get('commission-rules')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listCommissionRules() {
    return this.financeService.listCommissionRules();
  }

  @Post('commission-rules')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  createCommissionRule(
    @Body()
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
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.createCommissionRule(actorId, req, dto);
  }

  @Patch('commission-rules/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  updateCommissionRule(
    @Param('id') id: string,
    @Body()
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
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.updateCommissionRule(id, actorId, req, dto);
  }

  @Post('reconciliation-runs')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  createReconciliationRun(
    @Body() dto: { scope: ReconciliationScope },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.createReconciliationRun(actorId, req, dto);
  }

  @Get('reconciliation-runs')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listReconciliationRuns(
    @Query('scope') scope?: ReconciliationScope,
    @Query('status') status?: ReconciliationRunStatus,
    @Query('take') take?: string,
  ) {
    return this.financeService.listReconciliationRuns({
      scope,
      status,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Get('reconciliation-items')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listReconciliationItems(
    @Query('runId') runId?: string,
    @Query('status') status?: ReconciliationItemStatus,
    @Query('take') take?: string,
  ) {
    return this.financeService.listReconciliationItems({
      runId,
      status,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Post('reconciliation-items/:id/claim')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  claimReconciliationItem(@Param('id') id: string, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    const actorRole = (req as any).user.role as Role;
    return this.financeService.claimReconciliationItem(
      id,
      actorId,
      actorRole,
      req,
    );
  }

  @Post('reconciliation-items/:id/release')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  releaseReconciliationItem(
    @Param('id') id: string,
    @Body() dto: { reason?: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    const actorRole = (req as any).user.role as Role;
    return this.financeService.releaseReconciliationItem(
      id,
      actorId,
      actorRole,
      req,
      dto.reason,
    );
  }

  @Post('reconciliation-items/:id/resolve')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  resolveReconciliationItem(
    @Param('id') id: string,
    @Body() dto: { note: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    const actorRole = (req as any).user.role as Role;
    return this.financeService.resolveReconciliationItem(
      id,
      actorId,
      actorRole,
      req,
      dto.note,
    );
  }

  @Get('documents')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listDocuments(
    @Query('type') type?: FinancialDocumentType,
    @Query('payoutId') payoutId?: string,
    @Query('paymentAttemptId') paymentAttemptId?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listDocuments({
      type,
      payoutId,
      paymentAttemptId,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Get('documents/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getDocument(@Param('id') id: string) {
    return this.financeService.getDocument(id);
  }

  @Get('late-captures')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  listLateCaptures(
    @Query('status') status?: string,
    @Query('gateway') gateway?: string,
    @Query('q') q?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listLateCaptureRecoveries({
      status,
      gateway,
      q,
      take: take ? parseInt(take, 10) : undefined,
    });
  }

  @Get('late-captures/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getLateCapture(@Param('id') id: string) {
    return this.financeService.getLateCaptureRecovery(id);
  }

  @Post('late-captures/:id/refund')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  refundLateCapture(
    @Param('id') id: string,
    @Body() dto: { reason?: string; expectedReference?: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.refundLateCaptureRecovery(id, actorId, req, dto);
  }

  @Post('late-captures/:id/poll-refund')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  pollLateCaptureRefund(@Param('id') id: string, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.pollLateCaptureRecoveryRefund(id, actorId, req);
  }

  @Post('late-captures/:id/reconcile')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reconcileLateCapture(
    @Param('id') id: string,
    @Body() dto: { note?: string; expectedReference?: string },
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.reconcileLateCaptureRecoveryToPaid(
      id,
      actorId,
      req,
      dto,
    );
  }
}
