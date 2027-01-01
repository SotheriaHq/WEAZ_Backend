import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EmailPriority, PasswordCredentialStatus, Prisma, Role, UserStatus } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { PasswordService } from 'src/auth/helper/password.service';
import type { EmailService } from 'src/email/email.service';
import { validatePasswordPolicy } from 'src/auth/helper/password-policy.helper';
import { lockSecurityAccount } from './lock-security-account';
import { validateOutboxBodySettings } from 'src/email/email-outbox-body';

/**
 * PRIVATE Stage B2b; no runtime controller/module/seed command imports it.
 * Separate opaque setup capability; never creates normal JWT/RefreshToken,
 * never activates the selected marker, and never grants role/action authority.
 * The verified first-factor + atomic activation is the remaining Stage B2c.
 */
type Purpose = 'PASSWORD_SETUP' | 'MAILBOX_VERIFY';
const purposePrefix: Record<Purpose, string> = { PASSWORD_SETUP: 'saspassword1', MAILBOX_VERIFY: 'sasmailbox1' };
const CAPABILITY_PREFIX = 'sascapability1';
const digest = (kind: string, raw: string) => createHash('sha256').update('aru:selected-sit:' + kind + ':v1:' + raw).digest('hex');
const denied = () => new UnauthorizedException('Invalid or expired selected account setup proof');
const neutral = { message: 'If the selected account is eligible, a setup proof will be sent.' };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function enabled() {
  return process.env.APP_ENV === 'sit' &&
    process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED === 'true' &&
    process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED === 'true' &&
    process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED === 'true' &&
    process.env.EMAIL_OUTBOX_ENCRYPT_BODIES === 'true';
}
function makeSecret(prefix: string) {
  const id = randomUUID();
  const token = prefix + '.' + id + '.' + randomBytes(32).toString('base64url');
  return { id, token, tokenHash: digest(prefix, token) };
}
function readSecret(prefix: string, token: string) {
  if (typeof token !== 'string') throw denied();
  const [actual, id, secret, extra] = token.split('.');
  if (actual !== prefix || !uuid.test(id ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(secret ?? '') || extra !== undefined) throw denied();
  return { id, tokenHash: digest(prefix, token) };
}

async function lockPendingBinding(tx: Prisma.TransactionClient, bindingId: string) {
  if (!enabled()) throw denied();
  const before = await tx.selectedSitSuperAdminBinding.findUnique({ where: { id: bindingId }, select: { userId: true } });
  if (!before) throw denied();
  await lockSecurityAccount(tx, before.userId);
  const binding = await tx.selectedSitSuperAdminBinding.findUnique({
    where: { id: bindingId }, include: { reservation: true, activation: true, revocation: true, user: { select: {
      id: true, role: true, status: true, email: true, username: true, authVersion: true, password: true,
      passwordCredentialStatus: true, mustResetPassword: true, isEmailVerified: true,
    } } },
  });
  const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  if (!binding || binding.userId !== before.userId || binding.state !== 'PENDING_QUARANTINE' || binding.activation || binding.revocation ||
      binding.expiresAt <= now || binding.reservation.expiresAt <= now ||
      binding.user.role !== Role.SuperAdmin || binding.user.status !== UserStatus.ACTIVE ||
      binding.user.email !== binding.reservation.normalizedEmail) throw denied();
  return { binding, user: binding.user, now };
}

/** Internal typed capability only; not a SecurityActor and cannot use normal MFA endpoints. */
export type SelectedSitSetupActor = Readonly<{
  purpose: 'SELECTED_SIT_SUPERADMIN_SETUP';
  bindingId: string;
  capabilityId: string;
  userId: string;
  authVersion: number;
  expiresAt: Date;
}>;

export async function lockSelectedSitSetupActor(tx: Prisma.TransactionClient, token: string) {
  const secret = readSecret(CAPABILITY_PREFIX, token);
  const before = await tx.selectedSitSuperAdminSetupCapability.findUnique({ where: { id: secret.id }, select: { bindingId: true } });
  if (!before) throw denied();
  const current = await lockPendingBinding(tx, before.bindingId);
  const cap = await tx.selectedSitSuperAdminSetupCapability.findUnique({ where: { id: secret.id } });
  if (!cap || cap.bindingId !== current.binding.id || cap.tokenHash !== secret.tokenHash ||
      cap.authVersion !== current.user.authVersion || cap.emailDigest !== digest('email', current.user.email) ||
      cap.revokedAt || cap.consumedAt || cap.expiresAt <= current.now ||
      current.user.mustResetPassword || current.user.passwordCredentialStatus !== PasswordCredentialStatus.ENABLED ||
      !current.user.password) throw denied();
  const actor: SelectedSitSetupActor = { purpose: 'SELECTED_SIT_SUPERADMIN_SETUP', bindingId: cap.bindingId,
    capabilityId: cap.id, userId: current.user.id, authVersion: cap.authVersion, expiresAt: cap.expiresAt };
  return { ...current, cap, actor };
}

type MailPort = Pick<EmailService, 'send' | 'canDeliverSelectedSitSetupProof'>;
type PasswordPort = Pick<PasswordService, 'hashPassword' | 'verifyPassword'>;
type Current = Awaited<ReturnType<typeof lockPendingBinding>>;

async function enqueueProof(tx: Prisma.TransactionClient, email: MailPort, current: Current,
  purpose: Purpose, capabilityId: string | null, capExpiry?: Date) {
  const { binding, user, now } = current;
  validateOutboxBodySettings();
  if (!email.canDeliverSelectedSitSetupProof(user.email)) throw denied();
  const recent = await tx.selectedSitSuperAdminSetupProof.count({ where: {
    bindingId: binding.id, purpose, issuedAt: { gt: new Date(now.getTime() - 15 * 60_000) },
  } });
  if (recent >= 3) throw new BadRequestException('Wait before requesting another selected setup proof');
  const secret = makeSecret(purposePrefix[purpose]);
  const expiresAt = new Date(Math.min(now.getTime() + 10 * 60_000, binding.expiresAt.getTime(), capExpiry?.getTime() ?? Infinity));
  if (expiresAt <= now) throw denied();
  await tx.selectedSitSuperAdminSetupProof.updateMany({ where: {
    bindingId: binding.id, purpose, consumedAt: null, revokedAt: null,
  }, data: { revokedAt: now } });
  await tx.selectedSitSuperAdminSetupProof.create({ data: {
    id: secret.id, tokenHash: secret.tokenHash, bindingId: binding.id, capabilityId, purpose,
    authVersion: user.authVersion, emailDigest: digest('email', user.email), issuedAt: now, expiresAt,
  } });
  // The existing auth.* outbox protection and transactional send are mandatory.
  // No immediate transport, raw proof return, query URL, credential logging or arbitrary recipient.
  const subject = purpose === 'PASSWORD_SETUP' ? 'ARU selected account password setup' : 'ARU selected account mailbox verification';
  const text = 'Use this one-time code only on the selected account setup screen: ' + secret.token + '. It expires shortly. Do not share it.';
  const result = await email.send(user.email, subject, '<p>' + text + '</p>', text, {
    recipientUserId: user.id, scenarioKey: purpose === 'PASSWORD_SETUP'
      ? 'auth.selected_sit_superadmin.password_setup' : 'auth.selected_sit_superadmin.mailbox_verify',
    priority: EmailPriority.P0_SECURITY, idempotencyKey: 'selected-setup-proof:' + secret.id,
    payloadJson: { selectedSetupProofId: secret.id, selectedSetupBindingId: binding.id,
      selectedSetupAuthVersion: user.authVersion, selectedSetupExpiresAtMs: expiresAt.getTime() },
  }, tx);
  if (result.dispatchStatus !== 'QUEUED') throw denied();
}
function validProof(proof: { bindingId: string; capabilityId: string | null; purpose: string; tokenHash: string; authVersion: number;
  emailDigest: string; consumedAt: Date | null; revokedAt: Date | null; expiresAt: Date } | null,
  current: Current, purpose: Purpose, tokenHash: string, capabilityId: string | null) {
  return Boolean(proof && proof.bindingId === current.binding.id && proof.capabilityId === capabilityId &&
    proof.purpose === purpose && proof.tokenHash === tokenHash && proof.authVersion === current.user.authVersion &&
    proof.emailDigest === digest('email', current.user.email) && !proof.consumedAt && !proof.revokedAt && proof.expiresAt > current.now);
}

// A selected setup may be restarted only after its abandoned pending factor is retired.
// The caller already owns the selected binding/security-account lock. Follow the immutable
// attempt to its exact same-binding capability; never sweep ordinary, verified or recovery factors.
async function retireAbandonedSelectedFactors(tx: Prisma.TransactionClient, current: Current, now: Date, capabilityId?: string) {
  const attempts = await tx.selectedSitSuperAdminSetupFactorAttempt.findMany({
    where: {
      confirmedAt: null, ...(capabilityId ? { capabilityId } : {}),
      capability: {
        bindingId: current.binding.id, consumedAt: null,
        OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }],
      },
    },
    select: { factorId: true, capabilityId: true },
  });
  for (const attempt of attempts) {
    await tx.securityFactor.updateMany({
      where: { id: attempt.factorId, userId: current.user.id, createdBySessionId: attempt.capabilityId,
        kind: 'TOTP', verifiedAt: null, revokedAt: null, replacesFactorId: null, recoveryRequestId: null },
      data: { revokedAt: now, secretCiphertext: null },
    });
  }
}

