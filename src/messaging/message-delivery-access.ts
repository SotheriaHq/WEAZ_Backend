import { Prisma } from '@prisma/client';
import { brandPermissionPredicateSql } from 'src/brands/permissions/brand-permission-tx';
import { BRAND_PERMISSIONS } from 'src/brands/permissions/brand-permissions';

export async function canDeliverMessageNotification(db: Pick<Prisma.TransactionClient, '$queryRaw'>, recipientId: string, type: string, payload: unknown): Promise<boolean> {
  if (!type.startsWith('MESSAGE_') && type !== 'UNREAD_MESSAGE_REMINDER') return true;
  const threadId = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).threadId : null;
  if (typeof threadId !== 'string' || !/^[0-9a-f-]{36}$/i.test(threadId)) return false;
  const brandRead = brandPermissionPredicateSql(recipientId, BRAND_PERMISSIONS.MESSAGES_READ, Prisma.sql`brand."_id"`, Prisma.sql`brand."ownerId"`);
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT thread.id FROM "MessageThread" thread
    JOIN "User" actor ON actor."_id" = ${recipientId}::uuid AND actor.status = 'ACTIVE'
    WHERE thread.id = ${threadId}::uuid AND (
      EXISTS (SELECT 1 FROM "MessageThreadParticipant" participant WHERE participant."threadId" = thread.id
        AND participant."userId" = actor."_id" AND (participant.role = 'BUYER' OR (participant.role = 'ADMIN' AND (
          actor.role = 'SuperAdmin' OR (actor.role = 'Admin' AND EXISTS (SELECT 1 FROM "AdminPermissionGrant" grant_row
            WHERE grant_row."userId" = actor."_id" AND grant_row."permissionCode" = 'messaging.read'))))))
      OR EXISTS (SELECT 1 FROM "Brand" brand WHERE (brand."_id" IN (thread."brandId", thread."brandAId", thread."brandBId")
        OR brand."_id" IN (SELECT "brandId" FROM "Order" WHERE "_id" = thread."orderId")
        OR brand."_id" IN (SELECT "brandId" FROM "CustomOrder" WHERE id = thread."customOrderId")) AND ${brandRead})
    )
  `);
  return rows.length > 0;
}
