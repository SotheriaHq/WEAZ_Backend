import { Job } from 'bullmq';
import { MARKET_INTELLIGENCE_JOBS as jobs } from './market-intelligence.contracts';
import {
  MarketIntelligenceProcessor,
  MarketIntelligenceScheduler,
} from './market-intelligence.processor';

const FLAGS = [
  'MARKET_FEATURES_V1',
  'SEARCH_LEXICON_V1',
  'MARKET_RAW_SIGNAL_RETENTION_HOURS',
  'MARKET_PERSONAL_V1',
  'MARKET_REGIONAL_V1',
] as const;
const maintenance = [jobs.privacy, jobs.retention, jobs.price].sort();
const optional = [jobs.features, jobs.epoch, jobs.lexicon].sort();

function scheduler() {
  const queue = {
    upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
    removeJobScheduler: jest.fn().mockResolvedValue(undefined),
    add: jest.fn().mockResolvedValue(undefined),
  };
  return { queue, scheduler: new MarketIntelligenceScheduler(queue as never) };
}

function processor() {
  const service = {
    refreshFeatures: jest.fn().mockResolvedValue({ status: 'completed' }),
    publishSnapshot: jest
      .fn()
      .mockResolvedValue({ status: 'completed', rows: 0 }),
    sweepPrices: jest.fn().mockResolvedValue({ status: 'completed', rows: 0 }),
    cleanupPrivacy: jest.fn().mockResolvedValue({
      status: 'completed',
      rows: 0,
      pendingClasses: [],
      failedClasses: [],
    }),
    cleanupEpochs: jest.fn().mockResolvedValue({ status: 'completed' }),
    refreshAffinity: jest
      .fn()
      .mockResolvedValue({ status: 'completed', rows: 2, removed: 1 }),
    refreshRegional: jest.fn().mockResolvedValue({
      status: 'completed',
      rows: 5,
      removed: 0,
      states: 1,
    }),
  };
  return {
    service,
    processor: new MarketIntelligenceProcessor(service as never),
  };
}
const job = (name: string) => ({ name, data: {} }) as Job;

describe('Market Intelligence flag gating', () => {
  const saved: Partial<Record<(typeof FLAGS)[number], string>> = {};
  beforeEach(() => {
    for (const flag of FLAGS) {
      saved[flag] = process.env[flag];
      delete process.env[flag];
    }
  });
  afterEach(() => {
    for (const flag of FLAGS)
      if (saved[flag] === undefined) delete process.env[flag];
      else process.env[flag] = saved[flag];
  });

  it.each([
    ['disabled', 'false'],
    ['invalid (fails closed)', 'yes'],
    ['invalid case (fails closed)', 'TRUE'],
  ])(
    'keeps privacy, retention and price schedules when features are %s',
    async (_label, value) => {
      process.env.MARKET_FEATURES_V1 = value;
      const { queue, scheduler: target } = scheduler();
      await target.sync();
      expect(
        queue.upsertJobScheduler.mock.calls.map(([name]) => name).sort(),
      ).toEqual(maintenance);
      expect(
        queue.removeJobScheduler.mock.calls.map(([name]) => name).sort(),
      ).toEqual(optional);
      expect(queue.add).toHaveBeenCalledWith(
        jobs.privacy,
        {},
        expect.objectContaining({ jobId: 'market-privacy-recovery' }),
      );
    },
  );

  it('schedules feature production only for the absent or exact true flag', async () => {
    for (const value of [undefined, 'true']) {
      if (value === undefined) delete process.env.MARKET_FEATURES_V1;
      else process.env.MARKET_FEATURES_V1 = value;
      const { queue, scheduler: target } = scheduler();
      await target.sync();
      expect(
        queue.upsertJobScheduler.mock.calls.map(([name]) => name).sort(),
      ).toEqual([...maintenance, jobs.features, jobs.epoch].sort());
    }
  });

  it.each([
    ['MARKET_FEATURES_V1', 'off'],
    ['MARKET_PERSONAL_V1', 'true'],
    ['MARKET_REGIONAL_V1', 'true'],
    ['MARKET_RAW_SIGNAL_RETENTION_HOURS', '720'],
  ])(
    'skips feature jobs but still runs maintenance when %s=%s',
    async (flag, value) => {
      process.env[flag] = value;
      const { service, processor: target } = processor();
      await expect(target.process(job(jobs.features))).resolves.toEqual({
        status: 'skipped',
        reason: 'FEATURES_DISABLED',
      });
      await expect(target.process(job(jobs.epoch))).resolves.toEqual({
        status: 'skipped',
        reason: 'FEATURES_DISABLED',
      });
      expect(service.refreshFeatures).not.toHaveBeenCalled();
      expect(service.publishSnapshot).not.toHaveBeenCalled();
      await target.process(job(jobs.privacy));
      await target.process(job(jobs.retention));
      await target.process(job(jobs.price));
      expect(service.cleanupPrivacy).toHaveBeenCalledTimes(2);
      expect(service.cleanupEpochs).toHaveBeenCalledTimes(2);
      expect(service.sweepPrices).toHaveBeenCalledTimes(1);
    },
  );

  it('fails a privacy job after housekeeping when a data class failed', async () => {
    const { service, processor: target } = processor();
    service.cleanupPrivacy.mockResolvedValue({
      status: 'failed',
      rows: 3,
      pendingClasses: [],
      failedClasses: ['sections'],
    });
    await expect(target.process(job(jobs.privacy))).rejects.toThrow(
      'Market privacy cleanup failed for: sections',
    );
    expect(service.cleanupEpochs).toHaveBeenCalled();
  });

  it('does not publish after a capacity refusal', async () => {
    const { service, processor: target } = processor();
    service.refreshFeatures.mockResolvedValue({
      status: 'backlog',
      rows: 0,
      reason: 'PRODUCT_CAPACITY',
      products: 20_001,
    });
    await expect(target.process(job(jobs.features))).resolves.toMatchObject({
      reason: 'PRODUCT_CAPACITY',
    });
    expect(service.publishSnapshot).not.toHaveBeenCalled();
  });

  it('never builds taste profiles in R1', async () => {
    process.env.MARKET_FEATURES_V1 = 'true';
    const { service, processor: target } = processor();
    await target.process(job(jobs.features));
    expect(service.refreshFeatures).toHaveBeenCalled();
    expect(service.refreshAffinity).not.toHaveBeenCalled();
  });

  it('builds taste profiles in the same job in R2', async () => {
    process.env.MARKET_FEATURES_V1 = 'true';
    process.env.MARKET_PERSONAL_V1 = 'true';
    process.env.MARKET_RAW_SIGNAL_RETENTION_HOURS = '720';
    const { service, processor: target } = processor();
    await expect(target.process(job(jobs.features))).resolves.toMatchObject({
      status: 'completed',
      affinity: { status: 'completed', rows: 2, removed: 1 },
    });
    expect(service.refreshAffinity).toHaveBeenCalledTimes(1);
  });

  it('keeps the feature refresh when the profile build fails', async () => {
    process.env.MARKET_FEATURES_V1 = 'true';
    process.env.MARKET_PERSONAL_V1 = 'true';
    process.env.MARKET_RAW_SIGNAL_RETENTION_HOURS = '720';
    const { service, processor: target } = processor();
    service.refreshAffinity.mockRejectedValue(new Error('timeout'));
    await expect(target.process(job(jobs.features))).resolves.toMatchObject({
      status: 'completed',
      affinity: { status: 'failed' },
    });
    expect(service.publishSnapshot).toHaveBeenCalled();
  });

  it('builds per-state picks only when MARKET_REGIONAL_V1 is on in R2', async () => {
    process.env.MARKET_FEATURES_V1 = 'true';
    process.env.MARKET_PERSONAL_V1 = 'true';
    process.env.MARKET_RAW_SIGNAL_RETENTION_HOURS = '720';
    const off = processor();
    await off.processor.process(job(jobs.features));
    expect(off.service.refreshRegional).not.toHaveBeenCalled();

    process.env.MARKET_REGIONAL_V1 = 'true';
    const on = processor();
    await expect(
      on.processor.process(job(jobs.features)),
    ).resolves.toMatchObject({
      status: 'completed',
      affinity: { status: 'completed' },
      regional: { status: 'completed', rows: 5, states: 1 },
    });
    expect(on.service.refreshRegional).toHaveBeenCalledTimes(1);
  });

  it('keeps the feature refresh when the per-state build fails', async () => {
    process.env.MARKET_FEATURES_V1 = 'true';
    process.env.MARKET_PERSONAL_V1 = 'true';
    process.env.MARKET_RAW_SIGNAL_RETENTION_HOURS = '720';
    process.env.MARKET_REGIONAL_V1 = 'true';
    const { service, processor: target } = processor();
    service.refreshRegional.mockRejectedValue(new Error('timeout'));
    await expect(target.process(job(jobs.features))).resolves.toMatchObject({
      status: 'completed',
      regional: { status: 'failed' },
    });
    expect(service.publishSnapshot).toHaveBeenCalled();
  });
});

