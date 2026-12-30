import {
  BadRequestException,
  Controller,
  Post,
  Body,
  Delete,
  Get,
  Header,
  GoneException,
  Param,
  Query,
  UseGuards,
  Req,
  UseInterceptors,
  ValidationPipe,
  Logger,
  Patch,
  ParseUUIDPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { JwtAuthGuard } from 'src/auth/guard/jwt-auth.guard';
import { RolesGuard } from 'src/auth/guard/role.guard';
import { Roles } from 'src/auth/decorator/roles.decorator';
import { Role } from '@prisma/client';
import { IdempotencyInterceptor } from 'src/common/interceptors/idempotency.interceptor';
import { PaymentService } from './payment.service';
import { FxRateService } from './fx-rate.service';
import {
  FxQuoteQueryDto,
  FxDisplayQueryDto,
  PaymentClientCheckoutPolicy,
  InitializeUnifiedCheckoutDto,
  ValidatePaymentCardDto,
  SavedPaymentCardSummary,
  SavedPaymentMethodMutationResult,
  ReconcileStalePaymentsDto,
  SimulatePaymentAttemptDto,
  UnifiedCheckoutQuoteDto,
  StandardDeliveryAddressDto,
  VerifyPaymentDto,
} from './payment.types';
import { Request } from 'express';
import { PaymentRuntimeHealthService } from './payment-runtime-health.service';
import { ADMIN_PERMISSIONS } from 'src/admin/constants/permissions';
import { RequirePermissions } from 'src/admin/decorators/require-permissions.decorator';
import { AdminPermissionGuard } from 'src/admin/guards/admin-permission.guard';
import { RecordSavedCardDto } from './dto/record-saved-card.dto';
import { SavedCardNicknameDto } from '../subscriptions/subscription-checkout.dto';

@Controller('payment')
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(
    private readonly paymentService: PaymentService,
    private readonly fxRateService: FxRateService,
    private readonly paymentRuntimeHealthService: PaymentRuntimeHealthService,
  ) {}

  private readIdempotencyHeader(req: Request): string | null {
    const candidates = [
      req.headers['idempotency-key'],
      req.headers['x-idempotency-key'],
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const value = candidate.trim();
        if (value) return value;
      }
      if (Array.isArray(candidate) && candidate.length > 0) {
        const value = String(candidate[0] ?? '').trim();
        if (value) return value;
      }
    }

    return null;
  }

  private readCorrelationHeader(req: Request): string | null {
    const candidates: Array<unknown> = [
      req.headers['x-correlation-id'],
      req.headers['x-request-id'],
      (req as any).requestId,
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string') {
        const value = candidate.trim();
        if (value) return value;
      }
      if (Array.isArray(candidate) && candidate.length > 0) {
        const value = String(candidate[0] ?? '').trim();
        if (value) return value;
      }
    }

    return null;
  }

  private assertUnifiedIdempotencyKey(
    req: Request,
    bodyKey: string | null | undefined,
  ): void {
    const headerKey = this.readIdempotencyHeader(req);
    const normalizedBodyKey = String(bodyKey ?? '').trim();

    if (!headerKey || !normalizedBodyKey) {
      throw new BadRequestException(
        'Idempotency-Key header and body idempotencyKey are required for unified checkout initialization.',
      );
    }

    if (headerKey !== normalizedBodyKey) {
      throw new BadRequestException(
        'Idempotency-Key header must match body idempotencyKey for unified checkout initialization.',
      );
    }
  }

  @IsPublic()
  @Get('fx/quote')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getFxQuote(@Query() query: FxQuoteQueryDto) {
    const result = await this.fxRateService.getQuotePreview({
      from: query.from,
      to: query.to,
      amount: Number(query.amount ?? '1'),
    });
    return result;
  }

  @Get('fx/display')
  @IsPublic()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getFxDisplay(@Query() query: FxDisplayQueryDto) {
    return this.fxRateService.getDisplayRates(query);
  }

  @Post('quote-unified')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async quoteUnified(@Body() dto: UnifiedCheckoutQuoteDto, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.quoteUnifiedCheckout(userId, dto.shippingState, dto.standardDeliverySelection, dto.customQueueDisclosureVersion, dto.customQueueDisclosureDestination);
  }

  @Post('standard-delivery-options')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async standardDeliveryOptions(@Body() dto: StandardDeliveryAddressDto, @Req() req: Request) {
    const buyerId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.standardDeliveryOptions(buyerId, dto);
  }

  @Post('initialize-unified')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  @UseInterceptors(IdempotencyInterceptor)
  async initializeUnified(
    @Body() dto: InitializeUnifiedCheckoutDto,
    @Req() req: Request,
  ) {
    this.assertUnifiedIdempotencyKey(req, dto.idempotencyKey);
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.initializeUnifiedCheckout(
      dto,
      userId,
      this.readCorrelationHeader(req),
      {
        ipAddress: req.ip ?? req.socket?.remoteAddress ?? null,
        userAgent: String(req.headers['user-agent'] ?? ''),
        locale: String(req.headers['accept-language'] ?? ''),
        appVersion: String(
          req.headers['x-client-version'] ?? req.headers['x-app-version'] ?? '',
        ),
      },
    );
  }

  @Get('attempts')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async listAttempts(@Query('cursor') cursor: string | undefined, @Query('limit') limit: string | undefined, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.listBuyerPaymentHistory(userId, cursor, limit);
  }

  @Get('attempts/:reference/status')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getBuyerPaymentStatus(@Param('reference') reference: string, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.getBuyerPaymentHistoryItem(userId, reference);
  }

  @Get('attempts/:reference/standard-delivery-recovery-proposal')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  getStandardDeliveryRecoveryProposal(@Param('reference') reference: string, @Req() req: Request) {
    return this.paymentService.getStandardDeliveryRecoveryProposal(reference, (req as any).user?.id ?? (req as any).user?.sub);
  }

  @Post('attempts/:reference/standard-delivery-recovery-decision')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Header('Cache-Control', 'no-store')
  decideStandardDeliveryRecovery(@Param('reference') reference: string, @Req() req: Request, @Body() body: unknown) {
    const input = (body ?? {}) as Record<string, unknown>;
    if (Object.keys(input).length !== 2 || typeof input.proposalId !== 'string' || !/^[0-9a-f]{64}$/.test(input.proposalId) ||
        (input.choice !== 'ACCEPT_UPDATED_TERMS' && input.choice !== 'REFUND_REVIEW'))
      throw new BadRequestException('An exact recovery proposal and explicit choice are required.');
    return this.paymentService.decideStandardDeliveryRecovery(reference, (req as any).user?.id ?? (req as any).user?.sub,
      input.proposalId, input.choice);
  }

  @Get('attempts/:reference/recovery-quote')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  async getReleasedBuyerCaptureQuote(@Param('reference') reference: string, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.quoteReleasedBuyerCapture(reference, userId);
  }

  @Post('attempts/:reference/recovery-decision')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async decideReleasedBuyerCapture(@Param('reference') reference: string, @Req() req: Request, @Body() body: unknown) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    const input = (body ?? {}) as Record<string, unknown>;
    if (typeof input.quoteId !== 'string' || !/^[0-9a-f]{64}$/.test(input.quoteId) ||
        (input.decision !== 'FULFILL' && input.decision !== 'REFUND_REVIEW'))
      throw new BadRequestException('An exact recovery quote and explicit decision are required.');
    return this.paymentService.decideReleasedBuyerCapture(reference, userId, input.quoteId, input.decision);
  }

  @Get('attempts/:reference')
  @UseGuards(JwtAuthGuard)
  async getAttempt(@Param('reference') reference: string, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.getPaymentAttemptByReference(reference, userId);
  }

  @Get('attempts/by-order/:orderId')
  @UseGuards(JwtAuthGuard)
  async getAttemptByOrderId(
    @Param('orderId') orderId: string,
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.getPaymentAttemptByOrderId(orderId, userId);
  }

  @Get('saved-cards')
  @UseGuards(JwtAuthGuard)
  async listSavedCards(
    @Req() req: Request,
  ): Promise<SavedPaymentCardSummary[]> {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.listSavedPaymentCards(userId);
  }

  @Post('saved-cards/record')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async recordSavedCard(
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    dto: RecordSavedCardDto,
    @Req() req: Request,
  ): Promise<SavedPaymentCardSummary[]> {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.recordSavedPaymentCard(userId, dto);
  }

  @Delete('saved-cards/:savedCardId')
  @UseGuards(JwtAuthGuard)
  async removeSavedCard(
    @Param('savedCardId') savedCardId: string,
    @Req() req: Request,
  ): Promise<SavedPaymentMethodMutationResult> {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.removeSavedPaymentCard(savedCardId, userId);
  }

  @Patch('saved-cards/:savedCardId')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  renameSavedCard(
    @Param('savedCardId', new ParseUUIDPipe()) savedCardId: string,
    @Body(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))
    dto: SavedCardNicknameDto,
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.renameSavedPaymentCard(
      userId,
      savedCardId,
      dto.nickname,
    );
  }

  @Post('saved-cards/:savedCardId/default')
  @UseGuards(JwtAuthGuard)
  async setDefaultSavedCard(
    @Param('savedCardId') savedCardId: string,
    @Req() req: Request,
  ): Promise<SavedPaymentMethodMutationResult> {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.setDefaultSavedPaymentCard(savedCardId, userId);
  }

  @Post('cards/validate')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  @UseInterceptors(IdempotencyInterceptor)
  async validateCard(@Body() dto: ValidatePaymentCardDto, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.validatePaymentCardSelection(dto, userId);
  }

  @Get('cards/validate/:sessionId')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async getCardValidationSession(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.getPaymentCardValidationSession(
      sessionId,
      userId,
    );
  }

  @Get('policy')
  @UseGuards(JwtAuthGuard)
  async getCheckoutPolicy(
    @Req() req: Request,
  ): Promise<PaymentClientCheckoutPolicy> {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.getClientCheckoutPolicy(userId);
  }

  @Post('verify')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async verify(@Body() dto: VerifyPaymentDto, @Req() req: Request) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.verifyPayment(dto, userId);
  }

  @Post('mock/:reference/simulate')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
  @Roles(Role.SuperAdmin, Role.Admin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYMENTS_SIMULATE)
  async simulate(
    @Param('reference') reference: string,
    @Body() dto: SimulatePaymentAttemptDto,
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.simulatePaymentAttempt(reference, dto, userId);
  }

  @Get('ops/runtime-health')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
  @Roles(Role.SuperAdmin, Role.Admin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYMENTS_RUNTIME_READ)
  async runtimeHealth() {
    return this.paymentRuntimeHealthService.getRuntimeHealth();
  }

  @Post('reconcile/stale')
  @UseGuards(JwtAuthGuard, RolesGuard, AdminPermissionGuard)
  @Roles(Role.SuperAdmin, Role.Admin)
  @RequirePermissions(ADMIN_PERMISSIONS.PAYMENTS_SIMULATE)
  @Throttle({ default: { limit: 2, ttl: 60000 } })
  async reconcileStale(
    @Body() dto: ReconcileStalePaymentsDto,
    @Req() req: Request,
  ) {
    const userId = (req as any).user?.id ?? (req as any).user?.sub;
    return this.paymentService.reconcileStalePaymentAttempts(dto ?? {}, userId);
  }

  @IsPublic()
  @Post('webhook/paystack')
  paystackWebhook(): never {
    this.logger.warn(
      'Webhook received on retired /payment/webhook/paystack; configure /webhooks/paystack.',
    );
    throw new GoneException(
      'This webhook URL is retired. Configure Paystack to POST /webhooks/paystack.',
    );
  }

  @IsPublic()
  @Post('webhook/flutterwave')
  flutterwaveWebhook(): never {
    this.logger.warn(
      'Webhook received on retired /payment/webhook/flutterwave; configure /webhooks/flutterwave.',
    );
    throw new GoneException(
      'This webhook URL is retired. Configure Flutterwave to POST /webhooks/flutterwave.',
    );
  }
}
