import { StandardDeliveryPilotIssueDto, StandardDeliveryPilotScopeDto } from 'src/payment/standard-delivery-pilot.dto';
import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  FinancialDocumentType,
  ReconciliationItemStatus,
  ReconciliationRunStatus,
  ReconciliationScope,
  Role,
  SettlementOrderType,
  SettlementPolicyScope,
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
import {
  SettlementPolicyDto,
  UpdateSettlementPolicyDto,
} from './settlement-policy.dto';
import {
  CreateCommissionRuleDto,
  UpdateCommissionRuleDto,
} from './commission-rule.dto';
import {
  AdditionalCaptureReconcileDto,
  AdminOptionalReasonDto,
  AdminRequiredNoteDto,
  AdminRequiredReasonDto,
  EscrowReleaseDto,
  LateCaptureReconcileDto,
  LegacyBuyerFeeReconcileDto,
  LateCaptureRefundDto,
  ReconciliationRunDto,
  SettlementPreviewDto,
  SettlementRepairDto,
} from '../admin-request-input.dto';
import { queryLimit } from '../../common/utils/query-pagination';
import { OptionalEnumPipe } from '../../common/pipes/optional-enum.pipe';

@Controller('admin/finance')
@UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
@Roles(Role.SuperAdmin, Role.Admin)
@Throttle({ default: { limit: 60, ttl: 60000 } })
export class AdminFinanceController {
  constructor(private readonly financeService: AdminFinanceService) {}

  @Get('standard-delivery-pilot/capability')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Header('Cache-Control', 'no-store')
  standardDeliveryPilotCapability() {
    return this.financeService.getStandardDeliveryPilotCapability();
  }

  @Get('standard-delivery-pilot')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  previewStandardDeliveryPilot(@Req() req: Request, @Query() dto: StandardDeliveryPilotScopeDto) {
    return this.financeService.previewStandardDeliveryPilot((req as any).user.id, dto);
  }

  @Post('standard-delivery-pilot')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  issueStandardDeliveryPilot(@Req() req: Request, @Body() dto: StandardDeliveryPilotIssueDto) {
    return this.financeService.issueStandardDeliveryPilot((req as any).user.id, dto);
  }

