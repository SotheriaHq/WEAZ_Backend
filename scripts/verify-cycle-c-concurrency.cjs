const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID, randomBytes } = require('node:crypto');

const argValue = (flag) => {
  const index = process.argv.indexOf(flag);
  return index > 0 ? process.argv[index + 1] : undefined;
};
const envPath = argValue('--env');
require('dotenv').config({ quiet: true, ...(envPath ? { path: envPath } : {}) });
require('ts-node').register({ transpileOnly: true });
require('tsconfig-paths/register');

const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { AuthService } = require('../src/auth/auth.service');
const { PasswordService } = require('../src/auth/helper/password.service');
const {
  LoginLockoutService,
} = require('../src/auth/helper/login-lockout.service');
const { BrandStaffService } = require('../src/brands/staff/brand-staff.service');
const { JwtService } = require('@nestjs/jwt');
const bcrypt = require('bcrypt');
const {
  TokenService,
  REFRESH_REUSE_ENDED_REASON,
} = require('../src/auth/helper/general.helper');
const { resolveCurrentPrincipal } = require('../src/auth/access/current-principal');
const { EmailService } = require('../src/email/email.service');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const settle = (promise) =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({
      ok: false,
      status: error?.getStatus?.() ?? null,
      code:
        error?.getResponse?.()?.errors?.code ??
        error?.getResponse?.()?.code ??
        error?.code ??
        null,
      name: error?.constructor?.name,
      message: error?.message,
      body: error?.getResponse?.() ?? null,
    }),
  );
const quietLogger = { log() {}, warn() {}, error() {}, debug() {} };

function instrumentedPasswords() {
  const real = new PasswordService();
  const stats = { evaluations: 0, inFlight: 0, maxInFlight: 0 };
  const service = Object.create(real);
  service.verifyPassword = async (hash, plain) => {
    stats.evaluations += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      return await real.verifyPassword(hash, plain);
    } finally {
      stats.inFlight -= 1;
    }
  };
  service.reset = () =>
    Object.assign(stats, { evaluations: 0, inFlight: 0, maxInFlight: 0 });
  return { service, stats, real };
}

function buildAuthService(prisma, passwordService, sent = []) {
  const service = Object.create(AuthService.prototype);
  const loginLockout = new LoginLockoutService(prisma);
  loginLockout.logger = quietLogger;
  Object.assign(service, {
    prisma,
    passwordService,
    loginLockout,
    logger: quietLogger,
    notifications: {
      canSendScenarioEmail: async () => true,
      create: async () => ({}),
    },
    emailService: {
      getAppName: () => 'ARU',
      send: async (to, subject, html, text) => {
        sent.push({ to, text });
        return { dispatchStatus: 'SENT' };
      },
    },
  });
  return service;
}

