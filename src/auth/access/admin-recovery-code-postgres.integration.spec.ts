import { randomUUID, randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Secret, TOTP } from 'otpauth';
import { withUtcDatabaseUrl } from 'src/prisma/database-connection';
import { StrongAuthenticationService } from './strong-authentication.service';
import { encryptFactor, secretDigest } from './security-factor-crypto';
import type { SecurityActor } from './security-actor';

const integration = process.env.RUN_ADMIN_RECOVERY_CODE_PG_TESTS === '1' ? describe : describe.skip;

integration('Admin step-up recovery codes against disposable PostgreSQL', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: StrongAuthenticationService;
  const config = new ConfigService({ SECURITY_FACTOR_ENCRYPTION_KEY: randomBytes(32).toString('base64') });

  beforeAll(() => {
    const url = new URL(process.env.ADMIN_RECOVERY_CODE_TEST_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        !/^\/wiez_admin_recovery_validation_\d+_\d+$/.test(url.pathname)) {
      throw new Error('Recovery-code integration requires a dedicated disposable local database');
    }
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: withUtcDatabaseUrl(url.toString()) }) } as any);
    service = new StrongAuthenticationService(prisma as any, config, {} as any, {} as any);
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  async function fixture() {
    const id = randomUUID(), sid = randomUUID(), factorId = randomUUID();
    const actor: SecurityActor = { id, sid, role: Role.Admin, authVersion: 1 };
    const secret = new Secret({ size: 20 });
    const code = randomBytes(16).toString('hex').toUpperCase();
    const now = new Date();
    await prisma.user.create({ data: { id, username: 'fixture-' + id, email: id + '@example.test',
      role: Role.Admin, authVersion: 1, isEmailVerified: true } });
    await prisma.refreshToken.create({ data: { id: sid, userId: id, tokenHash: secretDigest(randomUUID()),
      sessionVersion: 1, issuedAuthVersion: 1, expiresAt: new Date(Date.now() + 300_000) } });
    await prisma.securityFactor.create({ data: { id: factorId, userId: id, createdBySessionId: sid, kind: 'TOTP',
      label: 'synthetic', verifiedAt: now, secretCiphertext: encryptFactor(config, id, factorId, secret.base32) } });
    await prisma.securityRecoveryCode.create({ data: { userId: id, factorId, codeHash: secretDigest('wiez:recovery:' + id + ':' + code) } });
    return { actor, secret, code };
  }

  async function challenge(actor: SecurityActor) {
    const row = await prisma.securityStepUpChallenge.create({ data: {
      userId: actor.id, sessionId: actor.sid, authVersion: actor.authVersion,
      operationDigest: 'synthetic-read-' + randomUUID(), method: 'GET', route: '/admin/disputes',
      sensitivity: 'SENSITIVE_READ', nonce: randomUUID(), expiresAt: new Date(Date.now() + 300_000),
    } });
    return row.id;
  }

  const count = async (actor: SecurityActor) => (await service.status(actor)).recoveryCodesRemaining;

  it('consumes exactly once under concurrent valid challenges; rejects same-code replay and another account', async () => {
    const first = await fixture(), other = await fixture();
    const own = await challenge(first.actor), second = await challenge(first.actor);
    const foreign = await challenge(other.actor);
    expect(await count(first.actor)).toBe(1);
    await expect(service.verify(other.actor, foreign, { recoveryCode: first.code })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.verify({ ...other.actor, sid: first.actor.sid }, own, { recoveryCode: first.code })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(await count(first.actor)).toBe(1);
    expect(await count(other.actor)).toBe(1);
    const results = await Promise.allSettled([
      service.verify(first.actor, own, { recoveryCode: first.code }),
      service.verify(first.actor, second, { recoveryCode: first.code }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(await count(first.actor)).toBe(0);
    expect(await count(other.actor)).toBe(1);
    const replay = await challenge(first.actor);
    await expect(service.verify(first.actor, replay, { recoveryCode: first.code })).rejects.toBeInstanceOf(BadRequestException);
    const rows = await prisma.securityStepUpChallenge.findMany({ where: { id: { in: [own, second] }, verifiedAt: { not: null } } });
    expect(rows).toHaveLength(1);
  });

  it('valid TOTP verifies a challenge without consuming recovery codes', async () => {
    const { actor, secret } = await fixture();
    const id = await challenge(actor);
    const totp = new TOTP({ issuer: 'ARU', label: 'synthetic', algorithm: 'SHA1', digits: 6, period: 30, secret });
    await expect(service.verify(actor, id, { code: totp.generate() })).resolves.toMatchObject({ verified: true });
    expect(await count(actor)).toBe(1);
  });

  it('rolls back code consumption, attempt count and challenge if downstream session authority update fails', async () => {
    const { actor, code } = await fixture();
    const id = await challenge(actor);
    const failure = jest.spyOn(service as any, 'markStrong').mockRejectedValueOnce(new Error('synthetic downstream failure'));
    try {
      await expect(service.verify(actor, id, { recoveryCode: code })).rejects.toThrow('synthetic downstream failure');
    } finally { failure.mockRestore(); }
    expect(await count(actor)).toBe(1);
    expect(await prisma.securityStepUpChallenge.findUnique({ where: { id } })).toMatchObject({ attempts: 0, usedAt: null, verifiedAt: null });
    expect(await prisma.refreshToken.findUnique({ where: { id: actor.sid } })).toMatchObject({ strongAuthenticatedAt: null });
    await expect(service.verify(actor, id, { recoveryCode: code })).resolves.toMatchObject({ verified: true });
    expect(await count(actor)).toBe(0);
  });
});
