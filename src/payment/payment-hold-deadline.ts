import { Prisma } from '@prisma/client';

export const CHECKOUT_WINDOW_MS = 30 * 60 * 1000;
export const CHECKOUT_HOLD_GRACE_MS = 2 * 60 * 60 * 1000;
export const CHECKOUT_HOLD_MAX_MS = 24 * 60 * 60 * 1000;
export const UNCERTAIN_PROBE_INTERVALS_MS = [5, 15, 30, 60].map(
  (minutes) => minutes * 60 * 1000,
);
export const UNCERTAIN_PROBE_LEASE_MS = 5 * 60 * 1000;
export const MAX_OPEN_RESERVED_CHECKOUTS_PER_BUYER = 2;
export const AWAITING_PROVIDER_STATUSES = [
  'PENDING',
  'REQUIRES_ACTION',
  'PROCESSING',
] as const;

function validTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

export function checkoutHoldDeadline(
  admittedAt: Date | string,
  checkoutExpiresAt?: Date | string | null,
  instructionExpiresAt?: Date | string | null,
): Date {
  const admitted = validTime(admittedAt) ?? Date.now();
  const checkout = validTime(checkoutExpiresAt) ?? admitted + CHECKOUT_WINDOW_MS;
  const instruction = validTime(instructionExpiresAt) ?? checkout;
  const latest = Math.max(admitted, checkout, instruction);
  return new Date(
    Math.min(admitted + CHECKOUT_HOLD_MAX_MS, latest + CHECKOUT_HOLD_GRACE_MS),
  );
}

export function effectiveHoldDeadline(attempt: {
  holdDeadlineAt?: Date | string | null;
  createdAt?: Date | string | null;
  expiresAt?: Date | string | null;
}): Date {
  const fixed = validTime(attempt.holdDeadlineAt);
  if (fixed !== null) return new Date(fixed);
  return checkoutHoldDeadline(
    attempt.createdAt ?? new Date(),
    attempt.expiresAt ?? null,
  );
}

export function isHoldDeadlineReached(
  now: Date,
  attempt: Parameters<typeof effectiveHoldDeadline>[0],
): boolean {
  return now.getTime() >= effectiveHoldDeadline(attempt).getTime();
}

export function nextUncertainProbeAt(
  now: Date,
  probeCount: number,
  deadline: Date,
): Date {
  const index = Math.max(
    0,
    Math.min(
      Math.trunc(Number.isFinite(probeCount) ? probeCount : 0),
      UNCERTAIN_PROBE_INTERVALS_MS.length - 1,
    ),
  );
  const due = now.getTime() + UNCERTAIN_PROBE_INTERVALS_MS[index];
  return new Date(Math.max(now.getTime(), Math.min(due, deadline.getTime())));
}

export async function claimDueProviderProbes(
  client: Pick<Prisma.TransactionClient, '$queryRaw'>,
  now: Date,
  staleCutoff: Date,
  limit: number,
): Promise<string[]> {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit) || 60));
  const leaseUntil = new Date(now.getTime() + UNCERTAIN_PROBE_LEASE_MS);
  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    WITH due AS (
      SELECT id
      FROM "PaymentAttempt"
      WHERE "subjectType"::text IN ('STANDARD_ORDER', 'UNIFIED_CHECKOUT')
        AND "providerMode" IN ('test', 'live')
        AND status IN (${Prisma.join([...AWAITING_PROVIDER_STATUSES])})
        AND ("probeLeaseExpiresAt" IS NULL OR "probeLeaseExpiresAt" < ${now})
        AND (
          "nextProbeAt" <= ${now}
          OR ("nextProbeAt" IS NULL AND "updatedAt" < ${staleCutoff})
          OR COALESCE(
            "holdDeadlineAt",
            LEAST(
              "createdAt" + interval '24 hours',
              GREATEST("createdAt", COALESCE("expiresAt", "createdAt" + interval '30 minutes')) + interval '2 hours'
            )
          ) <= ${now}
        )
      ORDER BY COALESCE("nextProbeAt", "updatedAt") ASC, id ASC
      LIMIT ${safeLimit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "PaymentAttempt" pa
    SET "probeLeaseExpiresAt" = ${leaseUntil}
    FROM due
    WHERE pa.id = due.id
    RETURNING pa.id
  `);
  return rows.map((row) => row.id);
}