  @Post('standard-delivery-pilot/:id/revoke')
  @Roles(Role.SuperAdmin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  revokeStandardDeliveryPilot(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    return this.financeService.revokeStandardDeliveryPilot((req as any).user.id, id);
  }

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
    @Body() dto: SettlementRepairDto,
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
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
    });
  }

  @Get('payments/:reference')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getPayment(@Param('reference') reference: string) {
    return this.financeService.getPaymentAttempt(reference);
  }

  @Get('payments/:reference/buyer-fee-review')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  previewLegacyBuyerFeeReconciliation(@Param('reference') reference: string) {
    return this.financeService.previewLegacyBuyerFeeReconciliation(reference);
  }

  @Post('payments/:reference/buyer-fee-reconcile')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  reconcileLegacyBuyerFee(@Param('reference') reference: string, @Body() dto: LegacyBuyerFeeReconcileDto, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.reconcileLegacyBuyerFee(reference, actorId, req, dto);
  }

  @Post('payments/:reference/released-buyer-fee-review')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  fileReleasedBuyerFeeReview(@Param('reference') reference: string, @Body() dto: LegacyBuyerFeeReconcileDto, @Req() req: Request) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.fileReleasedBuyerFeeReview(reference, actorId, req, dto);
  }

  @Get('payments/:reference/provider-fee-evidence')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  getProviderFeeEvidence(@Param('reference') reference: string) {
    return this.financeService.getProviderFeeEvidence(reference);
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
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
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
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
    });
  }

  @Post('escrow-holds/:id/release')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  releaseEscrowHold(
    @Param('id') id: string,
    @Body() dto: EscrowReleaseDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.releaseEscrowHold(id, actorId, req, dto);
  }

  @Post('escrow-holds/:id/freeze')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  freezeEscrowHold(
    @Param('id') id: string,
    @Body() dto: AdminRequiredReasonDto,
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
    @Query('orderType', new OptionalEnumPipe(SettlementOrderType))
    orderType?: SettlementOrderType,
    @Query('scope', new OptionalEnumPipe(SettlementPolicyScope))
    scope?: SettlementPolicyScope,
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
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
    });
  }

  @Post('settlement-policies/preview')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  previewSettlementPolicy(@Body() dto: SettlementPreviewDto) {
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
    @Body() dto: UpdateSettlementPolicyDto,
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
    @Body() dto: CreateCommissionRuleDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.createCommissionRule(actorId, req, dto);
  }

  @Patch('commission-rules/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  updateCommissionRule(
    @Param('id') id: string,
    @Body() dto: UpdateCommissionRuleDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.updateCommissionRule(id, actorId, req, dto);
  }

  @Post('reconciliation-runs')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  createReconciliationRun(
    @Body() dto: ReconciliationRunDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.createReconciliationRun(actorId, req, dto);
  }

  @Get('reconciliation-runs')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listReconciliationRuns(
    @Query('scope', new OptionalEnumPipe(ReconciliationScope))
    scope?: ReconciliationScope,
    @Query('status', new OptionalEnumPipe(ReconciliationRunStatus))
    status?: ReconciliationRunStatus,
    @Query('take') take?: string,
    @Query('cursor') cursor?: string,
    @Query('paged') paged?: string,
  ) {
    return this.financeService.listReconciliationRuns({
      scope,
      status,
      take: take ? queryLimit(take, { max: 100, name: 'take' }) : undefined,
      cursor: cursor ? String(cursor).slice(0, 300) : undefined,
      paged: paged === 'true' || paged === '1',
    });
  }

  @Get('reconciliation-runs/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getReconciliationRun(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.financeService.getReconciliationRun(id);
  }

  @Post('reconciliation-runs/:id/resume')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  resumeReconciliationRun(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.resumeReconciliationRun(id, actorId, req);
  }

  @Get('reconciliation-items')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  listReconciliationItems(
    @Query('runId') runId?: string,
    @Query('status', new OptionalEnumPipe(ReconciliationItemStatus))
    status?: ReconciliationItemStatus,
    @Query('take') take?: string,
    @Query('cursor') cursor?: string,
    @Query('paged') paged?: string,
  ) {
    return this.financeService.listReconciliationItems({
      runId,
      status,
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
      cursor: cursor ? String(cursor).slice(0, 300) : undefined,
      paged: paged === 'true' || paged === '1',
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
    @Body() dto: AdminOptionalReasonDto,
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
    @Body() dto: AdminRequiredNoteDto,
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
    @Query('type', new OptionalEnumPipe(FinancialDocumentType))
    type?: FinancialDocumentType,
    @Query('payoutId') payoutId?: string,
    @Query('paymentAttemptId') paymentAttemptId?: string,
    @Query('take') take?: string,
  ) {
    return this.financeService.listDocuments({
      type,
      payoutId,
      paymentAttemptId,
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
    });
  }

  @Get('documents/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getDocument(@Param('id') id: string) {
    return this.financeService.getDocument(id);
  }

  @Get('webhook-receipts/health')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  getWebhookReceiptHealth() {
    return this.financeService.getWebhookReceiptHealth();
  }

  @Get('checkout-stock-balance')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  getCheckoutStockBalance() {
    return this.financeService.getCheckoutStockBalance();
  }

  @Post('webhook-receipts/:id/redrive')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  redriveWebhookReceipt(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.redriveWebhookReceipt(id, actorId, req);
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
      take: take ? queryLimit(take, { max: 200, name: 'take' }) : undefined,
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
    @Body() dto: LateCaptureRefundDto,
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

  @Get('additional-captures')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  @Throttle({ default: { limit: 40, ttl: 60000 } })
  listAdditionalCaptures(
    @Query('status') status?: string,
    @Query('take') take?: string,
    @Query('cursor') cursor?: string,
  ) {
    return this.financeService.listAdditionalCaptures({
      status,
      take: take ? queryLimit(take, { max: 100, name: 'take' }) : undefined,
      cursor: cursor ? String(cursor).slice(0, 300) : undefined,
    });
  }

  @Get('additional-captures/:id')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_READ)
  getAdditionalCapture(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.financeService.getAdditionalCapture(id);
  }

  @Post('additional-captures/:id/refund')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  refundAdditionalCapture(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: LateCaptureRefundDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.refundAdditionalCapture(id, actorId, req, dto);
  }

  @Post('additional-captures/:id/poll-refund')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  pollAdditionalCaptureRefund(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.pollAdditionalCaptureRefund(id, actorId);
  }

  @Post('additional-captures/:id/resubmit')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  resubmitAdditionalCaptureRefund(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.resubmitAdditionalCaptureRefund(id, actorId, req);
  }

  @Post('additional-captures/:id/reconcile')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reconcileAdditionalCaptureRefund(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdditionalCaptureReconcileDto,
    @Req() req: Request,
  ) {
    const actorId = (req as any).user.id ?? (req as any).user.sub;
    return this.financeService.reconcileAdditionalCaptureRefund(
      id,
      dto.providerRefundId,
      actorId,
      req,
    );
  }

  @Post('late-captures/:id/reconcile')
  @RequirePermissions(ADMIN_PERMISSIONS.PAYOUTS_PROCESS)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  reconcileLateCapture(
    @Param('id') id: string,
    @Body() dto: LateCaptureReconcileDto,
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
