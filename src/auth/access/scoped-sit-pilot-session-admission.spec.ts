import { scopedPilotSessionLifetime } from './scoped-sit-pilot-session-admission';

describe('scoped pilot session lifetime draft', () => {
  const now = new Date('2026-12-25T10:00:00Z');
  const lease = { expiresAt: new Date(now.getTime()+60_000), revokedAt: null, activatedAt: null, operatorSessionId: null };
  let original: NodeJS.ProcessEnv;
  beforeEach(() => { original = process.env; process.env = { ...original, APP_ENV: 'sit', SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED: 'true' }; });
  afterEach(() => { process.env = original; });
  it('caps a pending one-session login and later refresh; never mints replacement active session', () => {
    expect(scopedPilotSessionLifetime(lease,'mint',null,[],now,3_600_000)).toBe(60_000);
    expect(scopedPilotSessionLifetime(lease,'mint',null,['existing'],now,3_600_000)).toBe(0);
    expect(scopedPilotSessionLifetime(lease,'refresh','existing',['existing'],now,3_600_000)).toBe(60_000);
    const active = { ...lease, activatedAt: now, operatorSessionId: 'existing' };
    expect(scopedPilotSessionLifetime(active,'mint',null,[],now,3_600_000)).toBe(0);
    expect(scopedPilotSessionLifetime(active,'refresh','wrong',['wrong'],now,3_600_000)).toBe(0);
    expect(scopedPilotSessionLifetime(active,'refresh','existing',['existing'],now,3_600_000)).toBe(60_000);
    process.env.SCOPED_SIT_PILOT_OPERATOR_RUNTIME_ENABLED = 'false';
    expect(scopedPilotSessionLifetime(active,'refresh','existing',['existing'],now,3_600_000)).toBe(0);
  });
});
