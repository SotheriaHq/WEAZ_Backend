import { ConfigService } from '@nestjs/config';
import { RedisThrottlerStorage } from 'src/auth/guard/redis-throttler.storage';
import { shouldEnforceThrottling } from 'src/common/logging/pino.config';
import { RealtimeJoinBudgetService } from './realtime-join-budget.service';

jest.mock('src/common/logging/pino.config', () => ({ shouldEnforceThrottling: jest.fn() }));
jest.mock('src/auth/guard/redis-throttler.storage', () => ({ RedisThrottlerStorage: jest.fn() }));

describe('RealtimeJoinBudgetService', () => {
  const increment = jest.fn();
  const onModuleDestroy = jest.fn();
  beforeEach(() => {
    jest.resetAllMocks();
    jest.mocked(shouldEnforceThrottling).mockReturnValue(true);
    jest.mocked(RedisThrottlerStorage).mockImplementation(() => (
      { increment, onModuleDestroy } as unknown as RedisThrottlerStorage
    ));
  });

  it('accounts for an actor in one shared namespace regardless of gateway instance', async () => {
    const a = new RealtimeJoinBudgetService(new ConfigService());
    const b = new RealtimeJoinBudgetService(new ConfigService());
    increment.mockResolvedValueOnce({ isBlocked: false }).mockResolvedValueOnce({ isBlocked: true });
    await expect(a.allows('actor-1')).resolves.toBe(true);
    await expect(b.allows('actor-1')).resolves.toBe(false);
    expect(increment.mock.calls).toEqual([
      ['actor-1', 10_000, 90, 10_000, 'realtime-join-principal'],
      ['actor-1', 10_000, 90, 10_000, 'realtime-join-principal'],
    ]);
  });

  it('denies a new join during a storage outage without disabling local development', async () => {
    const budget = new RealtimeJoinBudgetService(new ConfigService());
    increment.mockRejectedValueOnce(new Error('Fixture unavailable'));
    await expect(budget.allows('actor-1')).resolves.toBe(false);
    jest.mocked(shouldEnforceThrottling).mockReturnValue(false);
    await expect(budget.allows('actor-1')).resolves.toBe(true);
    expect(increment).toHaveBeenCalledTimes(1);
    budget.onModuleDestroy();
    expect(onModuleDestroy).toHaveBeenCalledTimes(1);
  });
});