function gatedTransactions(prisma, gate, reached) {
  return new Proxy(prisma, {
    get(target, key) {
      if (key === '$transaction') {
        return async (...args) => {
          reached.resolve();
          await gate;
          return target.$transaction(...args);
        };
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function createUser(prisma, overrides = {}) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `u${id.replaceAll('-', '').slice(0, 20)}`,
      email: `${id}@example.invalid`,
      type: 'REGULAR',
      ...overrides,
    },
  });
  return id;
}

const tally = (results) =>
  results.reduce((acc, r) => {
    const key = r.ok ? 'ok' : `${r.status}:${r.code}`;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

async function loginLeaseScenarios(prisma, cases) {
  const password = `Synthetic-${randomBytes(9).toString('hex')}`;
  const { service: passwords, stats, real } = instrumentedPasswords();
  const hash = await real.hashPassword(password);
  const auth = buildAuthService(prisma, passwords);

  const freshId = await createUser(prisma, { password: hash });
  const fresh = await prisma.user.findUniqueOrThrow({ where: { id: freshId } });
  passwords.reset();
  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      settle(auth.validateUser(fresh.email, 'wrong-password-guess')),
    ),
  );
  const after = await prisma.user.findUniqueOrThrow({ where: { id: freshId } });
  assert.equal(stats.maxInFlight, 1, 'password evaluations must never overlap');
  assert.ok(
    stats.evaluations >= 1 && stats.evaluations <= 3,
    `between 1 and 3 evaluations before the 60s lock, saw ${stats.evaluations}`,
  );
  assert.equal(after.failedLoginAttempts, stats.evaluations);
  assert.equal(results.filter((r) => r.ok).length, 0);
  assert.ok(
    results.every((r) => ['LOGIN_TEMPORARILY_LOCKED', 'INVALID_CREDENTIALS'].includes(r.code)),
    `unexpected outcome ${JSON.stringify(tally(results))}`,
  );
  cases.push({
    id: 'C01-01.a',
    claim: '12 simultaneous wrong passwords on one account: evaluations never overlap and stop at the lock',
    observed: {
      evaluations: stats.evaluations,
      maxConcurrentEvaluations: stats.maxInFlight,
      failedLoginAttempts: after.failedLoginAttempts,
      outcomes: tally(results),
    },
  });

  const edgeId = await createUser(prisma, {
    password: hash,
    failedLoginAttempts: 6,
    lastFailedLoginAt: new Date(),
  });
  const edge = await prisma.user.findUniqueOrThrow({ where: { id: edgeId } });
  passwords.reset();
  const edgeResults = await Promise.all(
    Array.from({ length: 10 }, () =>
      settle(auth.validateUser(edge.email, 'wrong-password-guess')),
    ),
  );
  const edgeAfter = await prisma.user.findUniqueOrThrow({ where: { id: edgeId } });
  assert.equal(stats.evaluations, 1, 'exactly one evaluation may spend the last attempt');
  assert.equal(edgeAfter.status, 'SUSPENDED');
  assert.equal(edgeAfter.failedLoginAttempts, 7);
  cases.push({
    id: 'C01-01.b',
    claim: 'account one failure from suspension, 10 simultaneous guesses: exactly one is evaluated, then the account is suspended',
    observed: {
      evaluations: stats.evaluations,
      status: edgeAfter.status,
      failedLoginAttempts: edgeAfter.failedLoginAttempts,
      outcomes: tally(edgeResults),
    },
  });

  const controlId = await createUser(prisma, {
    password: hash,
    failedLoginAttempts: 6,
    lastFailedLoginAt: new Date(),
  });
  const control = await prisma.user.findUniqueOrThrow({ where: { id: controlId } });
  const unclaimed = buildAuthService(prisma, passwords);
  unclaimed.loginLockout.claimPasswordEvaluation = async () => null;
  passwords.reset();
  await Promise.all(
    Array.from({ length: 10 }, () =>
      settle(unclaimed.validateUser(control.email, 'wrong-password-guess')),
    ),
  );
  assert.ok(stats.evaluations > 1, 'control must reproduce the pre-change overrun');
  cases.push({
    id: 'C01-01.control',
    claim: 'negative control: without the claim the same burst evaluates more guesses than the account had left',
    observed: {
      evaluations: stats.evaluations,
      maxConcurrentEvaluations: stats.maxInFlight,
    },
  });

  const staleId = await createUser(prisma, {
    password: hash,
    loginLockedUntil: new Date(Date.now() - 1000),
  });
  const stale = await prisma.user.findUniqueOrThrow({ where: { id: staleId } });
  const recovered = await settle(auth.validateUser(stale.email, password));
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  const staleAfter = await prisma.user.findUniqueOrThrow({ where: { id: staleId } });
  assert.equal(staleAfter.loginLockedUntil, null);
  cases.push({
    id: 'C01-01.d',
    claim: 'an expired lease does not block the next sign-in, and success leaves no lease behind',
    observed: {
      signedIn: recovered.ok,
      loginLockedUntil: staleAfter.loginLockedUntil,
    },
  });
}

async function codeAttemptScenarios(prisma, cases) {
  const { service: passwords, stats, real } = instrumentedPasswords();
  const auth = buildAuthService(prisma, passwords);
  const userId = await createUser(prisma);
  await prisma.userProfile.create({
    data: { userId, firstName: 'Synthetic', lastName: 'User' },
  });
  const code = '48151623';
  const codeRow = await prisma.emailLoginCode.create({
    data: {
      userId,
      purpose: 'PHONE_CHANGE',
      codeHash: await real.hashPassword(code),
      pendingValue: '+2348000000001',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });
  passwords.reset();
  const guesses = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      settle(auth.confirmPhoneChange(userId, String(10000000 + index))),
    ),
  );
  const afterGuesses = await prisma.emailLoginCode.findUniqueOrThrow({
    where: { id: codeRow.id },
  });
  assert.equal(stats.evaluations, 5, 'exactly the 5-attempt budget may be compared');
  assert.equal(afterGuesses.attempts, 5);
  assert.ok(afterGuesses.usedAt, 'the spent code is burnt');
  assert.equal(guesses.filter((g) => g.ok).length, 0);
  const late = await settle(auth.confirmPhoneChange(userId, code));
  assert.equal(late.ok, false, 'the right code no longer works once burnt');
  const profile = await prisma.userProfile.findUniqueOrThrow({ where: { userId } });
  assert.equal(profile.phoneNumber, null);
  cases.push({
    id: 'C03-01',
    claim: '20 simultaneous wrong guesses at one emailed code: exactly 5 comparisons, then the code is burnt and the right code fails',
    observed: {
      comparisons: stats.evaluations,
      attempts: afterGuesses.attempts,
      burnt: Boolean(afterGuesses.usedAt),
      correctCodeAfterwards: late.ok ? 'accepted' : 'rejected',
      phoneChanged: profile.phoneNumber !== null,
    },
  });

  const lastUserId = await createUser(prisma);
  await prisma.userProfile.create({
    data: { userId: lastUserId, firstName: 'Synthetic', lastName: 'User' },
  });
  const lastRow = await prisma.emailLoginCode.create({
    data: {
      userId: lastUserId,
      purpose: 'PHONE_CHANGE',
      codeHash: await real.hashPassword(code),
      pendingValue: '+2348000000002',
      attempts: 4,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });
  const finalAttempt = await settle(auth.confirmPhoneChange(lastUserId, code));
  const lastAfter = await prisma.emailLoginCode.findUniqueOrThrow({
    where: { id: lastRow.id },
  });
  const lastProfile = await prisma.userProfile.findUniqueOrThrow({
    where: { userId: lastUserId },
  });
  assert.equal(finalAttempt.ok, true, JSON.stringify(finalAttempt));
  assert.equal(lastAfter.attempts, 5);
  assert.ok(lastAfter.usedAt, 'the code is consumed by the successful attempt');
  assert.equal(lastProfile.phoneNumber, '+2348000000002');
  const replay = await settle(auth.confirmPhoneChange(lastUserId, code));
  assert.equal(replay.ok, false, 'a consumed code cannot be replayed');
  cases.push({
    id: 'C03-01.final-attempt',
    claim: 'the right code on the 5th and last permitted attempt succeeds once; the consumed code cannot be replayed',
    observed: {
      finalAttempt: finalAttempt.ok ? 'accepted' : `rejected (${finalAttempt.message})`,
      attempts: lastAfter.attempts,
      consumed: Boolean(lastAfter.usedAt),
      replay: replay.ok ? 'accepted' : 'rejected',
    },
  });
}


const proofSecrets = {
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  REFRESH_TOKEN_HASH_SECRET: randomBytes(32).toString('hex'),
};
const proofConfig = {
  get: (key, fallback) => proofSecrets[key] ?? fallback,
};
const mobileRequest = () => ({
  headers: { 'user-agent': 'cycle-c-proof', 'x-client-platform': 'mobile' },
  ip: '127.0.0.1',
  socket: {},
});
const discardResponse = () => ({ cookie() {}, clearCookie() {} });

function buildTokenService(client, warnings) {
  const service = new TokenService(new JwtService({}), client, proofConfig);
  Object.defineProperty(service, 'logger', {
    value: {
      ...quietLogger,
      warn: (message) => warnings?.push(String(message)),
      error: (message) => warnings?.push(String(message)),
    },
  });
  return service;
}

const secretOf = (token) => token.split('.')[1];
const sessionOf = (token) => token.split('.')[0];

async function refreshScenarios(prisma, otherPrisma, cases) {
  const warnings = [];
  const instanceA = buildTokenService(prisma, warnings);
  const instanceB = buildTokenService(otherPrisma, warnings);
  const signIn = async (userId, service = instanceA) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const issued = await service.generateTokens(user, mobileRequest(), discardResponse());
    return issued;
  };
  const refresh = (service, token) =>
    settle(service.refreshToken(token, mobileRequest(), discardResponse()));
  const sessionRow = (id) => prisma.refreshToken.findUnique({ where: { id } });
  const ageRotation = (id) =>
    prisma.refreshToken.update({
      where: { id },
      data: { refreshRotatedAt: new Date(Date.now() - 31_000) },
    });
  const issuedSecrets = [];
  const remember = (token) => {
    if (token) issuedSecrets.push(secretOf(token));
    return token;
  };

  {
    const userId = await createUser(prisma);
    const { refreshToken: t0 } = await signIn(userId);
    remember(t0);
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => refresh(i % 2 ? instanceB : instanceA, t0)),
    );
    const winners = results.filter((r) => r.ok);
    const row = await sessionRow(sessionOf(t0));
    assert.equal(winners.length, 1, `exactly one successor, saw ${JSON.stringify(tally(results))}`);
    assert.ok(
      results.filter((r) => !r.ok).every((r) => r.status === 409 && r.code === 'REFRESH_ROTATED'),
      `losers must get 409 REFRESH_ROTATED without a token, saw ${JSON.stringify(tally(results))}`,
    );
    assert.ok(row, 'a crossing refresh inside the race window keeps the session');
    assert.equal(row.refreshGeneration, 1);
    const successor = remember(winners[0].value.refreshToken);
    const next = await refresh(instanceB, successor);
    assert.equal(next.ok, true, JSON.stringify(next));
    remember(next.value.refreshToken);
    cases.push({
      id: 'D2-01',
      claim: '12 simultaneous refreshes of one token across two application instances: exactly one successor, the rest 409 without a token; the successor keeps working',
      observed: {
        outcomes: tally(results),
        generationAfter: row.refreshGeneration,
        successorRenews: next.ok,
      },
    });
  }

  {
    const userId = await createUser(prisma, { type: 'BRAND' });
    const first = await signIn(userId);
    remember(first.refreshToken);
    const otherDevice = await signIn(userId, instanceB);
    remember(otherDevice.refreshToken);
    const rotated = await refresh(instanceA, first.refreshToken);
    assert.equal(rotated.ok, true, JSON.stringify(rotated));
    const current = remember(rotated.value.refreshToken);
    const sessionId = sessionOf(current);
    const childToken = await prisma.$transaction(async (tx) => {
      const parent = await tx.refreshToken.findUniqueOrThrow({ where: { id: sessionId } });
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      return instanceA.issueRefreshToken(
        userId, user.authVersion, mobileRequest(), 86_400_000, tx, parent,
      );
    });
    remember(childToken);
    await ageRotation(sessionId);
    const replayed = await refresh(instanceB, first.refreshToken);
    const familyGone = !(await sessionRow(sessionId)) && !(await sessionRow(sessionOf(childToken)));
    const history = await prisma.securitySessionHistory.findMany({
      where: { id: { in: [sessionId, sessionOf(childToken)] } },
      select: { endedReason: true, endedAt: true },
    });
    const thiefRefresh = await refresh(instanceA, current);
    const claims = new JwtService({}).decode(rotated.value.accessToken);
    const accessAfter = await settle(resolveCurrentPrincipal(prisma, claims));
    const otherStillWorks = await refresh(instanceA, otherDevice.refreshToken);
    assert.equal(replayed.ok, false);
    assert.equal(replayed.status, 401);
    assert.ok(familyGone, 'reused session and its Studio child are ended');
    assert.equal(history.length, 2);
    assert.ok(
      history.every((h) => h.endedAt && h.endedReason === REFRESH_REUSE_ENDED_REASON),
      JSON.stringify(history),
    );
    assert.equal(thiefRefresh.ok, false, 'the successor dies with the family');
    assert.equal(accessAfter.ok, false, 'the access token bound to the ended session stops working');
    assert.equal(otherStillWorks.ok, true, 'another device of the account is untouched');
    remember(otherStillWorks.value?.refreshToken);
    cases.push({
      id: 'D2-02',
      claim: 'a consumed token replayed after the 30 s window ends the session and its Studio child, kills the live successor and its access token, records the reason, and leaves other devices signed in',
      observed: {
        replay: `${replayed.status} ${replayed.message}`,
        familyEnded: familyGone,
        historyReasons: history.map((h) => h.endedReason),
        successorRefresh: `${thiefRefresh.status} ${thiefRefresh.message}`,
        accessTokenAfter: accessAfter.ok ? 'accepted' : `${accessAfter.status} ${accessAfter.message}`,
        otherDeviceRefresh: otherStillWorks.ok ? 'renewed' : 'refused',
      },
    });
  }

  {
    const orderings = { reuseFirst: 0, refreshFirst: 0 };
    let survivors = 0;
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const userId = await createUser(prisma);
        const { refreshToken: t0 } = await signIn(userId);
        const step = await refresh(instanceA, t0);
        assert.equal(step.ok, true, JSON.stringify(step));
        const t1 = step.value.refreshToken;
        remember(t0);
        remember(t1);
        await ageRotation(sessionOf(t1));
        const [legit, reuse] = await Promise.all([
          refresh(instanceA, t1),
          refresh(instanceB, t0),
        ]);
        assert.equal(reuse.ok, false);
        assert.equal(await sessionRow(sessionOf(t1)), null, 'the session is ended either way');
        if (legit.ok) {
          orderings.refreshFirst += 1;
          remember(legit.value.refreshToken);
          const after = await refresh(instanceB, legit.value.refreshToken);
          if (after.ok) survivors += 1;
        } else {
          orderings.reuseFirst += 1;
        }
      }),
    );
    assert.equal(survivors, 0, 'no successor issued during the race survives containment');
    cases.push({
      id: 'D2-03',
      claim: '10 sessions where a stolen old token and the real current token are refreshed at once on two instances: every session ends and no issued successor survives',
      observed: { ...orderings, survivingSuccessors: survivors },
    });
  }

  {
    const userId = await createUser(prisma);
    const victim = await signIn(userId);
    remember(victim.refreshToken);
    const otherUserId = await createUser(prisma);
    const stranger = await signIn(otherUserId);
    remember(stranger.refreshToken);
    const victimSession = sessionOf(victim.refreshToken);
    const stepped = await refresh(instanceA, victim.refreshToken);
    assert.equal(stepped.ok, true);
    const live = remember(stepped.value.refreshToken);
    await ageRotation(victimSession);
    const tampered = Buffer.from(secretOf(victim.refreshToken), 'hex');
    tampered.writeUInt32BE(0xfffffff0, 0);
    const attempts = {
      randomSecret: await refresh(instanceB, `${victimSession}.${randomBytes(32).toString('hex')}`),
      tamperedGeneration: await refresh(instanceB, `${victimSession}.${tampered.toString('hex')}`),
      otherAccountsSecret: await refresh(instanceB, `${victimSession}.${secretOf(stranger.refreshToken)}`),
      unknownSession: await refresh(instanceB, `${randomUUID()}.${secretOf(live)}`),
      malformed: await refresh(instanceB, 'not-a-token'),
    };
    for (const [name, result] of Object.entries(attempts)) {
      assert.equal(result.ok, false, name);
      assert.equal(result.status, 401, `${name}: ${JSON.stringify(result)}`);
    }
    const victimAlive = await refresh(instanceA, live);
    const strangerAlive = await refresh(instanceA, stranger.refreshToken);
    assert.equal(victimAlive.ok, true, 'invalid tokens did not revoke the victim');
    assert.equal(strangerAlive.ok, true, 'a cross-account secret did not revoke its owner');
    remember(victimAlive.value.refreshToken);
    remember(strangerAlive.value.refreshToken);
    cases.push({
      id: 'D2-04',
      claim: 'random, tampered-generation, cross-account, unknown-session and malformed tokens are refused with 401 and revoke nobody',
      observed: {
        ...Object.fromEntries(
          Object.entries(attempts).map(([k, r]) => [k, `${r.status} ${r.message}`]),
        ),
        victimSessionStillRenews: victimAlive.ok,
        strangerSessionStillRenews: strangerAlive.ok,
      },
    });
  }

  {
    const userId = await createUser(prisma);
    const expiredSession = await signIn(userId);
    const revokedSession = await signIn(userId, instanceB);
    remember(expiredSession.refreshToken);
    remember(revokedSession.refreshToken);
    await prisma.refreshToken.update({
      where: { id: sessionOf(expiredSession.refreshToken) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await prisma.refreshToken.update({
      where: { id: sessionOf(revokedSession.refreshToken) },
      data: { riskState: 'REVOKED' },
    });
    const expired = await refresh(instanceA, expiredSession.refreshToken);
    const revoked = await refresh(instanceA, revokedSession.refreshToken);
    assert.equal(expired.status, 401);
    assert.equal(revoked.status, 401);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const legacyId = randomUUID();
    const legacySecret = randomBytes(32).toString('hex');
    await prisma.refreshToken.create({
      data: {
        id: legacyId,
        userId,
        tokenHash: await bcrypt.hash(legacySecret, 4),
        sessionVersion: 1,
        issuedAuthVersion: user.authVersion,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const legacyToken = `${legacyId}.${legacySecret}`;
    remember(legacyToken);
    const migrated = await refresh(instanceA, legacyToken);
    assert.equal(migrated.ok, true, JSON.stringify(migrated));
    remember(migrated.value.refreshToken);
    const legacyRow = await sessionRow(legacyId);
    assert.ok(legacyRow.tokenHash.startsWith('hmac1:'));
    assert.equal(legacyRow.refreshGeneration, 1);
    await ageRotation(legacyId);
    const legacyReplay = await refresh(instanceB, legacyToken);
    assert.equal(legacyReplay.status, 401);
    assert.ok(await sessionRow(legacyId), 'an unprovable legacy replay revokes nothing');
    const migratedRenews = await refresh(instanceB, migrated.value.refreshToken);
    assert.equal(migratedRenews.ok, true);
    remember(migratedRenews.value.refreshToken);
    cases.push({
      id: 'D2-05',
      claim: 'expired and revoked sessions are refused; an existing pre-lineage session survives the rollout, migrates on first refresh, and its old secret is refused without revoking',
      observed: {
        expired: `${expired.status} ${expired.message}`,
        revoked: `${revoked.status} ${revoked.message}`,
        legacyFirstRefresh: migrated.ok ? 'renewed' : 'refused',
        storedFormatAfter: legacyRow.tokenHash.split(':')[0],
        legacySecretReplay: `${legacyReplay.status} ${legacyReplay.message}`,
        sessionKeptAfterLegacyReplay: true,
      },
    });
  }

  {
    const userId = await createUser(prisma);
    const { refreshToken } = await signIn(userId);
    remember(refreshToken);
    const negative = await settle(
      prisma.$executeRawUnsafe(
        'UPDATE "RefreshToken" SET "refreshGeneration" = -1 WHERE "_id" = $1::uuid',
        sessionOf(refreshToken),
      ),
    );
    const idColumn = await prisma.$queryRaw`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'RefreshToken' AND column_name IN ('refreshGeneration', 'refreshRotatedAt')
      ORDER BY column_name`;
    assert.equal(negative.ok, false, 'negative generation is rejected by the database');
    assert.equal(idColumn.length, 2);
    cases.push({
      id: 'D2-06',
      claim: 'the migration adds the lineage columns and the database rejects a negative generation',
      observed: {
        columns: idColumn.map((c) => c.column_name),
        negativeGeneration: negative.ok ? 'accepted' : 'rejected by CHECK constraint',
      },
    });
  }

  {
    const logged = warnings.join('\n');
    const leaked = issuedSecrets.filter((secret) => logged.includes(secret));
    const stored = await prisma.refreshToken.findMany({ select: { tokenHash: true } });
    const storedRaw = issuedSecrets.filter((secret) =>
      stored.some((row) => row.tokenHash.includes(secret)),
    );
    assert.ok(warnings.some((w) => w.includes('Refresh token reuse detected')));
    assert.equal(leaked.length, 0, 'no refresh secret in logs');
    assert.equal(storedRaw.length, 0, 'no raw refresh secret stored');
    cases.push({
      id: 'D2-07',
      claim: 'reuse is logged as a security event with identifiers only; no issued refresh secret appears in logs or in stored rows',
      observed: {
        reuseEvents: warnings.filter((w) => w.includes('Refresh token reuse detected')).length,
        secretsChecked: issuedSecrets.length,
        secretsInLogs: leaked.length,
        rawSecretsStored: storedRaw.length,
      },
    });
  }
}


async function enumerationScenarios(prisma, cases) {
  const { service: passwords, stats, real } = instrumentedPasswords();
  const auth = buildAuthService(prisma, passwords);
  const password = `Synthetic-${randomBytes(9).toString('hex')}`;
  const hash = await real.hashPassword(password);
  const signIn = (email) =>
    settle(auth.login({ email, password: 'wrong-password-guess' }, { headers: {} }, {}));
  const burst = async (email, size) => {
    passwords.reset();
    const results = await Promise.all(Array.from({ length: size }, () => signIn(email)));
    return { results, evaluations: stats.evaluations, maxInFlight: stats.maxInFlight };
  };
  const codes = (results) => [...new Set(results.map((r) => `${r.status}:${r.code}`))].sort();

  const realId = await createUser(prisma, { password: hash });
  const realEmail = (await prisma.user.findUniqueOrThrow({ where: { id: realId } })).email;
  const unknownEmail = `nobody-${randomUUID()}@example.invalid`;
  const realFirst = await signIn(realEmail);
  const unknownFirst = await signIn(unknownEmail);
  assert.deepEqual(unknownFirst.body, realFirst.body);
  assert.equal(unknownFirst.status, realFirst.status);

  const realBurstId = await createUser(prisma, { password: hash });
  const realBurstEmail = (await prisma.user.findUniqueOrThrow({ where: { id: realBurstId } })).email;
  const realBurst = await burst(realBurstEmail, 12);
  const unknownBurst = await burst(`nobody-${randomUUID()}@example.invalid`, 12);
  assert.equal(unknownBurst.maxInFlight, 1, 'unknown-address evaluations never overlap');
  assert.ok(unknownBurst.evaluations >= 1 && unknownBurst.evaluations <= 3);
  assert.deepEqual(codes(unknownBurst.results), codes(realBurst.results));

  const edgeId = await createUser(prisma, {
    password: hash,
    failedLoginAttempts: 6,
    lastFailedLoginAt: new Date(),
  });
  const edgeEmail = (await prisma.user.findUniqueOrThrow({ where: { id: edgeId } })).email;
  const shadowEmail = `nobody-${randomUUID()}@example.invalid`;
  await prisma.loginIdentifierLockout.create({
    data: {
      identifierHash: auth.loginLockout.identifierKey(shadowEmail),
      failedAttempts: 6,
      lastFailedAt: new Date(),
    },
  });
  const realEdge = await burst(edgeEmail, 10);
  const shadowEdge = await burst(shadowEmail, 10);
  assert.equal(realEdge.evaluations, 1);
  assert.equal(shadowEdge.evaluations, 1);
  assert.deepEqual(codes(shadowEdge.results), codes(realEdge.results));
  const realLater = await signIn(edgeEmail);
  const shadowLater = await signIn(shadowEmail);
  assert.deepEqual(shadowLater.body, realLater.body);

  const rows = await prisma.loginIdentifierLockout.findMany({ select: { identifierHash: true } });
  assert.ok(rows.length >= 3);
  assert.ok(rows.every((r) => /^[a-f0-9]{64}$/.test(r.identifierHash)));
  assert.ok(!rows.some((r) => r.identifierHash.includes('@')));

  cases.push({
    id: 'D1-01',
    claim: 'password sign-in answers an unknown address exactly like a real account with a wrong password: same body, same lease (no overlapping evaluations), same lock and suspension sequence, under concurrency',
    observed: {
      firstFailureBodiesIdentical: true,
      firstFailureBody: realFirst.body,
      burst12: {
        realAccount: { evaluations: realBurst.evaluations, outcomes: tally(realBurst.results) },
        unknownAddress: {
          evaluations: unknownBurst.evaluations,
          maxConcurrentEvaluations: unknownBurst.maxInFlight,
          outcomes: tally(unknownBurst.results),
        },
      },
      lastAttemptBurst10: {
        realAccount: { evaluations: realEdge.evaluations, outcomes: tally(realEdge.results) },
        unknownAddress: { evaluations: shadowEdge.evaluations, outcomes: tally(shadowEdge.results) },
      },
      afterSuspensionBodiesIdentical: true,
      mirrorRowsHoldAddresses: false,
    },
  });
}


async function emailChangeNoticeScenarios(prisma, cases) {
  const { service: passwords, real } = instrumentedPasswords();
  const outbox = new EmailService({ get: (key, fallback) => (key === 'EMAIL_MODE' ? 'log_only' : fallback) }, prisma);
  Object.defineProperty(outbox, 'logger', { value: quietLogger });
  const recorded = [];
  const authWith = (client, interceptNotice) => {
    const auth = buildAuthService(client, passwords);
    auth.emailService = {
      getAppName: () => 'ARU',
      send: async (to, subject, html, text, options, tx) => {
        recorded.push({ to, html, text, scenario: options?.scenarioKey });
        const result = await outbox.send(to, subject, html, text, options, tx);
        if (interceptNotice && options?.scenarioKey === 'auth.email_change.requested') {
          throw new Error('synthetic outbox failure after insert');
        }
        return result;
      },
    };
    return auth;
  };
  const newAccount = async () => {
    const password = `Synthetic-${randomBytes(9).toString('hex')}`;
    const userId = await createUser(prisma, { password: await real.hashPassword(password) });
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return { userId, email, password };
  };
  const outboxFor = (userId) =>
    prisma.emailOutbox.findMany({
      where: { recipientUserId: userId },
      select: { recipientEmailSnapshot: true, scenarioKey: true, priority: true },
      orderBy: { createdAt: 'asc' },
    });

  const a = await newAccount();
  const requested = `new-${a.userId}@example.invalid`;
  const okRequest = await settle(authWith(prisma).requestEmailChange(a.userId, requested, a.password));
  assert.equal(okRequest.ok, true, JSON.stringify(okRequest));
  const aRows = await outboxFor(a.userId);
  const aUser = await prisma.user.findUniqueOrThrow({ where: { id: a.userId } });
  const notice = recorded.find((m) => m.scenario === 'auth.email_change.requested' && m.to === a.email);
  const confirmation = recorded.find((m) => m.scenario === 'auth.email_change.confirm' && m.to === requested);
  assert.deepEqual(
    aRows.map((r) => [r.recipientEmailSnapshot, r.scenarioKey, r.priority]),
    [
      [a.email, 'auth.email_change.requested', 'P0_SECURITY'],
      [requested, 'auth.email_change.confirm', 'P0_SECURITY'],
    ],
  );
  assert.equal(aUser.email, a.email, 'the address has not changed');
  assert.equal(aUser.pendingEmail, requested);
  assert.ok(notice && confirmation);
  const linkToken = /token=([^\s"&<]+)/.exec(confirmation.text)?.[1];
  assert.ok(linkToken);
  assert.ok(!notice.text.includes(linkToken) && !notice.html.includes(linkToken), 'no token in the notice');
  assert.ok(!/token=/.test(notice.text) && !/token=/.test(notice.html));
  assert.match(notice.text, /has not changed/i);

  const b = await newAccount();
  const failed = await settle(
    authWith(prisma, true).requestEmailChange(b.userId, `new-${b.userId}@example.invalid`, b.password),
  );
  const bUser = await prisma.user.findUniqueOrThrow({ where: { id: b.userId } });
  const bRows = await outboxFor(b.userId);
  assert.equal(failed.ok, false);
  assert.equal(bUser.pendingEmail, null);
  assert.equal(bUser.pendingEmailTokenHash, null);
  assert.equal(bRows.length, 0, 'the notice row rolled back and no confirmation was queued');

  const c = await newAccount();
  const gate = deferred();
  const reached = deferred();
  const racing = settle(
    authWith(gatedTransactions(prisma, gate.promise, reached)).requestEmailChange(
      c.userId,
      `new-${c.userId}@example.invalid`,
      c.password,
    ),
  );
  await reached.promise;
  await prisma.user.update({
    where: { id: c.userId },
    data: { authVersion: { increment: 1 } },
  });
  gate.resolve();
  const raced = await racing;
  const cUser = await prisma.user.findUniqueOrThrow({ where: { id: c.userId } });
  assert.equal(raced.ok, false);
  assert.equal(raced.status, 409);
  assert.equal(cUser.pendingEmail, null);
  assert.equal((await outboxFor(c.userId)).length, 0);

  cases.push({
    id: 'D3-01',
    claim: 'an email-change request queues a P0 notice to the current address (read from the account) in the same transaction as the pending change; the notice holds no token; if the notice cannot be queued, or a reset lands mid-request, nothing is recorded or sent',
    observed: {
      queued: aRows.map((r) => ({
        to: r.recipientEmailSnapshot === a.email ? 'current address' : 'requested address',
        scenario: r.scenarioKey,
        priority: r.priority,
      })),
      addressUnchangedUntilConfirmed: aUser.email === a.email,
      noticeContainsToken: false,
      outboxFailure: { request: failed.ok ? 'accepted' : 'refused', pendingChange: bUser.pendingEmail, rowsQueued: bRows.length },
      resetDuringRequest: { request: `${raced.status} ${raced.code}`, pendingChange: cUser.pendingEmail },
    },
  });
}

async function issuanceScenarios(prisma, cases) {
  const { service: passwords } = instrumentedPasswords();
  const auth = buildAuthService(prisma, passwords);
  // Production requests enqueue the message in the same transaction as the code.
  // Use the real local outbox writer, not the older immediate-delivery mock.
  const outbox = new EmailService({ get: (key, fallback) => (key === 'EMAIL_MODE' ? 'log_only' : fallback) }, prisma);
  Object.defineProperty(outbox, 'logger', { value: quietLogger });
  auth.emailService = outbox;
  const userId = await createUser(prisma, {
    password: null,
    passwordCredentialStatus: 'NOT_SET',
  });
  await prisma.authIdentity.create({
    data: { userId, provider: 'GOOGLE', providerSubject: `google-${userId}` },
  });
  const { email } = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const responses = await Promise.all(
    Array.from({ length: 10 }, () =>
      settle(auth.requestEmailLoginCode(email, 'PASSWORD_SETUP')),
    ),
  );
  const issued = await prisma.emailLoginCode.count({
    where: { userId, purpose: 'PASSWORD_SETUP' },
  });
  const live = await prisma.emailLoginCode.count({
    where: { userId, purpose: 'PASSWORD_SETUP', usedAt: null },
  });
  assert.ok(responses.every((r) => r.ok), JSON.stringify(tally(responses)));
  assert.equal(issued, 3, 'per-account issuance budget is exact under concurrency');
  assert.equal(live, 1, 'only the newest code is live');
  const queued = await prisma.emailOutbox.findMany({
    where: { recipientUserId: userId, scenarioKey: 'auth.email_login_code.password_setup' },
    select: { idempotencyKey: true, priority: true },
  });
  assert.equal(queued.length, 3, 'the actual transaction enqueues exactly one message per issued code');
  assert.equal(new Set(queued.map(row => row.idempotencyKey)).size, 3);
  assert.ok(queued.every(row => row.priority === 'P0_SECURITY'));
  assert.equal(new Set(responses.map((r) => r.value.message)).size, 1);
  cases.push({
    id: 'C03-02',
    claim: '10 simultaneous code requests for one account: 3 codes issued and 3 security mail outbox entries committed, 1 live, identical responses',
    observed: { issued, live, queued: queued.length, distinctResponses: 1 },
  });
}

async function emailChangeScenarios(prisma, cases) {
  const { service: passwords, real } = instrumentedPasswords();
  const sent = [];
  const auth = buildAuthService(prisma, passwords, sent);
  const password = `Synthetic-${randomBytes(9).toString('hex')}`;
  const userId = await createUser(prisma, {
    password: await real.hashPassword(password),
  });
  const original = (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email;
  const tokenFromLastMail = () =>
    decodeURIComponent(/token=([^\s"&<]+)/.exec(sent.at(-1).text)[1]);
  const currentEmail = async () =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email;

  await auth.requestEmailChange(userId, `a-${userId}@example.invalid`, password);
  const firstToken = tokenFromLastMail();
  await prisma.user.update({
    where: { id: userId },
    data: { authVersion: { increment: 1 } },
  });
  const retired = await settle(auth.confirmEmailChange(firstToken));
  assert.equal(retired.ok, false);
  assert.equal(await currentEmail(), original);

  await auth.requestEmailChange(userId, `b-${userId}@example.invalid`, password);
  const secondToken = tokenFromLastMail();
  const racingPrisma = new Proxy(prisma, {
    get(target, key) {
      if (key === 'user') {
        return new Proxy(target.user, {
          get(delegate, method) {
            if (method === 'findFirst') {
              return async (args) => {
                const row = await delegate.findFirst(args);
                await target.user.update({
                  where: { id: userId },
                  data: { authVersion: { increment: 1 } },
                });
                return row;
              };
            }
            const value = delegate[method];
            return typeof value === 'function' ? value.bind(delegate) : value;
          },
        });
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const raced = await settle(
    buildAuthService(racingPrisma, passwords, sent).confirmEmailChange(secondToken),
  );
  assert.equal(raced.ok, false);
  assert.equal(await currentEmail(), original);

  await auth.requestEmailChange(userId, `c-${userId}@example.invalid`, password);
  const applied = await settle(auth.confirmEmailChange(tokenFromLastMail()));
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const finalRow = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  assert.equal(finalRow.email, `c-${userId}@example.invalid`);
  assert.equal(finalRow.pendingEmailTokenHash, null);
  cases.push({
    id: 'C09-01',
    claim: 'an email-change link dies with a later password reset, including one that commits mid-confirmation; an untouched link still applies',
    observed: {
      afterReset: retired.ok ? 'applied' : `refused (${retired.message})`,
      resetDuringConfirmation: raced.ok ? 'applied' : `refused (${raced.message})`,
      untouchedLink: applied.ok ? 'applied' : 'refused',
    },
  });
}

// AUTH05: actual authority revocation in the existing ephemeral loopback DB;
// Google verifier and email transport are synthetic, never external.
async function emailChangeAuthorityScenarios(prisma, cases) {
  const { service: passwords, real } = instrumentedPasswords();
  const sent = [];
  const auth = buildAuthService(prisma, passwords, sent);
  const tokenService = buildTokenService(prisma, []);
  const password = `Synthetic-${randomBytes(9).toString('hex')}`;
  const hash = await real.hashPassword(password);
  const userId = await createUser(prisma, { password: hash, passwordCredentialStatus: 'ENABLED' });
  const initial = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  const nextEmail = `changed-${userId}@example.invalid`;
  const oldSubject = `old-google-${userId}`;
  const retainedSubject = `new-google-${userId}`;
  await prisma.authIdentity.createMany({ data: [
    { userId, provider: 'GOOGLE', providerSubject: oldSubject, email: initial.email, emailVerified: true },
    { userId, provider: 'GOOGLE', providerSubject: retainedSubject, email: nextEmail, emailVerified: true },
  ] });
  const signIn = (user) => tokenService.generateTokens(user, mobileRequest(), discardResponse());
  const first = await signIn(initial);
  const second = await signIn(initial);
  assert.notEqual(sessionOf(first.refreshToken), sessionOf(second.refreshToken));
  assert.equal(await prisma.refreshToken.count({ where: { userId } }), 2);
  const unrelatedId = await createUser(prisma);
  const unrelated = await prisma.user.findUniqueOrThrow({ where: { id: unrelatedId } });
  const unrelatedSession = await signIn(unrelated);
  await prisma.authIdentity.create({ data: { userId: unrelatedId, provider: 'GOOGLE', providerSubject: `other-${unrelatedId}`, email: unrelated.email, emailVerified: true } });
  const lastToken = () => decodeURIComponent(/token=([^\s"&<]+)/.exec(sent.at(-1).text)[1]);
  await auth.requestEmailChange(userId, nextEmail, password);
  assert.equal(await prisma.authIdentity.count({ where: { userId } }), 2);
  assert.equal(await prisma.refreshToken.count({ where: { userId } }), 2);
  const proof = lastToken();
  const applied = await settle(auth.confirmEmailChange(proof));
  assert.equal(applied.ok, true, 'verified synthetic email change applies');
  const confirmed = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  assert.equal(confirmed.email, nextEmail);
  assert.equal(confirmed.authVersion, initial.authVersion + 1);
  assert.equal(confirmed.isEmailVerified, true);
  assert.equal(confirmed.pendingEmailTokenHash, null);
  assert.equal(await prisma.authIdentity.count({ where: { userId, providerSubject: oldSubject } }), 0);
  assert.equal(await prisma.authIdentity.count({ where: { userId, providerSubject: retainedSubject } }), 1);
  assert.equal(await prisma.refreshToken.count({ where: { userId } }), 0);
  for (const token of [first, second]) {
    const invalidRefresh = await settle(tokenService.refreshToken(token.refreshToken, mobileRequest(), discardResponse()));
    const invalidAccess = await settle(resolveCurrentPrincipal(prisma, new JwtService({}).decode(token.accessToken)));
    assert.equal(invalidRefresh.ok, false, 'old refresh must fail');
    assert.equal(invalidRefresh.status, 401);
    assert.equal(invalidAccess.ok, false, 'old access must fail');
  }
  auth.googleTokenVerifier = { verifyIdToken: async () => ({ providerSubject: oldSubject, email: initial.email, emailVerified: true }) };
  auth.emailVerificationHelper = { issueVerificationToken: () => ({ token: 'unused-fixture-verification', stored: 'unused-fixture-verification', expiresAt: new Date() }) };
  auth.tokenService = tokenService;
  const oldGoogle = await settle(auth.googleAuth({ idToken: 'synthetic-provider-proof', intent: 'LOGIN' }, mobileRequest(), discardResponse()));
  assert.equal(oldGoogle.ok, false);
  assert.equal(oldGoogle.code, 'GOOGLE_LINK_REQUIRED');
  assert.equal(await prisma.refreshToken.count({ where: { userId } }), 0, 'unlinked Google cannot mint a session');
  assert.equal((await auth.validateUser(nextEmail, password))?.id, userId, 'verified new address retains working local recovery');
  assert.equal((await settle(auth.confirmEmailChange(proof))).ok, false, 'consumed confirmation cannot replay');
  const unrelatedRefresh = await settle(tokenService.refreshToken(unrelatedSession.refreshToken, mobileRequest(), discardResponse()));
  assert.equal(unrelatedRefresh.ok, true);
  assert.equal(await prisma.authIdentity.count({ where: { userId: unrelatedId } }), 1);
  cases.push({ id: 'AUTH05-01', claim: 'verified email change removes old linked Google, revokes both issued access and refresh sessions, preserves matching verified identity and unrelated account, and keeps local recovery', observed: { oldGoogleDenied: true, bothAccessDenied: true, bothRefreshDenied: true, matchingIdentityRetained: true, unrelatedSessionRetained: true, localRecoveryWorks: true, replayDenied: true, liveProviderCalls: 0 } });

  const lockedId = await createUser(prisma, { password: hash, passwordCredentialStatus: 'ENABLED' });
  const locked = await prisma.user.findUniqueOrThrow({ where: { id: lockedId } });
  await prisma.authIdentity.create({ data: { userId: lockedId, provider: 'GOOGLE', providerSubject: `recovery-google-${lockedId}`, email: locked.email, emailVerified: true } });
  const lockedDevice = await signIn(locked);
  await auth.requestEmailChange(lockedId, `blocked-${lockedId}@example.invalid`, password);
  const lockedProof = lastToken();
  // Model lost local recovery between request and confirmation inside this
  // disposable database; deliberately keep authority revision unchanged so
  // the explicit locked local-password guard is exercised, not token expiry.
  await prisma.user.update({ where: { id: lockedId }, data: { password: null, passwordCredentialStatus: 'NOT_SET' } });
  const rejected = await settle(auth.confirmEmailChange(lockedProof));
  assert.equal(rejected.ok, false);
  const after = await prisma.user.findUniqueOrThrow({ where: { id: lockedId } });
  assert.equal(after.email, locked.email);
  assert.equal(after.authVersion, locked.authVersion);
  assert.equal(await prisma.authIdentity.count({ where: { userId: lockedId } }), 1);
  assert.equal(await prisma.refreshToken.count({ where: { id: sessionOf(lockedDevice.refreshToken), userId: lockedId } }), 1);
  cases.push({ id: 'AUTH05-02', claim: 'confirmation without a still-working local recovery method refuses email/identity/session mutation', observed: { rejected: true, emailUnchanged: true, authorityUnchanged: true, linkedGoogleRetained: true, sessionRetained: true, liveProviderCalls: 0 } });
}

// AUTH01: actual signed-out verification and reset confirmation against the
// disposable database; pre-created synthetic identities and mocked mail only.
async function signedOutVerificationResetScenarios(prisma, cases) {
  const { service: passwords, real } = instrumentedPasswords();
  const sent = [];
  const notices = [];
  const auth = buildAuthService(prisma, passwords, sent);
  const { issueExpiringEmailToken } = require('../src/auth/email-link-policy');
  auth.notifications.create = async (recipient, type, input) => {
    notices.push({ recipient, type, input });
    return {};
  };
  auth.emailService.send = async (to, subject, html, text, options, tx) => {
    sent.push({ to, text, scenarioKey: options?.scenarioKey, transactional: Boolean(tx) });
    return { dispatchStatus: tx ? 'QUEUED' : 'SENT' };
  };
  const tokenService = buildTokenService(prisma, []);
  const principal = (accessToken) => resolveCurrentPrincipal(prisma, new JwtService({}).decode(accessToken));
  const issue = (user) => tokenService.generateTokens(user, mobileRequest(), discardResponse());
  const refresh = (token) => tokenService.refreshToken(token, mobileRequest(), discardResponse());
  const oldPassword = 'Synthetic-' + randomBytes(16).toString('hex');
  const oldHash = await real.hashPassword(oldPassword);
  const identities = [];
  for (const type of ['REGULAR', 'BRAND']) {
    const proof = issueExpiringEmailToken();
    const userId = await createUser(prisma, {
      type, password: oldHash, passwordCredentialStatus: 'ENABLED',
      isEmailVerified: false, emailVerificationCode: proof.stored,
      emailVerificationProofAuthVersion: 0,
    });
    const initial = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    identities.push({ type, userId, initial, proof, first: await issue(initial), second: await issue(initial) });
  }
  for (const fixture of identities) {
    const { type, userId, initial, proof, first, second } = fixture;
    const other = identities.find(x => x.userId !== userId);
    assert.notEqual(sessionOf(first.refreshToken), sessionOf(second.refreshToken));
    assert.equal((await principal(first.accessToken)).id, userId);
    assert.equal((await principal(second.accessToken)).type, type);
    const unrelatedCurrent = await prisma.user.findUniqueOrThrow({ where: { id: other.userId } });
    const unrelated = await issue(unrelatedCurrent);
    // Token-only confirmation receives no caller session or user ID.
    const noticeStart = notices.length;
    await auth.verifyEmailByToken(proof.token);
    const verified = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    assert.equal(verified.isEmailVerified, true);
    assert.equal(verified.emailVerificationCode, null);
    assert.equal(verified.emailVerificationFallbackCode, null);
    assert.equal((await settle(auth.verifyEmailByToken(proof.token))).ok, false);
    assert.deepEqual(notices.slice(noticeStart).map(x => ({ recipient: x.recipient, type: x.type, action: x.input.payload.action })),
      [{ recipient: userId, type: 'SIGNUP', action: 'EMAIL_VERIFIED' }]);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: other.userId } })).isEmailVerified,
      unrelatedCurrent.isEmailVerified, 'verification must not affect the other identity');
    const resetStart = sent.length;
    await auth.requestPasswordReset(initial.email);
    const matches = sent.slice(resetStart);
    assert.deepEqual(matches.map(x => ({ to: x.to, scenarioKey: x.scenarioKey, transactional: x.transactional })),
      [{ to: initial.email, scenarioKey: 'auth.password_reset', transactional: true }],
      'only the expected synthetic recipient is queued in the transaction');
    const match = /\btoken=([a-f0-9]{64})(?![a-f0-9])/.exec(matches[0].text ?? '');
    assert.ok(Boolean(match), 'synthetic reset message contains a proof');
    const resetToken = match[1];
    assert.equal((await auth.checkPasswordReset(resetToken)).usable, true);
    const nextPassword = 'Changed-!' + randomBytes(16).toString('hex');
    await auth.confirmPasswordReset(resetToken, nextPassword);
    assert.equal((await auth.checkPasswordReset(resetToken)).usable, false);
    assert.equal((await settle(auth.confirmPasswordReset(resetToken, nextPassword))).ok, false);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    assert.equal(after.authVersion, initial.authVersion + 1);
    assert.equal(after.isEmailVerified, true);
    assert.equal(await prisma.refreshToken.count({ where: { userId } }), 0);
    for (const token of [first, second]) {
      assert.equal((await settle(principal(token.accessToken))).ok, false);
      assert.equal((await settle(refresh(token.refreshToken))).ok, false);
    }
    const rejectedOldCredential = await settle(auth.validateUser(initial.email, oldPassword));
    assert.equal(rejectedOldCredential.ok, false, 'obsolete password cannot authenticate');
    assert.equal(rejectedOldCredential.status, 401, 'obsolete password is rejected as invalid credentials');
    const newIdentity = await auth.validateUser(initial.email, nextPassword);
    assert.equal(newIdentity?.id, userId);
    const newSession = await issue(after);
    assert.equal((await principal(newSession.accessToken)).id, userId);
    assert.equal((await principal(newSession.accessToken)).type, type);
    assert.equal((await principal(unrelated.accessToken)).id, other.userId);
    assert.equal((await settle(refresh(unrelated.refreshToken))).ok, true);
    cases.push({ id: 'AUTH01-VERIFY-RESET-' + type,
      claim: 'token-only verification and single-use password reset revoke two old sessions, preserve unrelated account and permit new credential',
      observed: { tokenOnlyVerification: true, verificationNotificationScoped: true, verificationReplayDenied: true,
        resetRequestMocked: true, resetReplayDenied: true, oldPasswordDenied: true, bothAccessDenied: true,
        bothRefreshDenied: true, unrelatedSessionRetained: true, newSessionRoleConfirmed: true, liveProviderCalls: 0 } });
  }
}

async function inviteScenarios(prisma, cases) {
  const ownerId = await createUser(prisma, { type: 'BRAND' });
  const brandId = randomUUID();
  await prisma.brand.create({
    data: { id: brandId, ownerId, name: 'Synthetic brand' },
  });
  const audit = { safeLog: async () => {}, safeLogInTransaction: async () => {} };
  const access = {
    resolveBrandIdFromBrandOrOwnerId: async () => brandId,
    assertCanManageStaff: async () => {},
    assertNotLastOwner: async () => {},
  };
  const email = { getAppName: () => 'ARU', send: async () => ({}) };
  const serviceFor = (client) =>
    new BrandStaffService(client, access, {}, email, audit);
  const freshInvite = async () => {
    const staffId = await createUser(prisma);
    const staff = await prisma.user.findUniqueOrThrow({ where: { id: staffId } });
    const token = randomBytes(24).toString('hex');
    const invite = await prisma.brandStaffInvite.create({
      data: {
        brandId,
        email: staff.email,
        role: 'CATALOG_MANAGER',
        tokenHash: sha256(token),
        invitedById: ownerId,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { staffId, token, invite };
  };
  const stateOf = async (invite, staffId) => ({
    status: (
      await prisma.brandStaffInvite.findUniqueOrThrow({ where: { id: invite.id } })
    ).status,
    member: Boolean(
      await prisma.brandMember.findUnique({
        where: { brandId_userId: { brandId, userId: staffId } },
      }),
    ),
  });

  {
    const { staffId, token, invite } = await freshInvite();
    const gate = deferred();
    const reached = deferred();
    const accepting = settle(
      serviceFor(gatedTransactions(prisma, gate.promise, reached)).acceptInvite(
        staffId,
        token,
      ),
    );
    await reached.promise;
    const cancelled = await settle(
      serviceFor(prisma).cancelInvite(ownerId, brandId, invite.id),
    );
    gate.resolve();
    const accepted = await accepting;
    const state = await stateOf(invite, staffId);
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(accepted.ok, false);
    assert.deepEqual(state, { status: 'CANCELLED', member: false });
    cases.push({
      id: 'C10-01.a',
      claim: 'owner cancels after the acceptance checks pass: acceptance is refused and no membership exists',
      observed: { accept: accepted.message, ...state },
    });
  }

  {
    const { staffId, token, invite } = await freshInvite();
    const gate = deferred();
    const reached = deferred();
    const cancelling = settle(
      serviceFor(gatedTransactions(prisma, gate.promise, reached)).cancelInvite(
        ownerId,
        brandId,
        invite.id,
      ),
    );
    await reached.promise;
    const accepted = await settle(serviceFor(prisma).acceptInvite(staffId, token));
    gate.resolve();
    const cancelled = await cancelling;
    const state = await stateOf(invite, staffId);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(cancelled.ok, false);
    assert.deepEqual(state, { status: 'ACCEPTED', member: true });
    cases.push({
      id: 'C10-01.b',
      claim: 'acceptance commits after the cancel read the invite: cancel is refused, the invite is not relabelled over an active membership',
      observed: { cancel: cancelled.message, ...state },
    });
  }

  const outcomes = { accepted: 0, cancelled: 0 };
  await Promise.all(
    Array.from({ length: 15 }, async () => {
      const { staffId, token, invite } = await freshInvite();
      await Promise.all([
        settle(serviceFor(prisma).acceptInvite(staffId, token)),
        settle(serviceFor(prisma).cancelInvite(ownerId, brandId, invite.id)),
      ]);
      const state = await stateOf(invite, staffId);
      assert.ok(
        (state.status === 'ACCEPTED' && state.member) ||
          (state.status === 'CANCELLED' && !state.member),
        `inconsistent invite state ${JSON.stringify(state)}`,
      );
      outcomes[state.status === 'ACCEPTED' ? 'accepted' : 'cancelled'] += 1;
    }),
  );
  cases.push({
    id: 'C10-01.c',
    claim: '15 invites with accept and cancel fired together: every invite ends ACCEPTED with a member or CANCELLED without one',
    observed: outcomes,
  });
}

async function migrate(testUrl, database) {
  const code = await new Promise((resolve, reject) => {
    let diagnostics = '';
    const child = spawn(
      process.execPath,
      ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      {
        cwd: path.resolve(__dirname, '..'),
        env: {
          ...process.env,
          DATABASE_URL: testUrl,
          THREADLY_PRISMA_SKIP_SEED: 'true',
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        diagnostics = (diagnostics + chunk.toString()).slice(-16000);
      });
    }
    child.once('error', reject);
    child.once('close', (exit) => {
      if (exit !== 0) {
        console.error(
          `Migration for ${database} exited ${exit}:\n` +
            diagnostics.replace(/postgres(?:ql)?:\/\/\S+/g, '[database-url-redacted]'),
        );
      }
      resolve(exit);
    });
  });
  assert.equal(code, 0, 'fresh schema migration must pass');
}

async function main() {
  const source = new URL(process.env.DATABASE_URL || '');
  assert(
    ['localhost', '127.0.0.1', '[::1]'].includes(source.hostname),
    'Loopback database required',
  );
  const database = `aru_cycle_c_${randomUUID().replaceAll('-', '')}`;
  const adminUrl = new URL(source);
  adminUrl.pathname = '/postgres';
  const testUrl = new URL(source);
  testUrl.pathname = `/${database}`;
  testUrl.searchParams.set('options', '-c timezone=UTC');
  const admin = new Client({ connectionString: adminUrl.toString() });
  const evidence = {
    checkedAt: new Date().toISOString(),
    database: 'ephemeral aru_cycle_c_<uuid> on loopback PostgreSQL, dropped afterwards',
    passed: false,
    cleanupPassed: false,
    cases: [],
  };
  let prisma;
  let otherPrisma;
  let created = false;
  await admin.connect();
  try {
    evidence.postgresVersion = (await admin.query('SHOW server_version')).rows[0]
      .server_version;
    await admin.query(`CREATE DATABASE "${database}"`);
    created = true;
    await migrate(testUrl.toString(), database);
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testUrl.toString() }),
    });
    const [{ name }] = await prisma.$queryRaw`SELECT current_database() AS name`;
    assert.match(name, /^aru_cycle_c_[a-f0-9]{32}$/);

    await loginLeaseScenarios(prisma, evidence.cases);
    await codeAttemptScenarios(prisma, evidence.cases);
    await issuanceScenarios(prisma, evidence.cases);
    await emailChangeScenarios(prisma, evidence.cases);
    await emailChangeAuthorityScenarios(prisma, evidence.cases);
    await signedOutVerificationResetScenarios(prisma, evidence.cases);
    await inviteScenarios(prisma, evidence.cases);

    otherPrisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: testUrl.toString() }),
    });
    await refreshScenarios(prisma, otherPrisma, evidence.cases);
    await enumerationScenarios(prisma, evidence.cases);
    await emailChangeNoticeScenarios(prisma, evidence.cases);
    evidence.passed = true;
  } catch (error) {
    evidence.error = String(error?.stack ?? error).replace(
      /postgres(?:ql)?:\/\/\S+/g,
      '[database-url-redacted]',
    );
    process.exitCode = 1;
  } finally {
    await prisma?.$disconnect().catch(() => {});
    await otherPrisma?.$disconnect().catch(() => {});
    if (created) {
      await admin
        .query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
        .catch(() => admin.query(`DROP DATABASE IF EXISTS "${database}"`));
      const left = await admin.query(
        'SELECT 1 FROM pg_database WHERE datname = $1',
        [database],
      );
      evidence.cleanupPassed = left.rowCount === 0;
    }
    await admin.end();
    const out = argValue('--out');
    if (out) await fs.writeFile(out, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.cleanupPassed) process.exitCode = 1;
  }
}

main();
