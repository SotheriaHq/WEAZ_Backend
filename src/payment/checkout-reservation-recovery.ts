import { Prisma } from '@prisma/client';

export const STRANDED_RESERVATION_GRACE_MS = 10 * 60 * 1000;
export const STRANDED_RESERVATION_BATCH = 50;

const TERMINAL_UNPAID = ['FAILED', 'CANCELLED', 'EXPIRED'] as const;
const AWAITING_PROVIDER = ['PENDING', 'REQUIRES_ACTION', 'PROCESSING'] as const;

export const PROVIDER_VERIFIED_PAYSTACK_MODES = ['test', 'live'] as const;

export function isProviderVerifiedPaystack(provider: unknown, providerMode: unknown) {
  return (
    String(provider ?? '').toUpperCase() === 'PAYSTACK' &&
    (PROVIDER_VERIFIED_PAYSTACK_MODES as readonly string[]).includes(String(providerMode ?? ''))
  );
}

export type StrandedCheckoutRow = {
  reference: string;
  status: string;
  provider: string;
  providerMode: string;
  expiresAt: Date | null;
};

export type StrandedRecoveryAction =
  | { kind: 'release'; reason: string }
  | { kind: 'expire' }
  | { kind: 'skip'; reason: string };

export function findStrandedCheckoutReservations(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  now: Date,
  limit = STRANDED_RESERVATION_BATCH,
  graceMs = STRANDED_RESERVATION_GRACE_MS,
): Promise<StrandedCheckoutRow[]> {
  const cutoff = new Date(now.getTime() - graceMs);
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  return client.$queryRaw<StrandedCheckoutRow[]>(Prisma.sql`
    SELECT pa.reference, pa.status, pa.provider,
      pa."providerMode", pa."expiresAt"
    FROM "CheckoutSession" cs
    JOIN "PaymentAttempt" pa ON pa."checkoutSessionId" = cs.id
    WHERE cs.status IN ('PENDING_PAYMENT', 'PAYMENT_PROCESSING')
      AND cs."expiresAt" < ${cutoff}
      AND pa."subjectType" = 'UNIFIED_CHECKOUT'
      AND EXISTS (
        SELECT 1 FROM "InventoryReservation" ir
        WHERE ir."checkoutSessionId" = cs.id
          AND ir.status = 'RESERVED'
      )
      AND (
        pa.status IN (${Prisma.join([...TERMINAL_UNPAID])})
        OR (
          pa.status IN (${Prisma.join([...AWAITING_PROVIDER])})
          AND pa."expiresAt" < ${cutoff}
          AND (upper(pa.provider) <> 'PAYSTACK' OR pa."providerMode" NOT IN (${Prisma.join([...PROVIDER_VERIFIED_PAYSTACK_MODES])}))
        )
      )
    ORDER BY cs."expiresAt" ASC, cs.id ASC
    LIMIT ${safeLimit}
  `);
}

export function planStrandedReservationRecovery(
  row: StrandedCheckoutRow,
  now: Date,
  graceMs = STRANDED_RESERVATION_GRACE_MS,
): StrandedRecoveryAction {
  const status = String(row.status ?? '').toUpperCase();
  if ((TERMINAL_UNPAID as readonly string[]).includes(status)) {
    return { kind: 'release', reason: `ATTEMPT_${status}` };
  }
  if (!(AWAITING_PROVIDER as readonly string[]).includes(status)) {
    return { kind: 'skip', reason: `status:${status || 'unknown'}` };
  }
  if (isProviderVerifiedPaystack(row.provider, row.providerMode)) return { kind: 'skip', reason: 'provider-verifies' };
  if (!row.expiresAt || row.expiresAt.getTime() >= now.getTime() - graceMs) {
    return { kind: 'skip', reason: 'not-expired' };
  }
  return { kind: 'expire' };
}
