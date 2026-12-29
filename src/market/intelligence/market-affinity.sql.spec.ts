import {
  MARKET_AFFINITY_BATCH_USERS,
  marketAffinityAccountLockSql,
  marketAffinityLockSql,
  marketAffinityRefreshSql,
  marketAffinityScanSql,
  parseMarketAffinityWatermark,
  planMarketAffinityBatches,
} from './market-affinity.sql';

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const row = (n: number, userId: string | null) => ({
  createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n)),
  id: id(1000 + n),
  userId,
});

describe('Market taste profile job', () => {
  it('reads a stored marker and ignores a broken one', () => {
    expect(
      parseMarketAffinityWatermark(
        JSON.stringify({ at: '2026-11-01T00:00:00.000Z', id: id(1) }),
      ),
    ).toEqual({ at: '2026-11-01T00:00:00.000Z', id: id(1) });
    expect(parseMarketAffinityWatermark('{not json')).toBeNull();
    expect(
      parseMarketAffinityWatermark(JSON.stringify({ at: 'x', id: id(1) })),
    ).toBeNull();
    expect(
      parseMarketAffinityWatermark(
        JSON.stringify({ at: '2026-11-01T00:00:00Z', id: 'nope' }),
      ),
    ).toBeNull();
    expect(parseMarketAffinityWatermark(null)).toBeNull();
  });

  it('scans after the marker, or over the last 30 days with none', () => {
    const after = marketAffinityScanSql({
      at: '2026-11-01T00:00:00.000Z',
      id: id(1),
    });
    expect(after.sql).toContain('("createdAt","_id")>');
    expect(after.values).toEqual(
      expect.arrayContaining(['2026-11-01T00:00:00.000Z', id(1)]),
    );
    expect(marketAffinityScanSql(null).sql).toContain('make_interval(days=>');
  });

  it('moves the marker only past rows of shoppers already rebuilt', () => {
    const a = id(1);
    const b = id(2);
    const c = id(3);
    const rows = [row(0, a), row(1, null), row(2, b), row(3, a), row(4, c)];
    const plan = planMarketAffinityBatches(rows, [], 2);
    expect(plan).toHaveLength(2);
    expect(plan[0].userIds).toEqual([a, b]);
    expect(plan[0].watermark).toEqual({
      at: rows[3].createdAt.toISOString(),
      id: rows[3].id,
    });
    expect(plan[1].userIds).toEqual([c]);
    expect(plan[1].watermark?.id).toBe(rows[4].id);
  });

  it('still moves the marker when only guests were active', () => {
    const rows = [row(0, null), row(1, null)];
    expect(planMarketAffinityBatches(rows, [])).toEqual([
      {
        userIds: [],
        watermark: { at: rows[1].createdAt.toISOString(), id: rows[1].id },
      },
    ]);
  });

  it('adds week-old profiles after new activity, without repeats or a marker', () => {
    const a = id(1);
    const stale = [a, id(9), 'not-a-uuid'];
    const plan = planMarketAffinityBatches([row(0, a)], stale);
    expect(plan.map((batch) => batch.userIds)).toEqual([[a], [id(9)]]);
    expect(plan[1].watermark).toBeNull();
  });

  it('refuses empty, oversized or malformed batches', () => {
    expect(() => marketAffinityRefreshSql([])).toThrow(RangeError);
    expect(() => marketAffinityRefreshSql(['bad'])).toThrow(RangeError);
    expect(() =>
      marketAffinityRefreshSql(
        Array.from({ length: MARKET_AFFINITY_BATCH_USERS + 1 }, (_, n) =>
          id(n),
        ),
      ),
    ).toThrow(RangeError);
  });

  it('uses deterministic parent key-share and profile-share locks', () => {
    const users = [id(9), id(1)];
    const parent = marketAffinityAccountLockSql(users);
    const profile = marketAffinityLockSql(users);
    expect(parent.sql).toContain('FROM "User"');
    expect(parent.sql).toContain('ORDER BY "_id" FOR KEY SHARE');
    expect(profile.sql).toContain('FROM "UserProfile"');
    expect(profile.sql).toContain('ORDER BY "userId" FOR SHARE');
    expect(parent.values).toEqual([users]);
    expect(profile.values).toEqual([users]);
  });

  it('builds only for eligible shoppers, from after their latest Market reset', () => {
    const statement = marketAffinityRefreshSql([id(1)]).sql;
    expect(statement).toContain('profile."marketPersonalization"');
    expect(statement).toContain('profile."marketAdultConfirmedAt" IS NOT NULL');
    expect(statement).toContain("shopper.status='ACTIVE'");
    expect(statement).toContain("reset.\"resetType\" IN ('MARKET','ALL')");
    expect(statement).toContain('DELETE FROM user_market_affinity');
  });
});
