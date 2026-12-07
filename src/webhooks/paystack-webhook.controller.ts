import { Body, Controller, HttpCode, Logger, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { PaymentService } from 'src/payment/payment.service';
import { AdminPayoutsService } from 'src/admin/payouts/admin-payouts.service';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';
import { paystackEventFamily } from 'src/payment/paystack-event-policy';

@IsPublic()
@Controller('webhooks')
export class PaystackWebhookController {
  private readonly logger = new Logger(PaystackWebhookController.name);

  constructor(
    private readonly paymentService: PaymentService,
    private readonly adminPayoutsService: AdminPayoutsService,
  ) {}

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

  @Post('paystack')
  @HttpCode(200)
  async handlePaystackWebhook(
    @Body() payload: Record<string, any>,
    @Req() req: Request & { rawBody?: string },
  ) {
    const event = String(payload?.event ?? '').toLowerCase();
    const context = {
      headers: req.headers,
      rawBody: req.rawBody,
      remoteAddress: req.ip ?? req.socket?.remoteAddress ?? null,
      correlationId: this.readCorrelationHeader(req),
    };

    if (paystackEventFamily(event) === 'TRANSFER') {
      await this.adminPayoutsService.enqueuePaystackWebhook(payload, context);
      return { status: 'ok' };
    }

    if (!event) {
      this.logger.warn('Received Paystack webhook without an event field');
    }
    await this.paymentService.enqueueWebhook('PAYSTACK', payload, context);

    return { status: 'ok' };
  }

  @Post('flutterwave')
  @HttpCode(200)
  async handleFlutterwaveWebhook(
    @Body() payload: Record<string, any>,
    @Req() req: Request & { rawBody?: string },
  ) {
    await this.paymentService.enqueueWebhook('FLUTTERWAVE', payload, {
      headers: req.headers,
      rawBody: req.rawBody,
      remoteAddress: req.ip ?? req.socket?.remoteAddress ?? null,
      correlationId: this.readCorrelationHeader(req),
    });

    return { status: 'ok' };
  }
}
