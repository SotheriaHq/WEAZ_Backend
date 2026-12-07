import { Controller, GoneException, Logger, Post } from '@nestjs/common';
import { IsPublic } from 'src/auth/decorator/is-public.decorator';

@IsPublic()
@Controller('admin/payouts/webhook')
export class AdminPayoutsWebhookController {
  private readonly logger = new Logger(AdminPayoutsWebhookController.name);

  @Post('paystack')
  paystackWebhook(): never {
    this.logger.warn(
      'Webhook received on retired /admin/payouts/webhook/paystack; configure /webhooks/paystack.',
    );
    throw new GoneException(
      'This webhook URL is retired. Configure Paystack to POST /webhooks/paystack.',
    );
  }
}
