import type { PrismaService } from 'src/prisma/prisma.service';
import { createHash } from 'node:crypto';
import { lockSecurityAccount } from 'src/auth/access/lock-security-account';

const passwordScenario = 'auth.selected_sit_superadmin.password_setup';
const mailboxScenario = 'auth.selected_sit_superadmin.mailbox_verify';
const noticeScenario = 'auth.selected_sit_superadmin.factor_verified';
export function isSelectedSitSetupProofEmail(scenario: string): boolean {
  return scenario === passwordScenario || scenario === mailboxScenario;
}
export function isSelectedSitSetupEmail(scenario: string): boolean {
  return isSelectedSitSetupProofEmail(scenario) || scenario === noticeScenario;
}
type Outbox = { scenarioKey: string; recipientUserId: string | null; recipientEmailSnapshot: string;
  idempotencyKey: string | null; payloadJson: unknown };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const emailDigest = (email: string) => createHash('sha256').update('aru:selected-sit:email:v1:' + email).digest('hex');

/** Must run after claim and immediately before dispatch; no proof body is read here. */
export async function selectedSitSetupProofStillDeliverable(prisma: PrismaService, row: Outbox): Promise<boolean> {
  if (!isSelectedSitSetupEmail(row.scenarioKey) || process.env.APP_ENV !== 'sit' ||
      process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED !== 'true' ||
      process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED !== 'true' ||
      process.env.SELECTED_SIT_SUPERADMIN_SETUP_ENABLED !== 'true' ||
      process.env.EMAIL_OUTBOX_ENCRYPT_BODIES !== 'true' || !row.recipientUserId) return false;
  if (row.scenarioKey === noticeScenario) {
    if (process.env.SELECTED_SIT_SUPERADMIN_ACTIVATION_ENABLED !== 'true') return false;
    const meta = row.payloadJson as { activationId?: unknown; bindingId?: unknown; authVersion?: unknown; expiresAtMs?: unknown } | null;
    if (!meta || typeof meta.activationId !== 'string' || !uuid.test(meta.activationId) ||
        typeof meta.bindingId !== 'string' || !uuid.test(meta.bindingId) ||
        typeof meta.authVersion !== 'number' || !Number.isSafeInteger(meta.authVersion) ||
        typeof meta.expiresAtMs !== 'number' || !Number.isSafeInteger(meta.expiresAtMs) || meta.expiresAtMs <= Date.now() ||
        row.idempotencyKey !== 'selected-factor-verified:' + meta.activationId) return false;
    const id = meta.activationId;
    return prisma.$transaction(async tx => {
      const before = await tx.selectedSitSuperAdminActivation.findUnique({ where: { id }, select: { binding: { select: { userId: true } } } });
      if (!before || before.binding.userId !== row.recipientUserId) return false;
      await lockSecurityAccount(tx, before.binding.userId);
      const activation = await tx.selectedSitSuperAdminActivation.findUnique({ where: { id }, include: {
        binding: { include: { reservation: true, revocation: true, user: { select: { email: true, role: true, status: true, authVersion: true } } } },
      } });
      const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      return Boolean(activation && activation.bindingId === meta.bindingId && activation.authVersion === meta.authVersion &&
        activation.binding.userId === row.recipientUserId && !activation.binding.revocation &&
        activation.binding.expiresAt > now && activation.binding.expiresAt.getTime() === meta.expiresAtMs &&
        activation.binding.user.authVersion === meta.authVersion && activation.binding.user.role === 'SuperAdmin' &&
        activation.binding.user.status === 'ACTIVE' && activation.binding.user.email === activation.binding.reservation.normalizedEmail &&
        activation.binding.user.email === row.recipientEmailSnapshot);
    });
  }
  const meta = row.payloadJson as { selectedSetupProofId?: unknown; selectedSetupBindingId?: unknown;
    selectedSetupAuthVersion?: unknown; selectedSetupExpiresAtMs?: unknown } | null;
  if (!meta || typeof meta.selectedSetupProofId !== 'string' || !uuid.test(meta.selectedSetupProofId) ||
      typeof meta.selectedSetupBindingId !== 'string' || !uuid.test(meta.selectedSetupBindingId) ||
      typeof meta.selectedSetupAuthVersion !== 'number' || !Number.isSafeInteger(meta.selectedSetupAuthVersion) ||
      typeof meta.selectedSetupExpiresAtMs !== 'number' || !Number.isSafeInteger(meta.selectedSetupExpiresAtMs) ||
      meta.selectedSetupExpiresAtMs <= Date.now() || row.idempotencyKey !== 'selected-setup-proof:' + meta.selectedSetupProofId) return false;
  const proofId = meta.selectedSetupProofId;
  return prisma.$transaction(async tx => {
    const before = await tx.selectedSitSuperAdminSetupProof.findUnique({ where: { id: proofId }, select: { binding: { select: { userId: true } } } });
    if (!before || before.binding.userId !== row.recipientUserId) return false;
    await lockSecurityAccount(tx, before.binding.userId);
    const proof = await tx.selectedSitSuperAdminSetupProof.findUnique({ where: { id: proofId }, include: {
      capability: true, binding: { include: { reservation: true, activation: true, revocation: true, user: { select: {
        id: true, role: true, status: true, authVersion: true, email: true, isEmailVerified: true,
      } } } },
    } });
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (!proof || proof.bindingId !== meta.selectedSetupBindingId || proof.authVersion !== meta.selectedSetupAuthVersion ||
        proof.expiresAt.getTime() !== meta.selectedSetupExpiresAtMs || proof.expiresAt <= now ||
        proof.consumedAt || proof.revokedAt || proof.binding.state !== 'PENDING_QUARANTINE' || proof.binding.activation || proof.binding.revocation ||
        proof.binding.expiresAt <= now || proof.binding.reservation.expiresAt <= now ||
        proof.binding.userId !== row.recipientUserId || proof.binding.user.role !== 'SuperAdmin' ||
        proof.binding.user.status !== 'ACTIVE' || proof.binding.user.authVersion !== proof.authVersion ||
        proof.binding.user.email !== proof.binding.reservation.normalizedEmail ||
        proof.binding.user.email !== row.recipientEmailSnapshot || proof.emailDigest !== emailDigest(proof.binding.user.email)) return false;
    if (row.scenarioKey === passwordScenario) {
      return proof.purpose === 'PASSWORD_SETUP' && proof.capabilityId === null &&
        !(await tx.securityFactor.count({ where: { userId: proof.binding.userId, verifiedAt: { not: null }, revokedAt: null } }));
    }
    const cap = proof.capability;
    return proof.purpose === 'MAILBOX_VERIFY' && !proof.binding.user.isEmailVerified && !!cap &&
      cap.bindingId === proof.bindingId && cap.authVersion === proof.authVersion && cap.emailDigest === proof.emailDigest &&
      !cap.revokedAt && !cap.consumedAt && cap.expiresAt > now;
  });
}
