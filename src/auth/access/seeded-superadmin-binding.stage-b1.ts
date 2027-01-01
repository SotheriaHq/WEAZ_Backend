import { randomUUID } from 'node:crypto';
import { Prisma, Role, UserStatus, UserType, PasswordCredentialStatus } from '@prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import { seedReservationDigest, type SeedReservationIntent } from './seeded-superadmin-reservation.stage-a';

/**
 * PRIVATE STAGE B1 ONLY; no CLI/controller/module imports this. This cannot authenticate
 * the owner/deployer. Those verified inputs must eventually come from a protected
 * deployment boundary. This never emits a credential or activates a principal.
 * A bound row is permanently quarantined in this subphase.
 */
type VerifiedBindingDesignAuthority = Readonly<{
  trustedDeploymentVerified: boolean;
  ownerAuthorizationVerified: boolean;
  ownerAuthorizedRequestDigest: string;
}>;

const denied = () => new Error('Selected SIT SuperAdmin binding denied');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export async function bindSelectedSitSuperAdminStageB1(
  prisma: PrismaService,
  reservationId: string,
  intent: SeedReservationIntent,
  authority: VerifiedBindingDesignAuthority,
) {
  if (process.env.APP_ENV !== 'sit' || process.env.SELECTED_SIT_SUPERADMIN_BINDING_ENABLED !== 'true' ||
      process.env.SELECTED_SIT_SUPERADMIN_RESERVATION_ENABLED !== 'true' ||
      !uuid.test(reservationId) || authority.trustedDeploymentVerified !== true ||
      authority.ownerAuthorizationVerified !== true ||
      seedReservationDigest(intent) !== authority.ownerAuthorizedRequestDigest) throw denied();

  const actionExpiresAt = new Date(intent.actionExpiresAt);
  if (!Number.isFinite(actionExpiresAt.getTime()) || actionExpiresAt.toISOString() !== intent.actionExpiresAt) throw denied();
  return prisma.$transaction(async tx => {
    // Lock capacity across both seed subphases, then briefly exclude concurrent identity writes.
    // These locks are necessary because email and pending-email uniqueness span distinct tables.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(72681261231::bigint)::text AS lock`;
    await tx.$executeRaw`LOCK TABLE "User", "admin_email_change_requests" IN SHARE ROW EXCLUSIVE MODE`;
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    // The longer account lifetime must never extend personal action-time authority under lock.
    if (actionExpiresAt <= now || actionExpiresAt.getTime() - now.getTime() > 900_000) throw denied();
    const reservation = await tx.selectedSitSuperAdminReservation.findUnique({ where: { id: reservationId } });
    if (!reservation || reservation.state !== 'UNBOUND_QUARANTINE' || reservation.expiresAt <= now ||
        reservation.requestDigest !== authority.ownerAuthorizedRequestDigest ||
        reservation.normalizedEmail !== intent.email || reservation.configuredCap !== intent.configuredCap ||
        reservation.expiresAt.toISOString() !== intent.expiresAt || actionExpiresAt > reservation.expiresAt || reservation.nonceDigest !== intent.nonceDigest ||
        reservation.ownerAuthorityDigest !== intent.ownerAuthorityDigest ||
        reservation.deploymentActorDigest !== intent.deploymentActorDigest ||
        await tx.selectedSitSuperAdminBinding.findUnique({ where: { reservationId }, select: { id: true } })) throw denied();
    const cap = reservation.configuredCap;
    if (cap !== 1 && cap !== 2) throw denied();

    const [legacyCount, reservations, existing, pendingAdminEmail] = await Promise.all([
      tx.user.count({ where: { role: Role.SuperAdmin, selectedSitSuperAdminBinding: { is: null } } }),
      tx.selectedSitSuperAdminReservation.findMany({ select: { slot: true } }),
      tx.user.findFirst({ where: { OR: [
        { email: { equals: intent.email, mode: 'insensitive' } },
        { pendingEmail: { equals: intent.email, mode: 'insensitive' } },
      ] }, select: { id: true } }),
      tx.adminEmailChangeRequest.findFirst({ where: {
        newEmail: { equals: intent.email, mode: 'insensitive' },
        status: { in: ['PENDING_VERIFICATION', 'PENDING_APPROVAL'] },
      }, select: { id: true } }),
    ]);
    // All immutable reservations, bound or unbound, consume capacity; legacy SA counted irrespective of status.
    if (legacyCount + reservations.length > cap || reservations.some(r => r.slot > cap) || existing || pendingAdminEmail) throw denied();

    const id = randomUUID();
    await tx.user.create({ data: {
      id, username: 'selected_sa_' + randomUUID().replaceAll('-', ''),
      email: reservation.normalizedEmail, role: Role.SuperAdmin, type: UserType.REGULAR,
      status: UserStatus.ACTIVE, isEmailVerified: false, mustResetPassword: true,
      passwordCredentialStatus: PasswordCredentialStatus.NOT_SET, password: null,
    }, select: { id: true } });
    // This immutable relation is the selected principal quarantine + binding audit.
    const binding = await tx.selectedSitSuperAdminBinding.create({ data: {
      id: randomUUID(), reservationId, userId: id, boundAt: now, expiresAt: reservation.expiresAt, state: 'PENDING_QUARANTINE',
    }, select: { id: true, reservationId: true, state: true, expiresAt: true } });
    return binding;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
