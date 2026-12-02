import { ConfigService } from '@nestjs/config';
import { ConflictException, UnauthorizedException } from '@nestjs/common';

import {
  REFRESH_REUSE_ENDED_REASON,
  REFRESH_ROTATION_RACE_WINDOW_MS,
  TokenService,
} from './general.helper';

/**
 * Refresh-token lineage and reuse detection (C08-01), against an in-memory
 * store with Prisma's where semantics. The same guarantees are proven on real
 * PostgreSQL with concurrent connections in scripts/verify-cycle-c-concurrency.cjs.
 */
describe('refresh-token lineage and reuse detection', () => {
  const ORIGINAL_ENV = process.env;
  let rows: Map<string, any>;
  let history: any[];
  let service: TokenService;
  let logs: string[];
  const user = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'ACTIVE',
    authVersion: 3,
    role: 'User',
    type: 'REGULAR',
    mustResetPassword: false,
  };
  const otherUser = { ...user, id: '22222222-2222-4222-8222-222222222222' };
  const users = new Map([
    [user.id, user],
    [otherUser.id, otherUser],
  ]);

  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, condition]: [string, any]) => {
      const value = row[key];
      if (condition === null) return value === null || value === undefined;
      if (condition instanceof Date)
        return value?.getTime() === condition.getTime();
      if (condition && typeof condition === 'object') {
        if ('not' in condition) return value !== condition.not;
        if ('gt' in condition) return value > condition.gt;
        if ('in' in condition) return condition.in.includes(value);
      }
      return value === condition;
    });

  const deleteCascade = (where: any) => {
    const removed = [...rows.values()]
      .filter((row) => matches(row, where))
      .map((row) => row.id);
    const queue = [...removed];
    while (queue.length) {
      const id = queue.shift()!;
      if (!rows.delete(id)) continue;
      for (const child of rows.values())
        if (child.parentSessionId === id) queue.push(child.id);
    }
    return { count: removed.length };
  };

  const prisma: any = {
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (work: any) => work(prisma)),
    user: {
      findUnique: jest.fn(
        async ({ where }: any) => users.get(where.id) ?? null,
      ),
    },
    refreshToken: {
      create: jest.fn(async ({ data }: any) => {
        rows.set(data.id, {
          refreshGeneration: 0,
          refreshRotatedAt: null,
          riskState: 'NORMAL',
          createdAt: new Date(),
          ...data,
        });
        return rows.get(data.id);
      }),
      findUnique: jest.fn(async ({ where }: any) =>
        rows.has(where.id) ? { ...rows.get(where.id) } : null,
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = [...rows.values()].find((candidate) =>
          matches(candidate, where),
        );
        return row ? { ...row } : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        [...rows.values()]
          .filter((row) => matches(row, where))
          .map((row) => ({ id: row.id })),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows.values())
          if (matches(row, where)) {
            Object.assign(row, data);
            count += 1;
          }
        return { count };
      }),
      deleteMany: jest.fn(async ({ where }: any) => deleteCascade(where)),
    },
    securitySessionHistory: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        history.push({ where, data });
        return { count: where.id.in.length };
      }),
    },
  };

  const req: any = {
    headers: { 'x-client-platform': 'mobile', 'user-agent': 'jest' },
    ip: '203.0.113.9',
  };
  const res: any = { cookie: jest.fn(), req: { headers: {} } };

  const signIn = async (who = user) =>
    (await service.generateTokens(who as any, req, res)).refreshToken as string;
  const refresh = (token: string) => service.refreshToken(token, req, res);
  const caught = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error) => error,
    );
  const sessionOf = (token: string) => token.split('.')[0];
  const ageRotation = (
    token: string,
    ms = REFRESH_ROTATION_RACE_WINDOW_MS + 1_000,
  ) => {
    rows.get(sessionOf(token)).refreshRotatedAt = new Date(Date.now() - ms);
  };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, APP_ENV: undefined, NODE_ENV: 'test' };
    rows = new Map();
    history = [];
    logs = [];
    const env: Record<string, string> = {
      REFRESH_TOKEN_HASH_SECRET: 'pepper-test',
      JWT_ACCESS_SECRET: 'jwt-test',
    };
    service = new TokenService(
      { signAsync: jest.fn(async () => 'access-token') } as never,
      prisma,
      {
        get: (key: string, fallback?: unknown) => env[key] ?? fallback,
      } as unknown as ConfigService,
    );
    const capture = (...parts: unknown[]) =>
      logs.push(
        parts
          .map((part) =>
            typeof part === 'string' ? part : JSON.stringify(part),
          )
          .join(' '),
      );
    Object.assign(service, {
      logger: { warn: capture, error: capture, log: capture },
    });
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('renews with the current token, consumes it and moves to the next generation', async () => {
    const first = await signIn();
    expect(first).toMatch(/^[0-9a-f-]{36}\.[a-f0-9]{64}$/);
    const renewed = await refresh(first);
    expect(renewed.accessToken).toBe('access-token');
    expect(renewed.refreshToken).not.toBe(first);
    expect(sessionOf(renewed.refreshToken!)).toBe(sessionOf(first));
    expect(rows.get(sessionOf(first)).refreshGeneration).toBe(1);
    expect(rows.get(sessionOf(first)).refreshRotatedAt).toBeInstanceOf(Date);
  });

  it('gives a consumed token nothing during a crossing refresh: 409, no successor, session kept', async () => {
    const first = await signIn();
    const second = (await refresh(first)).refreshToken!;
    const error = await caught(refresh(first));
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({
      code: 'REFRESH_ROTATED',
    });
    expect(rows.has(sessionOf(first))).toBe(true);
    // The successor still works, and is still the only one.
    await expect(refresh(second)).resolves.toMatchObject({
      accessToken: 'access-token',
    });
  });

  it('treats a consumed token presented after the race window as reuse and ends the session family', async () => {
    const first = await signIn();
    const second = (await refresh(first)).refreshToken!;
    ageRotation(first);

    const error = await caught(refresh(first));
    expect(error).toBeInstanceOf(UnauthorizedException);
    expect(rows.has(sessionOf(first))).toBe(false);
    expect(history).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          endedReason: REFRESH_REUSE_ENDED_REASON,
        }),
      }),
    ]);
    // The thief's (or the owner's) successor is dead too.
    await expect(caught(refresh(second))).resolves.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('treats any older generation as reuse, whatever the window', async () => {
    const t0 = await signIn();
    const t1 = (await refresh(t0)).refreshToken!;
    await refresh(t1);
    // t0 is two generations old; the crossing-refresh allowance covers only the
    // immediately previous secret.
    await expect(caught(refresh(t0))).resolves.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(rows.has(sessionOf(t0))).toBe(false);
  });

  it('ends the Studio sessions derived from a reused session, and only those', async () => {
    const root = await signIn();
    const elsewhere = await signIn();
    const parent = rows.get(sessionOf(root));
    const child = await (service as any).issueRefreshToken(
      user.id,
      user.authVersion,
      req,
      60_000,
      prisma,
      parent,
    );
    await refresh(root);
    ageRotation(root);

    await caught(refresh(root));
    expect(rows.has(sessionOf(root))).toBe(false);
    expect(rows.has(sessionOf(child))).toBe(false);
    expect(history[0].where.id.in).toEqual(
      expect.arrayContaining([sessionOf(root), sessionOf(child)]),
    );
    // Another device of the same account is untouched.
    expect(rows.has(sessionOf(elsewhere))).toBe(true);
  });

  it.each([
    [
      'a random secret',
      (token: string) => `${sessionOf(token)}.${'ab'.repeat(32)}`,
    ],
    [
      'a tampered generation',
      (token: string) => {
        const secret = token.split('.')[1];
        return `${sessionOf(token)}.00000000${secret.slice(8)}`;
      },
    ],
  ])(
    'refuses %s for a live session without revoking it',
    async (_label, forge) => {
      const t0 = await signIn();
      const t1 = (await refresh(t0)).refreshToken!;
      await refresh(t1);
      const current = rows.get(sessionOf(t0)).tokenHash;
      ageRotation(t0);

      await expect(caught(refresh(forge(t1)))).resolves.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(rows.has(sessionOf(t0))).toBe(true);
      expect(rows.get(sessionOf(t0)).tokenHash).toBe(current);
      expect(history).toEqual([]);
    },
  );

  it('refuses a secret from another session or another account, revoking neither', async () => {
    const mine = await signIn();
    const theirs = await signIn(otherUser);
    await refresh(theirs);
    ageRotation(theirs);

    // Their consumed secret, presented against my session id.
    const crossed = `${sessionOf(mine)}.${theirs.split('.')[1]}`;
    await expect(caught(refresh(crossed))).resolves.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(rows.has(sessionOf(mine))).toBe(true);
    expect(rows.has(sessionOf(theirs))).toBe(true);
    expect(history).toEqual([]);
  });

  it.each([
    [
      'expired',
      (row: any) => {
        row.expiresAt = new Date(Date.now() - 1_000);
      },
    ],
    [
      'revoked',
      (row: any) => {
        row.riskState = 'REVOKED';
      },
    ],
  ])('refuses an %s session', async (_label, spoil) => {
    const token = await signIn();
    spoil(rows.get(sessionOf(token)));
    await expect(caught(refresh(token))).resolves.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('keeps sessions issued before the change working and moves them onto the lineage format', async () => {
    const token = await signIn();
    const legacySecret = 'cd'.repeat(32);
    const row = rows.get(sessionOf(token));
    row.tokenHash = (service as any).hashRefreshSecret(legacySecret);
    row.refreshGeneration = 0;

    const renewed = await refresh(`${sessionOf(token)}.${legacySecret}`);
    expect(rows.get(sessionOf(token)).refreshGeneration).toBe(1);
    // A rotated-away legacy secret carries no lineage tag: refused, not "reuse".
    ageRotation(token);
    await expect(
      caught(refresh(`${sessionOf(token)}.${legacySecret}`)),
    ).resolves.toBeInstanceOf(UnauthorizedException);
    expect(rows.has(sessionOf(token))).toBe(true);
    await expect(refresh(renewed.refreshToken!)).resolves.toMatchObject({
      accessToken: 'access-token',
    });
  });

  it('refuses a secret from before a password change as invalid, never as reuse', async () => {
    // A password change re-issues the session under the next account revision
    // (rotatePasswordSessionInTransaction). Emulated here on the row itself.
    const changer = {
      ...user,
      id: '33333333-3333-4333-8333-333333333333',
    };
    users.set(changer.id, changer);
    try {
      const before = await signIn(changer);
      const row = rows.get(sessionOf(before));
      const after = (service as any).mintRefreshSecret(
        row.id,
        row.refreshGeneration + 1,
        changer.authVersion + 1,
      );
      Object.assign(row, {
        tokenHash: (service as any).hashRefreshSecret(after),
        issuedAuthVersion: changer.authVersion + 1,
        refreshGeneration: row.refreshGeneration + 1,
        refreshRotatedAt: new Date(),
      });
      users.set(changer.id, {
        ...changer,
        authVersion: changer.authVersion + 1,
      });

      // Inside the crossing window: 401, not 409.
      const early = await caught(refresh(before));
      expect(early).toBeInstanceOf(UnauthorizedException);
      // After it: still 401, and the newly secured session survives.
      ageRotation(before);
      await expect(caught(refresh(before))).resolves.toBeInstanceOf(
        UnauthorizedException,
      );
      expect(rows.has(sessionOf(before))).toBe(true);
      expect(history).toEqual([]);
      await expect(refresh(`${row.id}.${after}`)).resolves.toMatchObject({
        accessToken: 'access-token',
      });
    } finally {
      users.delete(changer.id);
    }
  });

  it('never writes a secret or hash to the logs or the error', async () => {
    const t0 = await signIn();
    await refresh(t0);
    ageRotation(t0);
    const error: any = await caught(refresh(t0));
    const secret = t0.split('.')[1];
    const joined = logs.join('\n') + JSON.stringify(error.getResponse());
    expect(logs.some((line) => line.includes('reuse detected'))).toBe(true);
    expect(joined).not.toContain(secret);
    expect(joined).not.toContain('hmac1:');
  });
});
