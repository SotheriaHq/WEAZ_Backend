import { Prisma, PushDeviceToken, PushOutbox } from '@prisma/client';
import { randomUUID } from 'crypto';

export type PendingPushToken = Pick<
  PushDeviceToken,
  'id' | 'token' | 'userId' | 'provider' | 'isActive' | 'registrationVersion'
>;

export async function claimPushOutbox(
  tx: Prisma.TransactionClient,
  id: string,
): Promise<PushOutbox | null> {
  const token = randomUUID();
  const rows = await tx.$queryRaw<PushOutbox[]>`
    WITH clock AS (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now), due AS (
      SELECT p."id" FROM "PushOutbox" p, clock
      WHERE p."id"=${id}::uuid AND p."attempts"<6
        AND (
          (p."status" IN ('PENDING','FAILED') AND p."availableAt"<=clock.now)
          OR (p."status"='PROCESSING' AND p."lockExpiresAt"<=clock.now)
        )
      FOR UPDATE OF p SKIP LOCKED
    )
    UPDATE "PushOutbox" p SET "status"='PROCESSING',"attempts"=p."attempts"+1,
      "lockedAt"=clock.now,"lockOwner"=${token},
      "lockExpiresAt"=clock.now+INTERVAL '60 seconds',
      "lastError"=NULL,"updatedAt"=clock.now
    FROM due, clock WHERE p."id"=due."id" RETURNING p.*
  `;
  return rows[0] ?? null;
}

export async function reapExhaustedPushOutbox(tx: Prisma.TransactionClient) {
  return tx.$executeRaw`
    WITH clock AS (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now), due AS (
      SELECT p."id" FROM "PushOutbox" p, clock
      WHERE p."status"='PROCESSING' AND p."attempts">=6
        AND p."lockExpiresAt"<=clock.now
      ORDER BY p."lockExpiresAt",p."id" LIMIT 100 FOR UPDATE OF p SKIP LOCKED
    )
    UPDATE "PushOutbox" p SET "status"='FAILED',
      "lastError"='DLQ_EXHAUSTED:worker lease expired',
      "lockedAt"=NULL,"lockOwner"=NULL,"lockExpiresAt"=NULL,"updatedAt"=clock.now
    FROM due, clock WHERE p."id"=due."id"
  `;
}

const livePushSession = Prisma.sql`EXISTS (
  SELECT 1 FROM "RefreshToken" s JOIN "User" u ON u."_id"=s."userId"
  WHERE s."_id"=t."sessionId" AND s."userId"=t."userId"
    AND s."sessionVersion"=1 AND s."issuedAuthVersion"=u."authVersion"
    AND s."riskState"<>'REVOKED' AND u."status"='ACTIVE'
    AND s."expiresAt">clock_timestamp() AT TIME ZONE 'UTC'
    AND (s."parentSessionId" IS NULL OR EXISTS (
      SELECT 1 FROM "RefreshToken" p WHERE p."_id"=s."parentSessionId"
        AND p."userId"=s."userId" AND p."sessionVersion"=1
        AND p."issuedAuthVersion"=u."authVersion" AND p."riskState"<>'REVOKED'
        AND p."expiresAt">clock_timestamp() AT TIME ZONE 'UTC'
    ))
)`;

export async function revalidatePushTokens<T extends PendingPushToken>(
  tx: Prisma.TransactionClient,
  recipientId: string,
  candidates: T[],
): Promise<T[]> {
  if (!candidates.length) return [];
  const ids = Prisma.join(candidates.map(token => Prisma.sql`${token.id}::uuid`));
  const live = await tx.$queryRaw<Array<{ id: string; registrationVersion: string }>>`
    SELECT t."id",t."registrationVersion" FROM "PushDeviceToken" t
    WHERE t."userId"=${recipientId}::uuid AND t."isActive" AND t."provider"='EXPO'
      AND t."id" IN (${ids}) AND ${livePushSession}
  `;
  const versions = new Map(live.map(token => [token.id, token.registrationVersion]));
  return candidates.filter(token => versions.get(token.id) === token.registrationVersion);
}

export function loadPendingPushTokens(
  tx: Prisma.TransactionClient,
  outbox: Pick<PushOutbox, 'id' | 'recipientId'>,
): Promise<PendingPushToken[]> {
  return tx.$queryRaw<PendingPushToken[]>`
    SELECT t."id",t."token",t."userId",t."provider",t."isActive",t."registrationVersion"
    FROM "PushDeviceToken" t
    WHERE t."userId"=${outbox.recipientId}::uuid AND t."isActive" AND t."provider"='EXPO'
      AND NOT EXISTS (
        SELECT 1 FROM "PushDeliveryReceipt" r
        WHERE r."pushOutboxId"=${outbox.id}::uuid AND r."tokenId"=t."id"
          AND r."ticketId" IS NOT NULL AND r."status" IN ('PENDING','OK')
      )
      AND ${livePushSession}
    ORDER BY t."id"
  `;
}
