import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { EmailPriority, Prisma } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { EmailService } from 'src/email/email.service';
import type { PasswordService } from 'src/auth/helper/password.service';
import { decryptFactor, encryptFactor, secretDigest } from './security-factor-crypto';
import { lockSecurityAccount } from './lock-security-account';
import { lockSelectedSitSetupActor } from './seeded-superadmin-setup.stage-b2b';

/**
 * Private B2c TOTP only. No normal SecurityActor, JWT, RefreshToken, generic MFA
 * route, or runtime module imports this. The owner uses real setup and factor
 * proofs through a future reviewed dedicated UI/controller, then signs in anew.
 */
const denied = () => new UnauthorizedException('Invalid or expired selected account factor setup');
const enabled = () => process.env.APP_ENV === 'sit' && process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED === 'true';
const totp = (secret: string, label = 'ARU') => new TOTP({ issuer: 'ARU', label, algorithm: 'SHA1', digits: 6,
  period: 30, secret: Secret.fromBase32(secret) });

type Current = Awaited<ReturnType<typeof lockSelectedSitSetupActor>>;
type PasswordPort = Pick<PasswordService, 'verifyPassword'>;
type EmailPort = Pick<EmailService, 'send' | 'canDeliverSelectedSitSetupProof'>;

async function requireFirstFactorProof(tx: Prisma.TransactionClient, current: Current, password: string, passwords: PasswordPort) {
  const { user, cap, binding } = current;
  if (!enabled() || !user.isEmailVerified || typeof password !== 'string' || !user.password ||
      !await passwords.verifyPassword(user.password, password) ||
      !(await tx.selectedSitSuperAdminSetupProof.findFirst({ where: {
        bindingId: binding.id, capabilityId: cap.id, purpose: 'MAILBOX_VERIFY', authVersion: user.authVersion,
        emailDigest: cap.emailDigest, consumedAt: { not: null }, revokedAt: null,
      }, select: { id: true } })) ||
      await tx.securityFactor.count({ where: { userId: user.id, verifiedAt: { not: null }, revokedAt: null } })) throw denied();
}

