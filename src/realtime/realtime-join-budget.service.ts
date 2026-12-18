import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisThrottlerStorage } from 'src/auth/guard/redis-throttler.storage';
import { shouldEnforceThrottling } from 'src/common/logging/pino.config';

const JOIN_WINDOW_MS = 10_000;
const JOIN_LIMIT_PER_PRINCIPAL = 90;

@Injectable()
export class RealtimeJoinBudgetService implements OnModuleDestroy {
  private readonly storage: RedisThrottlerStorage;

  constructor(config: ConfigService) {
    this.storage = new RedisThrottlerStorage(config);
  }

  async allows(principalId: string): Promise<boolean> {
    if (!shouldEnforceThrottling()) return true;
    try {
      const entry = await this.storage.increment(
        principalId, JOIN_WINDOW_MS, JOIN_LIMIT_PER_PRINCIPAL,
        JOIN_WINDOW_MS, 'realtime-join-principal',
      );
      return !entry.isBlocked;
    } catch {
      // The storage already emits a bounded outage warning. Keep open sockets
      // intact; only deny new room subscriptions until checks recover.
      return false;
    }
  }

  onModuleDestroy() {
    this.storage.onModuleDestroy();
  }
}