export class SelectedSitSuperAdminSetupStageB2b {
  constructor(private readonly prisma: PrismaService, private readonly password: PasswordPort, private readonly email: MailPort) {}

  async requestPasswordProof(rawEmail: string) {
    if (!enabled() || typeof rawEmail !== 'string') return neutral;
    const address = rawEmail.trim().toLowerCase();
    if (!address || address.length > 254) return neutral;
    try {
      await this.prisma.$transaction(async tx => {
        const selected = await tx.user.findUnique({ where: { email: address },
          select: { selectedSitSuperAdminBinding: { select: { id: true } } } });
        if (!selected?.selectedSitSuperAdminBinding) return;
        const current = await lockPendingBinding(tx, selected.selectedSitSuperAdminBinding.id);
        if (current.user.email !== address || await tx.securityFactor.count({ where: { userId: current.user.id, verifiedAt: { not: null }, revokedAt: null } })) return;
        await enqueueProof(tx, this.email, current, 'PASSWORD_SETUP', null);
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    } catch { /* neutral response; failed transactional email/DB leaves no proof */ }
    return neutral;
  }

  async confirmPasswordProof(rawProof: string, newPassword: string) {
    const secret = readSecret(purposePrefix.PASSWORD_SETUP, rawProof);
    return this.prisma.$transaction(async tx => {
      const before = await tx.selectedSitSuperAdminSetupProof.findUnique({ where: { id: secret.id }, select: { bindingId: true } });
      if (!before) throw denied();
      const current = await lockPendingBinding(tx, before.bindingId);
      const proof = await tx.selectedSitSuperAdminSetupProof.findUnique({ where: { id: secret.id } });
      if (!validProof(proof, current, 'PASSWORD_SETUP', secret.tokenHash, null) ||
          await tx.securityFactor.count({ where: { userId: current.user.id, verifiedAt: { not: null }, revokedAt: null } })) throw denied();
      validatePasswordPolicy(newPassword, { email: current.user.email, username: current.user.username });
      if (current.user.password && await this.password.verifyPassword(current.user.password, newPassword))
        throw new BadRequestException('Choose a different password');
      const password = await this.password.hashPassword(newPassword);
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      if (current.binding.expiresAt <= now || !proof || proof.expiresAt <= now) throw denied();
      const claim = await tx.selectedSitSuperAdminSetupProof.updateMany({ where: { id: secret.id, tokenHash: secret.tokenHash,
        consumedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } });
      if (claim.count !== 1) throw denied();
      await tx.selectedSitSuperAdminSetupCapability.updateMany({ where: { bindingId: current.binding.id, consumedAt: null, revokedAt: null },
        data: { revokedAt: now } });
      await retireAbandonedSelectedFactors(tx, current, now);
      await tx.selectedSitSuperAdminSetupProof.updateMany({ where: { bindingId: current.binding.id, consumedAt: null, revokedAt: null },
        data: { revokedAt: now } });
      await tx.refreshToken.deleteMany({ where: { userId: current.user.id } });
      const user = await tx.user.update({ where: { id: current.user.id }, data: {
        password, passwordCredentialStatus: PasswordCredentialStatus.ENABLED, mustResetPassword: false,
        // Password proof is not separate mailbox verification. Require explicit second proof.
        isEmailVerified: false, emailVerificationCode: null, emailVerificationFallbackCode: null,
        emailVerificationProofAuthVersion: null, authVersion: { increment: 1 },
      }, select: { authVersion: true } });
      const cap = makeSecret(CAPABILITY_PREFIX);
      const expiresAt = new Date(Math.min(now.getTime() + 15 * 60_000, current.binding.expiresAt.getTime()));
      await tx.selectedSitSuperAdminSetupCapability.create({ data: {
        id: cap.id, bindingId: current.binding.id, tokenHash: cap.tokenHash, authVersion: user.authVersion,
        emailDigest: digest('email', current.user.email), issuedAt: now, expiresAt,
      } });
      return { setupCapability: cap.token, expiresAt: expiresAt.toISOString(), next: 'VERIFY_MAILBOX' as const };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async requestMailboxProof(token: string) {
    await this.prisma.$transaction(async tx => {
      const current = await lockSelectedSitSetupActor(tx, token);
      if (current.user.isEmailVerified) throw denied();
      await enqueueProof(tx, this.email, current, 'MAILBOX_VERIFY', current.cap.id, current.cap.expiresAt);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return { message: 'Mailbox verification proof requested.' };
  }

  async confirmMailboxProof(token: string, rawProof: string) {
    const secret = readSecret(purposePrefix.MAILBOX_VERIFY, rawProof);
    return this.prisma.$transaction(async tx => {
      const current = await lockSelectedSitSetupActor(tx, token);
      const proof = await tx.selectedSitSuperAdminSetupProof.findUnique({ where: { id: secret.id } });
      if (current.user.isEmailVerified || !validProof(proof, current, 'MAILBOX_VERIFY', secret.tokenHash, current.cap.id)) throw denied();
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      if (current.binding.expiresAt <= now || current.cap.expiresAt <= now || !proof || proof.expiresAt <= now) throw denied();
      const claim = await tx.selectedSitSuperAdminSetupProof.updateMany({ where: {
        id: secret.id, tokenHash: secret.tokenHash, consumedAt: null, revokedAt: null, expiresAt: { gt: now },
      }, data: { consumedAt: now } });
      if (claim.count !== 1) throw denied();
      await tx.user.update({ where: { id: current.user.id }, data: {
        isEmailVerified: true, emailVerificationCode: null, emailVerificationFallbackCode: null,
        emailVerificationProofAuthVersion: null,
      } });
      return { next: 'ENROLL_FIRST_FACTOR' as const };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
  /** Cancel only the current opaque setup lease; no role/account mutation or ordinary session. */
  async cancel(token: string) {
    return this.prisma.$transaction(async tx => {
      const current = await lockSelectedSitSetupActor(tx, token);
      const count = await tx.selectedSitSuperAdminSetupCapability.updateMany({ where: { id: current.cap.id,
        bindingId: current.binding.id, authVersion: current.user.authVersion, consumedAt: null, revokedAt: null,
        expiresAt: { gt: current.now } }, data: { revokedAt: current.now } });
      if (count.count !== 1) throw denied();
      await retireAbandonedSelectedFactors(tx, current, current.now, current.cap.id);
      await tx.selectedSitSuperAdminSetupProof.updateMany({ where: { bindingId: current.binding.id,
        capabilityId: current.cap.id, consumedAt: null, revokedAt: null }, data: { revokedAt: current.now } });
      return { next: 'RESTART_SETUP' as const };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

}
