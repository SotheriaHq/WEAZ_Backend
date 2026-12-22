import { NotificationType, Prisma } from '@prisma/client';
import { v5 as uuidv5 } from 'uuid';
import { eligibleBrandSql, eligibleDesignSql, eligibleProductSql, usableProductImageSql } from '../market/eligibility/market-eligibility';
import type { NotificationsService } from './notifications.service';

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
type Kind = 'PRODUCT' | 'DESIGN';
type Launch = { kind: Kind; entityId: string; ownerId: string; title: string | null; brandName: string | null };

function publicLaunches(now: Date) {
  return Prisma.sql`
    SELECT 'PRODUCT'::text AS kind, p."_id" AS "entityId", b."ownerId", p.name AS title, b.name AS "brandName"
    FROM "Product" p JOIN "Brand" b ON b."_id" = p."brandId"
    WHERE b."followerLaunchNotificationsEnabled" AND b."verificationStatus" = 'APPROVED'
      AND ${eligibleBrandSql()} AND ${eligibleProductSql(now)} AND ${usableProductImageSql()}
    UNION ALL
    SELECT 'DESIGN'::text, c."_id", b."ownerId", c.title, b.name
    FROM "Collection" c JOIN "Brand" b ON b."ownerId" = c."ownerId"
    WHERE b."followerLaunchNotificationsEnabled" AND b."verificationStatus" = 'APPROVED'
      AND ${eligibleDesignSql()}
  `;
}

const acceptedAudience = Prisma.sql`
  pc.status = 'ACCEPTED' AND pc.mode = 'USER_TO_BRAND'
  AND pc."requesterId" <> pc."targetId" AND shopper.status = 'ACTIVE' AND shopper.type = 'REGULAR'
  AND shopper."notificationSettings" #> '{collections,followedBrandLaunches}' = 'true'::jsonb
`;

export function followedBrandLaunchId(kind: Kind, entityId: string, recipientId: string) {
  return uuidv5(`followed-brand-launch:${kind}:${entityId}:${recipientId}`, uuidv5.URL);
}

export async function canDeliverFollowedBrandLaunch(db: Db, recipientId: string, payload: unknown) {
  const input = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const { kind, entityId } = input;
  if ((kind !== 'PRODUCT' && kind !== 'DESIGN') || typeof entityId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entityId)) return false;
  const rows = await db.$queryRaw<{ allowed: boolean }[]>(Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "BrandLaunchPublication" lp
      JOIN (${publicLaunches(new Date())}) listed ON listed.kind = lp.kind
        AND listed."entityId" = lp."entityId" AND listed."ownerId" = lp."ownerId"
      JOIN "PatchConnection" pc ON pc."targetId" = lp."ownerId"
      JOIN "User" shopper ON shopper."_id" = pc."requesterId"
      WHERE lp.kind = ${kind} AND lp."entityId" = ${entityId}::uuid
        AND pc."requesterId" = ${recipientId}::uuid
        AND pc."createdAt" <= lp."createdAt" AND ${acceptedAudience}
    ) AS allowed
  `);
  return rows[0]?.allowed === true;
}

export async function dispatchFollowedBrandLaunches(db: Db, notify: Pick<NotificationsService, 'createEvents'>, now = new Date(), target?: { kind: Kind; entityId: string }) {
  const launches = await db.$queryRaw<Launch[]>(Prisma.sql`
    SELECT lp.kind, lp."entityId", lp."ownerId", listed.title, listed."brandName"
    FROM "BrandLaunchPublication" lp
    LEFT JOIN (${publicLaunches(now)}) listed ON listed.kind = lp.kind
      AND listed."entityId" = lp."entityId" AND listed."ownerId" = lp."ownerId"
    WHERE lp."handledAt" IS NULL
    ${target ? Prisma.sql`AND lp.kind = ${target.kind} AND lp."entityId" = ${target.entityId}::uuid` : Prisma.empty}
    ORDER BY lp."createdAt", lp.kind, lp."entityId" LIMIT 50
  `);
  for (const launch of launches) {
    let failed = false;
    if (launch.title && launch.brandName) {
      let after: string | null = null;
      for (;;) {
        const audience = await db.$queryRaw<{ id: string; recipientId: string }[]>(Prisma.sql`
          SELECT pc."_id" AS id, pc."requesterId" AS "recipientId"
          FROM "BrandLaunchPublication" lp
          JOIN "PatchConnection" pc ON pc."targetId" = lp."ownerId"
          JOIN "User" shopper ON shopper."_id" = pc."requesterId"
          WHERE lp.kind = ${launch.kind} AND lp."entityId" = ${launch.entityId}::uuid
            AND pc."createdAt" <= lp."createdAt" AND ${acceptedAudience}
            ${after ? Prisma.sql`AND pc."_id" > ${after}::uuid` : Prisma.empty}
          ORDER BY pc."_id" LIMIT 200
        `);
        if (audience.length) {
          const results = await notify.createEvents(audience.map(({ recipientId }) => ({
            recipientId,
            type: NotificationType.FOLLOWED_BRAND_LAUNCH,
            opts: {
              actorId: launch.ownerId,
              suppressEmail: true,
              notificationId: followedBrandLaunchId(launch.kind, launch.entityId, recipientId),
              payload: {
                kind: launch.kind,
                entityId: launch.entityId,
                targetUrl: `/${launch.kind === 'PRODUCT' ? 'products' : 'designs'}/${launch.entityId}`,
                message: `${launch.brandName} launched ${launch.title}`,
              },
            },
          })));
          if (results.some((result) => result.status === 'rejected')) { failed = true; break; }
        }
        if (audience.length < 200) break;
        after = audience[audience.length - 1].id;
      }
    }
    if (!failed) await db.$executeRaw(Prisma.sql`
      UPDATE "BrandLaunchPublication" SET "handledAt" = ${now}
      WHERE kind = ${launch.kind} AND "entityId" = ${launch.entityId}::uuid AND "handledAt" IS NULL
    `);
  }
}
