import { Module } from '@nestjs/common';
import { assertOrdinaryRuntimeAllowed } from 'src/finance/isolated-refund-profile';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ClockModule } from 'src/common/clock/clock.module';
import { EmailModule } from 'src/email/email.module';
import { UploadModule } from 'src/upload/upload.module';
import { StoreModule } from 'src/store/store.module';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { AnalyticsModule } from 'src/analytics/analytics.module';
import { QueueModule } from './queue.module';
import { TagsModule } from 'src/tags/tags.module';
import { CollectionsService } from 'src/collections/collections.service';
import { HelperService } from 'src/collections/helper/Helper.service';
import { NotificationsProcessor } from './notifications.processor';
import { BulkUploadProcessor } from './bulk-upload.processor';
import { CategoriesModule } from 'src/categories/categories.module';
import { ImageProcessingProcessor } from './image-processing.processor';
import { MediaProcessingService } from 'src/media-processing/media-processing.service';
import { SearchModule } from 'src/search/search.module';
import { SearchProcessor } from './search.processor';
import { ReviewsModule } from 'src/reviews/reviews.module';
import { ReviewAggregateProcessor } from './review-aggregate.processor';
import { ReviewReminderProcessor } from './review-reminder.processor';
import { SystemConfigModule } from 'src/admin/system-config/system-config.module';
import { PaymentModule } from 'src/payment/payment.module';
import { AdminModule } from 'src/admin/admin.module';
import { CustomOrdersModule } from 'src/custom-orders/custom-orders.module';
import { WebhookEventsProcessor } from './webhook-events.processor';
import { ViewCountingModule } from 'src/view-counting/view-counting.module';
import { TelegramMonitoringModule } from 'src/telegram-monitoring/telegram-monitoring.module';
import { TelegramMonitoringProcessor } from 'src/telegram-monitoring/telegram-monitoring.processor';
import { TelegramMonitoringScheduler } from 'src/telegram-monitoring/telegram-monitoring.scheduler';
import { MarketIntelligenceWorkerModule } from '../market/intelligence/market-intelligence-worker.module';
import { MARKET_LEXICON_REBUILDER } from '../market/intelligence/market-intelligence.contracts';
import { SearchLexiconRebuilder } from '../search/lexicon/search-lexicon.rebuilder';

// Dedicated exact refund runs must never boot the ordinary API or worker/schedulers.
assertOrdinaryRuntimeAllowed();

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate: (config) => { assertOrdinaryRuntimeAllowed(config); return config; },
    }),
    ClockModule,
    PrismaModule,
    ViewCountingModule,
    EmailModule,
    UploadModule,
    StoreModule,
    NotificationsModule,
    AnalyticsModule,
    QueueModule,
    MarketIntelligenceWorkerModule.withLexicon({
      imports: [],
      provider: {
        provide: MARKET_LEXICON_REBUILDER,
        useClass: SearchLexiconRebuilder,
      },
    }),
    SearchModule,
    TagsModule,
    CategoriesModule,
    ReviewsModule,
    SystemConfigModule,
    PaymentModule,
    AdminModule,
    CustomOrdersModule,
    TelegramMonitoringModule,
  ],
  providers: [
    TelegramMonitoringProcessor,
    TelegramMonitoringScheduler,
    CollectionsService,
    HelperService,
    NotificationsProcessor,
    BulkUploadProcessor,
    ImageProcessingProcessor,
    SearchProcessor,
    WebhookEventsProcessor,
    MediaProcessingService,
    ReviewAggregateProcessor,
    ReviewReminderProcessor,
  ],
})
export class QueueWorkerModule {}
