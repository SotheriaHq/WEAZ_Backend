import { createHash, randomUUID } from 'node:crypto';
import { isEmail } from 'class-validator';
import { Prisma, Role } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import { proposedSeedSlot } from './seeded-superadmin-bootstrap-policy.design';

/**
 * PRIVATE STAGE-A DESIGN ONLY. No controller, CLI, provider or runtime module imports this.
 * The trust booleans are design inputs, not authentication; the future protected
 * seed boundary must verify deployment and owner authority independently before use.
 * This reserves capacity and records immutable audit evidence. It creates NO User,
 * session, role, password, factor, activation, email, or account mutation.
 */
export type SeedReservationIntent = Readonly<{
  email: string;
  configuredCap: number;
  expiresAt: string;
  /** Personal action-time deadline, distinct from the selected account lifetime. */
  actionExpiresAt: string;
  nonceDigest: string;
  deploymentActorDigest: string;
  ownerAuthorityDigest: string;
}>;
type VerifiedSeedDesignAuthority = Readonly<{
  trustedDeploymentVerified: boolean;
  ownerAuthorizationVerified: boolean;
  ownerAuthorizedRequestDigest: string;
}>;

const DIGEST = /^[a-f0-9]{64}$/;
const denied = () => new Error('Selected SIT SuperAdmin reservation denied');

export function seedReservationDigest(intent: SeedReservationIntent): string {
  return createHash('sha256').update(JSON.stringify([
    'selected-sit-superadmin-reservation-v2', intent.email, intent.configuredCap,
    intent.expiresAt, intent.actionExpiresAt, intent.nonceDigest, intent.deploymentActorDigest, intent.ownerAuthorityDigest,
  ])).digest('hex');
}

export async function reserveSelectedSitSuperAdminStageA(
  prisma: PrismaService,
  intent: SeedReservationIntent,
  authority: VerifiedSeedDesignAuthority,
) {
  if (process.env.APP_ENV !== 'sit' || process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED !== 'true' ||
      authority.trustedDeploymentVerified !== true || authority.ownerAuthorizationVerified !== true ||
      typeof intent.email !== 'string' || intent.email !== intent.email.trim().toLowerCase() ||
      !isEmail(intent.email) || intent.email.length > 254 ||
      (intent.configuredCap !== 1 && intent.configuredCap !== 2) ||
      !DIGEST.test(intent.nonceDigest) || !DIGEST.test(intent.deploymentActorDigest) ||
      !DIGEST.test(intent.ownerAuthorityDigest) || !DIGEST.test(authority.ownerAuthorizedRequestDigest)) throw denied();
  const expiresAt = new Date(intent.expiresAt);
  const actionExpiresAt = new Date(intent.actionExpiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.toISOString() !== intent.expiresAt ||
      !Number.isFinite(actionExpiresAt.getTime()) || actionExpiresAt.toISOString() !== intent.actionExpiresAt || actionExpiresAt > expiresAt) throw denied();
  const requestDigest = seedReservationDigest(intent);
  if (requestDigest !== authority.ownerAuthorizedRequestDigest) throw denied();

  return prisma.$transaction(async tx => {
    // Shared capacity lock for future reviewed seed operations; this stage is not a global
    // identity reservation across ordinary signup/email-change paths. Recheck at actual bind.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(72681261231::bigint)::text AS lock`;
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (expiresAt <= now || expiresAt.getTime() - now.getTime() > 7_200_000 ||
        actionExpiresAt <= now || actionExpiresAt.getTime() - now.getTime() > 900_000) throw denied();

    const occupied = await tx.selectedSitSuperAdminReservation.findMany({ select: { slot: true } });
    const incumbentCount = await tx.user.count({ where: { role: Role.SuperAdmin, selectedSitSuperAdminBinding: { is: null } } });
    if (incumbentCount + occupied.length >= intent.configuredCap) throw denied();
    const occupiedSlots = occupied.map(r => r.slot);
    // Existing SuperAdmin identities (including inactive/dummy) count conservatively.
    // Do not attach a marker to an incumbent or mistake an expired reservation for free capacity.
    for (let n = 0; n < incumbentCount; n++) {
      const next = [1, 2].find(slot => slot <= intent.configuredCap && !occupiedSlots.includes(slot));
      if (next === undefined) throw denied();
      occupiedSlots.push(next);
    }

    const duplicate = await tx.selectedSitSuperAdminReservation.findFirst({
      where: { OR: [{ normalizedEmail: intent.email }, { requestDigest }, { nonceDigest: intent.nonceDigest }] },
      select: { id: true },
    });
    const existing = await tx.user.findFirst({
      where: { OR: [{ email: { equals: intent.email, mode: 'insensitive' } },
        { pendingEmail: { equals: intent.email, mode: 'insensitive' } }] },
      select: { id: true },
    });
    const pendingAdminEmail = await tx.adminEmailChangeRequest.findFirst({
      where: { newEmail: { equals: intent.email, mode: 'insensitive' }, status: { in: ['PENDING_VERIFICATION', 'PENDING_APPROVAL'] } },
      select: { id: true },
    });

    const slot = proposedSeedSlot({
      environment: process.env.APP_ENV ?? '', featureEnabled: true,
      configuredCap: intent.configuredCap, occupiedSlots,
      trustedDeploymentVerified: authority.trustedDeploymentVerified,
      ownerAuthorizationVerified: authority.ownerAuthorizationVerified,
      authorizationDigest: authority.ownerAuthorizedRequestDigest, requestDigest,
      nonceUnused: !duplicate, normalizedEmailAvailable: !existing && !duplicate,
      pendingEmailAvailable: !pendingAdminEmail,
    });
    if (slot === null) throw denied();

    const record = await tx.selectedSitSuperAdminReservation.create({
      data: { id: randomUUID(), slot, configuredCap: intent.configuredCap, normalizedEmail: intent.email,
        requestDigest, nonceDigest: intent.nonceDigest, deploymentActorDigest: intent.deploymentActorDigest,
        ownerAuthorityDigest: intent.ownerAuthorityDigest, issuedAt: now, expiresAt, state: 'UNBOUND_QUARANTINE' },
      select: { id: true, slot: true, state: true, expiresAt: true },
    });
    return record;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
