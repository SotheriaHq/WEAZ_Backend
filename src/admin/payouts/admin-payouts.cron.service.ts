import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { v4 as uuidv4 } from 'uuid';
import { WebhookEventsQueueService } from 'src/queue/webhook-events.queue.service';
import { AdminPayoutsService } from './admin-payouts.service';

const STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY =
  'payout:reconcile-stale-failed:lock';
const STALE_FAILED_PAYOUT_RECONCILE_LOCK_TTL_MS = 5 * 60 * 1000;
const STALE_FAILED_PAYOUT_RECONCILE_BUDGET_MS = Math.floor(
  STALE_FAILED_PAYOUT_RECONCILE_LOCK_TTL_MS * 0.7,
);
const STALE_FAILED_PAYOUT_RECONCILE_BATCH_SIZE = 20;

@Injectable()
export class AdminPayoutsCronService {
  private readonly logger = new Logger(AdminPayoutsCronService.name);
  private running = false;

  constructor(
    private readonly adminPayoutsService: AdminPayoutsService,
    @Optional()
    private readonly webhookEventsQueue?: WebhookEventsQueueService,
  ) {}

  private async renewDistributedLock(
    redis: any,
    lockToken: string,
  ): Promise<boolean> {
    if (!redis) return true;
    try {
      if (typeof redis.eval === 'function') {
        const renewed = await redis.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
          1,
          STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY,
          lockToken,
          String(STALE_FAILED_PAYOUT_RECONCILE_LOCK_TTL_MS),
        );
        return Number(renewed) === 1;
      }
      const owner = await redis.get?.(STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY);
      if (owner !== lockToken) return false;
      if (typeof redis.pexpire === 'function') {
        await redis.pexpire(
          STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY,
          STALE_FAILED_PAYOUT_RECONCILE_LOCK_TTL_MS,
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  @Cron(CronExpression.EVERY_HOUR)
  async reconcileStaleFailedPayouts(): Promise<{
    executed: boolean;
    skippedReason?: string;
    scanned?: number;
    releasedCount?: number;
    reconciledPaidCount?: number;
    skippedCount?: number;
    failedCount?: number;
    abortedEarly?: boolean;
  }> {
    if (this.running) {
      return { executed: false, skippedReason: 'LOCAL_RUN_IN_PROGRESS' };
    }

    this.running = true;
    const lockToken = uuidv4();
    let redis: any = null;
    let acquiredDistributedLock = false;
    const deadlineAt = Date.now() + STALE_FAILED_PAYOUT_RECONCILE_BUDGET_MS;

    try {
      if (this.webhookEventsQueue?.getRedisClient) {
        try {
          redis = await this.webhookEventsQueue.getRedisClient();
          const res = await redis?.set?.(
            STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY,
            lockToken,
            'NX',
            'PX',
            STALE_FAILED_PAYOUT_RECONCILE_LOCK_TTL_MS,
          );
          if (res !== 'OK') {
            return { executed: false, skippedReason: 'DISTRIBUTED_LOCK_BUSY' };
          }
          acquiredDistributedLock = true;
        } catch (redisError) {
          this.logger.warn(
            `Redis lock unavailable for stale failed payout reconciliation; skipping distributed sweep: ${
              redisError instanceof Error
                ? redisError.message
                : String(redisError)
            }`,
          );
          return { executed: false, skippedReason: 'LOCK_UNAVAILABLE' };
        }
      }

      const result = await this.adminPayoutsService.reconcileStaleFailedPayouts(
        undefined,
        {
          limit: STALE_FAILED_PAYOUT_RECONCILE_BATCH_SIZE,
          shouldContinue: async () => {
            if (Date.now() >= deadlineAt) {
              return false;
            }
            if (!acquiredDistributedLock || !redis) {
              return true;
            }
            return this.renewDistributedLock(redis, lockToken);
          },
        },
      );
      if (
        result.releasedCount > 0 ||
        result.reconciledPaidCount > 0 ||
        result.failedCount > 0 ||
        result.abortedEarly
      ) {
        this.logger.log(
          `Stale failed payout reconcile scanned=${result.scanned} released=${result.releasedCount} paid=${result.reconciledPaidCount} skipped=${result.skippedCount} failed=${result.failedCount} abortedEarly=${Boolean(result.abortedEarly)}`,
        );
      }

      return { executed: true, ...result };
    } catch (error) {
      this.logger.warn(
        `Stale failed payout cron sweep failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { executed: false, skippedReason: 'EXECUTION_ERROR' };
    } finally {
      if (acquiredDistributedLock && redis) {
        try {
          if (typeof redis.eval === 'function') {
            await redis.eval(
              "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
              1,
              STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY,
              lockToken,
            );
          } else {
            const currentOwner = await redis.get?.(
              STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY,
            );
            if (currentOwner === lockToken) {
              await redis.del?.(STALE_FAILED_PAYOUT_RECONCILE_LOCK_KEY);
            }
          }
        } catch {
          // Lock expires automatically by TTL.
        }
      }
      this.running = false;
    }
  }
}