describe('Market default facet precompute (WP08)', () => {
  const asOf = new Date('2026-11-30T12:00:00.000Z');
  function withStore(write: jest.Mock) {
    const { service } = processor();
    const computeDefaultFacets = jest
      .fn()
      .mockResolvedValue({ value: { colors: [] }, asOf });
    const target = new MarketIntelligenceProcessor(
      { ...service, computeDefaultFacets } as never,
      undefined,
      { write } as never,
    );
    return { service, computeDefaultFacets, target };
  }

  it('stores the default counts after each price sweep', async () => {
    const write = jest.fn().mockResolvedValue(128);
    const { service, target } = withStore(write);
    await expect(target.process(job(jobs.price))).resolves.toMatchObject({
      status: 'completed',
      defaultFacets: { status: 'completed', bytes: 128 },
    });
    expect(service.sweepPrices).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith({ colors: [] }, asOf);
  });

  it('stores the size/colour vocabularies from the same snapshot', async () => {
    const write = jest.fn().mockResolvedValue(128);
    const writeVocabulary = jest.fn().mockResolvedValue(64);
    const { service } = processor();
    const vocabulary = { sizes: ['m'], colors: ['red'] };
    const target = new MarketIntelligenceProcessor(
      {
        ...service,
        computeDefaultFacets: jest
          .fn()
          .mockResolvedValue({ value: { colors: [] }, vocabulary, asOf }),
      } as never,
      undefined,
      { write, writeVocabulary } as never,
    );
    await expect(target.process(job(jobs.price))).resolves.toMatchObject({
      defaultFacets: { status: 'completed', bytes: 192 },
    });
    expect(writeVocabulary).toHaveBeenCalledWith(vocabulary, asOf);
  });

  it('never fails the sweep when the counts cannot be stored', async () => {
    const write = jest.fn().mockRejectedValue(new Error('redis down'));
    const { target } = withStore(write);
    await expect(target.process(job(jobs.price))).resolves.toMatchObject({
      status: 'completed',
      defaultFacets: { status: 'failed' },
    });
  });

  it('skips the counts when no store is bound', async () => {
    const { processor: target } = processor();
    await expect(target.process(job(jobs.price))).resolves.toMatchObject({
      defaultFacets: { status: 'skipped' },
    });
  });
});
