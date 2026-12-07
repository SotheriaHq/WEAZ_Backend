import { Global, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { QueueModule } from 'src/queue/queue.module';
import { InfraProbeService } from './infra-probe.service';
import { InfraWatchdogService } from './infra-watchdog.service';
import { MonitoringReportService } from './monitoring-report.service';
import { SentryAlertHandler } from './sentry-alert.handler';
import { SentryApiClient } from './sentry-api.client';
import { SentryWebhookController } from './sentry-webhook.controller';
import { TelegramClient } from './telegram.client';
import { TelegramDeliveryService } from './telegram-delivery.service';
import { TelegramEventsService } from './telegram-events.service';
import { TelegramMonitoringConfig } from './telegram-monitoring.config';

@Global()
@Module({
  imports: [PrismaModule, QueueModule],
  controllers: [SentryWebhookController],
  providers: [
    TelegramMonitoringConfig,
    TelegramClient,
    TelegramDeliveryService,
    TelegramEventsService,
    SentryApiClient,
    SentryAlertHandler,
    InfraProbeService,
    InfraWatchdogService,
    MonitoringReportService,
  ],
  exports: [
    TelegramMonitoringConfig,
    TelegramClient,
    TelegramDeliveryService,
    TelegramEventsService,
    SentryApiClient,
    SentryAlertHandler,
    InfraProbeService,
    InfraWatchdogService,
    MonitoringReportService,
  ],
})
export class TelegramMonitoringModule {}
