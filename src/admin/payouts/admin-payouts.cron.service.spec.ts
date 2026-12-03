import { AdminPayoutsCronService } from './admin-payouts.cron.service';

describe('AdminPayoutsCronService (CYCLE-B-REV-03)', () => {
  it('runs stale failed payout reconciliation under a distributed Redis lock and releases the lock', async () => {
    const adminPayoutsService = {
      reconcileStaleFailedPayouts: jest.fn().mockResolvedValue({
        scanned: 2,
        releasedCount: 1,
        reconciledPaidCount: 0,
        skippedCount: 1,
        failedCount: 0,
      }),
    };
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest.fn().mockResolvedValue(1),
    };
    const webhookEventsQueue = {
      getRedisClient: jest.fn().mockResolvedValue(redis),
    };

    const cron = new AdminPayoutsCronService(
      adminPayoutsService as any,
      webhookEventsQueue as any,
    );

    const res = await cron.reconcileStaleFailedPayouts();
    expect(res).toMatchObject({ executed: true, scanned: 2, releasedCount: 1 });
    expect(redis.set).toHaveBeenCalledWith(
      'payout:reconcile-stale-failed:lock',
      expect.any(String),
      'NX',
      'PX',
      300000,
    );
    expect(adminPayoutsService.reconcileStaleFailedPayouts).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it('skips conflicting execution when another instance holds the distributed lock or Redis is unavailable', async () => {
    const adminPayoutsService = {
      reconcileStaleFailedPayouts: jest.fn(),
    };
    const busyQueue = {
      getRedisClient: jest.fn().mockResolvedValue({
        set: jest.fn().mockResolvedValue(null),
      }),
    };

    const cronBusy = new AdminPayoutsCronService(
      adminPayoutsService as any,
      busyQueue as any,
    );
    await expect(cronBusy.reconcileStaleFailedPayouts()).resolves.toMatchObject({
      executed: false,
      skippedReason: 'DISTRIBUTED_LOCK_BUSY',
    });
    expect(adminPayoutsService.reconcileStaleFailedPayouts).not.toHaveBeenCalled();

    const failingQueue = {
      getRedisClient: jest.fn().mockRejectedValue(new Error('redis down')),
    };
    const cronDown = new AdminPayoutsCronService(
      adminPayoutsService as any,
      failingQueue as any,
    );
    await expect(cronDown.reconcileStaleFailedPayouts()).resolves.toMatchObject({
      executed: false,
      skippedReason: 'LOCK_UNAVAILABLE',
    });
    expect(adminPayoutsService.reconcileStaleFailedPayouts).not.toHaveBeenCalled();
  });

  it('bounds batch size, renews distributed lock via Lua script, and aborts early if lock ownership is lost', async () => {
    const adminPayoutsService = {
      reconcileStaleFailedPayouts: jest.fn(async (_age?: number, opts?: any) => {
        const ok1 = await opts.shouldContinue();
        const ok2 = await opts.shouldContinue();
        return {
          scanned: 2,
          releasedCount: ok1 ? 1 : 0,
          reconciledPaidCount: 0,
          skippedCount: 0,
          failedCount: 0,
          abortedEarly: !ok2,
        };
      }),
    };
    const redis = {
      set: jest.fn().mockResolvedValue('OK'),
      eval: jest
        .fn()
        .mockResolvedValueOnce(1) // first renew succeeds
        .mockResolvedValueOnce(0) // second renew fails (ownership lost)
        .mockResolvedValueOnce(1), // finally unlock
    };
    const webhookEventsQueue = {
      getRedisClient: jest.fn().mockResolvedValue(redis),
    };

    const cron = new AdminPayoutsCronService(
      adminPayoutsService as any,
      webhookEventsQueue as any,
    );

    const res = await cron.reconcileStaleFailedPayouts();
    expect(adminPayoutsService.reconcileStaleFailedPayouts).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        limit: 20,
        shouldContinue: expect.any(Function),
      }),
    );
    expect(res).toMatchObject({
      executed: true,
      releasedCount: 1,
      abortedEarly: true,
    });
  });
});
