import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InfraProbeService, InfraSnapshot } from './infra-probe.service';
import { InfraWatchdogService } from './infra-watchdog.service';

const config = (overrides: Record<string, unknown> = {}) =>
  ({
    backupMaxAgeHours: 26,
    tlsMinDays: 14,
    backupDir: '',
    tlsHost: '',
    healthcheckUrl: 'http://127.0.0.1:3040/healthz',
    ...overrides,
  }) as any;

const snapshot = (overrides: Partial<InfraSnapshot> = {}): InfraSnapshot => ({
  takenAt: new Date(),
  database: { ok: true, detail: 'ok' },
  redis: { ok: true, detail: 'ok' },
  api: { ok: true, detail: 'ok' },
  worker: { ok: true, detail: 'ok' },
  queues: [],
  memory: null,
  disk: null,
  processRssMb: 100,
  ...overrides,
});

const conditionsFor = (overrides: Partial<InfraSnapshot>) => {
  const watchdog = new InfraWatchdogService(
    config(),
    {} as any,
    {} as any,
    {} as any,
  );
  return watchdog.evaluate(snapshot(overrides));
};

describe('InfraWatchdogService recovery coverage', () => {
  it('skips backup, certificate and job checks when not configured', () => {
    const ids = conditionsFor({}).map((condition) => condition.id);
    expect(ids).toEqual(['database', 'redis', 'api']);
  });

  it('flags a stale or missing database backup', () => {
    const stale = conditionsFor({ backup: { newestAgeHours: 30, files: 14 } });
    expect(stale.find((c) => c.id === 'backup')?.bad).toBe(true);

    const missing = conditionsFor({
      backup: { newestAgeHours: null, files: 0 },
    });
    expect(missing.find((c) => c.id === 'backup')?.bad).toBe(true);

    const fresh = conditionsFor({ backup: { newestAgeHours: 10, files: 14 } });
    expect(fresh.find((c) => c.id === 'backup')?.bad).toBe(false);
  });

  it('flags certificates near expiry or failing verification', () => {
    const soon = conditionsFor({
      certificate: { host: 'api.example.test', daysLeft: 5, detail: 'x' },
    });
    expect(soon.find((c) => c.id === 'certificate')?.bad).toBe(true);

    const failed = conditionsFor({
      certificate: {
        host: 'api.example.test',
        daysLeft: null,
        detail: 'untrusted',
      },
    });
    expect(failed.find((c) => c.id === 'certificate')?.bad).toBe(true);

    const healthy = conditionsFor({
      certificate: { host: 'api.example.test', daysLeft: 60, detail: 'x' },
    });
    expect(healthy.find((c) => c.id === 'certificate')?.bad).toBe(false);
  });

  it('flags stale or failing scheduled payment jobs by name', () => {
    const failing = conditionsFor({
      scheduledJobs: { failing: ['reconciliation-run-resume'] },
    });
    const condition = failing.find((c) => c.id === 'scheduled-jobs');
    expect(condition?.bad).toBe(true);
    expect(condition?.detail).toContain('reconciliation-run-resume');

    const healthy = conditionsFor({ scheduledJobs: { failing: [] } });
    expect(healthy.find((c) => c.id === 'scheduled-jobs')?.bad).toBe(false);
  });
});

describe('InfraProbeService.backup', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aru-backup-probe-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const probe = (backupDir: string) =>
    new InfraProbeService(
      {} as any,
      config({ backupDir }),
      {} as any,
      {} as any,
    );

  it('returns null when no directory is configured', async () => {
    await expect(probe('').backup()).resolves.toBeNull();
  });

  it('reports the newest non-empty dump age and ignores empty files', async () => {
    const old = path.join(dir, 'db_20260101-000000.dump');
    const recent = path.join(dir, 'db_20260102-000000.dump');
    const empty = path.join(dir, 'db_20260103-000000.dump');
    await fs.writeFile(old, 'x');
    await fs.writeFile(recent, 'x');
    await fs.writeFile(empty, '');
    await fs.writeFile(path.join(dir, 'backup.log'), 'ok');
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000);
    await fs.utimes(old, twoDaysAgo, twoDaysAgo);
    await fs.utimes(recent, twoHoursAgo, twoHoursAgo);

    const result = await probe(dir).backup();
    expect(result?.files).toBe(3);
    expect(result?.newestAgeHours).toBeGreaterThanOrEqual(1.9);
    expect(result?.newestAgeHours).toBeLessThanOrEqual(2.1);
  });

  it('reports a missing backup when the directory cannot be read', async () => {
    const result = await probe(path.join(dir, 'absent')).backup();
    expect(result).toEqual({ newestAgeHours: null, files: 0 });
  });
});
