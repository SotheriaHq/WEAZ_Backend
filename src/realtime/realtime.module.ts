import { Module } from '@nestjs/common';
import { EventsGateway } from './events.gateway';
import { NotificationRealtimeBusService } from './notification-realtime-bus.service';

@Module({
  providers: [EventsGateway, NotificationRealtimeBusService],
  exports: [EventsGateway, NotificationRealtimeBusService],
})
export class RealtimeModule {}