export class SelectedSitSuperAdminFirstFactorStageB2c {
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService,
    private readonly passwords: PasswordPort, private readonly email: EmailPort) {}

  async beginTotp(token: string, password: string) {
    return this.prisma.$transaction(async tx => {
      const current = await lockSelectedSitSetupActor(tx, token);
      await requireFirstFactorProof(tx, current, password, this.passwords);
      if (await tx.selectedSitSuperAdminSetupFactorAttempt.findUnique({ where: { capabilityId: current.cap.id }, select: { id: true } })) throw denied();
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      const expiresAt = new Date(Math.min(now.getTime() + 600_000, current.cap.expiresAt.getTime(), current.binding.expiresAt.getTime()));
      if (expiresAt <= now) throw denied();
      const factorId = randomUUID();
      const secret = new Secret({ size: 20 }).base32;
      const sealed = encryptFactor(this.config, current.user.id, factorId, secret);
      // The existing SecurityFactor.createdBySessionId is a scalar; it binds this pending factor to opaque cap ID,
      // never to an ordinary refresh session. Normal MFA endpoints are guarded by normal principal resolution.
      await tx.securityFactor.create({ data: { id: factorId, userId: current.user.id, kind: 'TOTP',
        label: 'Authenticator app', createdBySessionId: current.cap.id, secretCiphertext: sealed, expiresAt } });
      await tx.selectedSitSuperAdminSetupFactorAttempt.create({ data: {
        id: randomUUID(), capabilityId: current.cap.id, factorId, issuedAt: now, expiresAt,
      } });
      return { factorId, secret, uri: totp(secret, current.user.username).toString(),
        expiresInSeconds: Math.floor((expiresAt.getTime() - now.getTime()) / 1000) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async confirmTotp(token: string, factorId: string, code: string, password: string) {
    const result = await this.prisma.$transaction(async tx => {
      const current = await lockSelectedSitSetupActor(tx, token);
      await requireFirstFactorProof(tx, current, password, this.passwords);
      const attempt = await tx.selectedSitSuperAdminSetupFactorAttempt.findUnique({ where: { capabilityId: current.cap.id } });
      const factor = await tx.securityFactor.findFirst({ where: {
        id: factorId, userId: current.user.id, kind: 'TOTP', createdBySessionId: current.cap.id,
        revokedAt: null, verifiedAt: null, replacesFactorId: null, recoveryRequestId: null,
      } });
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      if (!attempt || attempt.factorId !== factorId || attempt.confirmedAt || attempt.attempts >= 5 || attempt.expiresAt <= now ||
          !factor?.secretCiphertext || !factor.expiresAt || factor.expiresAt <= now || current.cap.expiresAt <= now ||
          current.binding.expiresAt <= now || current.binding.activation || current.binding.revocation) throw denied();
      const increment = await tx.selectedSitSuperAdminSetupFactorAttempt.updateMany({ where: {
        id: attempt.id, attempts: attempt.attempts, confirmedAt: null, expiresAt: { gt: now },
      }, data: { attempts: { increment: 1 } } });
      if (increment.count !== 1) throw denied();
      // Invalid code attempts commit their increment but never any factor/activation change.
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
      const verifier = totp(decryptFactor(this.config, current.user.id, factor.id, factor.secretCiphertext));
      const delta = verifier.validate({ token: code, timestamp: now.getTime(), window: 1 });
      const step = delta === null ? null : BigInt(verifier.counter({ timestamp: now.getTime() }) + delta);
      if (step === null || step <= factor.lastUsedStep) return null;
      if (!this.email.canDeliverSelectedSitSetupProof(current.user.email) ||
          await tx.securityRecoveryCode.count({ where: { userId: current.user.id } })) throw denied();

      const verified = await tx.securityFactor.updateMany({ where: {
        id: factor.id, userId: current.user.id, createdBySessionId: current.cap.id, verifiedAt: null, revokedAt: null,
        lastUsedStep: factor.lastUsedStep, expiresAt: { gt: now },
      }, data: { verifiedAt: now, expiresAt: null, lastUsedStep: step } });
      if (verified.count !== 1) throw denied();
      const confirmed = await tx.selectedSitSuperAdminSetupFactorAttempt.updateMany({ where: { id: attempt.id, confirmedAt: null },
        data: { confirmedAt: now } });
      if (confirmed.count !== 1) throw denied();
      const claim = await tx.selectedSitSuperAdminSetupCapability.updateMany({ where: {
        id: current.cap.id, authVersion: current.user.authVersion, consumedAt: null, revokedAt: null, expiresAt: { gt: now },
      }, data: { consumedAt: now } });
      if (claim.count !== 1) throw denied();
      const activation = await tx.selectedSitSuperAdminActivation.create({ data: {
        id: randomUUID(), bindingId: current.binding.id, capabilityId: current.cap.id,
        factorId: factor.id, authVersion: current.user.authVersion, activatedAt: now,
      } });
      const recoveryCodes = Array.from({ length: 10 }, () => randomBytes(16).toString('hex').toUpperCase().match(/.{4}/g)!.join('-'));
      await tx.securityRecoveryCode.createMany({ data: recoveryCodes.map(value => ({ id: randomUUID(), userId: current.user.id,
        factorId: factor.id, codeHash: secretDigest('wiez:recovery:' + current.user.id + ':' + value.replaceAll('-', '')) })) });
      await tx.selectedSitSuperAdminSetupProof.updateMany({ where: { bindingId: current.binding.id, consumedAt: null, revokedAt: null },
        data: { revokedAt: now } });
      await tx.refreshToken.deleteMany({ where: { userId: current.user.id } });
      await tx.securityFactor.deleteMany({ where: { userId: current.user.id, verifiedAt: null } });
      const notice = 'Your selected ARU SIT account authenticator was verified. Sign in again to continue. Do not share recovery codes.';
      const queued = await this.email.send(current.user.email, 'Your ARU selected account security changed',
        '<p>' + notice + '</p>', notice, { recipientUserId: current.user.id,
          scenarioKey: 'auth.selected_sit_superadmin.factor_verified', priority: EmailPriority.P0_SECURITY,
          idempotencyKey: 'selected-factor-verified:' + activation.id,
          payloadJson: { activationId: activation.id, bindingId: current.binding.id, authVersion: current.user.authVersion,
            expiresAtMs: current.binding.expiresAt.getTime() },
        }, tx);
      if (queued.dispatchStatus !== 'QUEUED') throw denied();
      // Only the actual user receives these via protected setup UI; no auth cookies or tokens issued.
      return { next: 'SIGN_IN_AGAIN' as const, expiresAt: current.binding.expiresAt.toISOString(), recoveryCodes };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!result) throw new BadRequestException('Invalid authenticator code');
    return result;
  }
}

/** Private source only: owner-authorized selected identity revocation, not a role retirement or deletion. */
export async function revokeSelectedSitSuperAdminStageB2c(prisma: PrismaService, input: {
  bindingId: string; ownerAuthorizationDigest: string; reasonDigest: string; trustedDeploymentVerified: boolean; ownerAuthorizationVerified: boolean;
}) {
  const digest = /^[a-f0-9]{64}$/;
  const expected = createHash('sha256').update(JSON.stringify(['selected-sit-revoke-v1', input.bindingId, input.reasonDigest])).digest('hex');
  if (!enabled() || input.trustedDeploymentVerified !== true || input.ownerAuthorizationVerified !== true || !digest.test(input.reasonDigest) || input.ownerAuthorizationDigest !== expected) throw denied();
  return prisma.$transaction(async tx => {
    const binding = await tx.selectedSitSuperAdminBinding.findUnique({ where: { id: input.bindingId } });
    if (!binding) throw denied();
    await lockSecurityAccount(tx, binding.userId);
    const existing = await tx.selectedSitSuperAdminRevocation.findUnique({ where: { bindingId: binding.id } });
    if (existing) return { revokedAt: existing.revokedAt };
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const record = await tx.selectedSitSuperAdminRevocation.create({ data: { id: randomUUID(), bindingId: binding.id,
      revokedAt: now, ownerAuthorizationDigest: input.ownerAuthorizationDigest } });
    await tx.user.update({ where: { id: binding.userId }, data: { authVersion: { increment: 1 } } });
    await tx.refreshToken.deleteMany({ where: { userId: binding.userId } });
    await tx.selectedSitSuperAdminSetupCapability.updateMany({ where: { bindingId: binding.id, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    await tx.selectedSitSuperAdminSetupProof.updateMany({ where: { bindingId: binding.id, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    return { revokedAt: record.revokedAt };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
