import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminAuditAction, Prisma } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { Request } from 'express';

// These are the human labels rendered by the Web Audit Log. Keep aliases
// alongside the normal enum wording so an administrator can search what is
// actually visible, without searching private audit JSON.
const auditActionLabels: Record<string, string> = {
  ADMIN_BRAND_VERIFY: 'Brand Verified',
  ADMIN_BRAND_REJECT: 'Brand Rejected',
  ADMIN_BRAND_SUSPEND: 'Brand Suspended',
  ADMIN_BRAND_UNSUSPEND: 'Brand Unsuspended',
  ADMIN_BRAND_STORE_OVERRIDE: 'Store Override Applied',
  ADMIN_USER_SUSPEND: 'User Suspended',
  ADMIN_USER_UNSUSPEND: 'User Unsuspended',
  ADMIN_USER_DEACTIVATE: 'User Deactivated',
  ADMIN_USER_NOTIFY: 'User Notified',
  ADMIN_USER_DATA_WIPE: 'User Data Wiped',
  ADMIN_PRODUCT_MODERATE: 'Product Moderated',
  ADMIN_COLLECTION_MODERATE: 'Content Moderated',
  ADMIN_VERIFICATION_CLAIM: 'Verification Claimed',
  ADMIN_VERIFICATION_NOTE_CREATE: 'Verification Note Added',
  ADMIN_VERIFICATION_NOTE_UPDATE: 'Verification Note Updated',
  ADMIN_VERIFICATION_NOTE_DELETE: 'Verification Note Deleted',
  ADMIN_PAYOUT_PROCESS: 'Payout Processed',
  ADMIN_DISPUTE_RESOLVE: 'Dispute Resolved',
  ADMIN_TAG_BAN: 'Tag Banned',
  ADMIN_TAG_UNBAN: 'Tag Unbanned',
  ADMIN_TAG_ALIAS: 'Tag Aliased',
  ADMIN_FEATURED_ADD: 'Item Featured',
  ADMIN_FEATURED_REMOVE: 'Item Unfeatured',
  ADMIN_ALERT_ACKNOWLEDGE: 'Alert Acknowledged',
  ADMIN_ALERT_RESOLVE: 'Alert Resolved',
  ADMIN_ALERT_IGNORE: 'Alert Ignored',
};
const normalizeActionSearch = (value: string) => value.toUpperCase().replace(/[\s_-]+/g, '_');
const visibleAuditActionLabel = (action: AdminAuditAction) => auditActionLabels[action] ?? action.replace(/^ADMIN_/, '').replace(/_/g, ' ');

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type AuditTargetKind = 'brand' | 'product' | 'collection' | 'storeCollection';

/** Designs are stored as collections, so both read their title from there. */
const auditTargetKind = (targetType: string | null): AuditTargetKind | null => {
  switch ((targetType ?? '').replace(/[\s_-]+/g, '').toLowerCase()) {
    case 'brand':
      return 'brand';
    case 'product':
      return 'product';
    case 'collection':
    case 'design':
      return 'collection';
    case 'storecollection':
      return 'storeCollection';
    default:
      return null;
  }
};

export interface AuditLogEntry {
  actorUserId: string;
  action: AdminAuditAction;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  previousState?: Record<string, unknown>;
  newState?: Record<string, unknown>;
}

@Injectable()
export class AdminAuditService {
  private readonly logger = new Logger(AdminAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  private sanitizeValue(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.map((item) => this.sanitizeValue(item));
    }

    if (!value || typeof value !== 'object') {
      return value;
    }

    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => {
        const normalizedKey = key.toLowerCase();
        if (
          normalizedKey.includes('password') ||
          normalizedKey.includes('token') ||
          normalizedKey.includes('secret') ||
          normalizedKey.includes('otp') ||
          normalizedKey.includes('card')
        ) {
          return [key, '[redacted]'];
        }

        return [key, this.sanitizeValue(item)];
      }),
    );
  }

  private toJson(value?: Record<string, unknown>) {
    if (value === undefined) {
      return Prisma.JsonNull;
    }
    return this.sanitizeValue(value) as Prisma.InputJsonValue;
  }

  async log(entry: AuditLogEntry, req?: Request) {
    await this.prisma.adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: entry.actorUserId,
        action: entry.action,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        metadata: this.toJson(entry.metadata),
        previousState: this.toJson(entry.previousState),
        newState: this.toJson(entry.newState),
        ipAddress: req ? this.extractIp(req) : null,
        userAgent: req?.headers['user-agent'] ?? null,
      },
    });
  }

  async safeLog(entry: AuditLogEntry, req?: Request) {
    try {
      await this.log(entry, req);
    } catch (error: any) {
      this.logger.warn(
        `Audit log write failed for action=${entry.action} target=${entry.targetType ?? 'unknown'}:${entry.targetId ?? 'unknown'}: ${error?.message ?? error}`,
      );
    }
  }

  async logInTransaction(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    entry: AuditLogEntry,
    req?: Request,
  ) {
    await (tx as any).adminAuditLog.create({
      data: {
        id: uuidv4(),
        actorUserId: entry.actorUserId,
        action: entry.action,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        metadata: this.toJson(entry.metadata),
        previousState: this.toJson(entry.previousState),
        newState: this.toJson(entry.newState),
        ipAddress: req ? this.extractIp(req) : null,
        userAgent: req?.headers['user-agent'] ?? null,
      },
    });
  }

  async safeLogInTransaction(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    entry: AuditLogEntry,
    req?: Request,
  ) {
    try {
      await this.logInTransaction(tx, entry, req);
    } catch (error: any) {
      this.logger.warn(
        `Transactional audit log write failed for action=${entry.action} target=${entry.targetType ?? 'unknown'}:${entry.targetId ?? 'unknown'}: ${error?.message ?? error}`,
      );
    }
  }

  async findMany(params: {
    cursor?: string;
    limit?: number;
    actorUserId?: string;
    action?: AdminAuditAction;
    targetType?: string;
    targetId?: string;
    q?: string;
  }) {
    const take = Math.min(Math.max(params.limit ?? 50, 1), 100);
    const where: Prisma.AdminAuditLogWhereInput = {};

    if (params.actorUserId) where.actorUserId = params.actorUserId;
    if (params.action) where.action = params.action;
    if (params.targetType) where.targetType = params.targetType;
    if (params.targetId) where.targetId = params.targetId;

    // Free text searches only the existing visible action and target identity.
    // Never search sensitive audit metadata or actor identity fields.
    const query = params.q?.trim();
    if (query) {
      const enumTerm = normalizeActionSearch(query);
      const actions = /[A-Z0-9]/.test(enumTerm)
        ? Object.values(AdminAuditAction).filter(action => action.includes(enumTerm) || normalizeActionSearch(visibleAuditActionLabel(action)).includes(enumTerm))
        : [];
      const literal = query.replace(/[\\%_]/g, '\\$&');
      where.OR = [
        ...(actions.length ? [{ action: { in: actions } }] : []),
        { targetType: { contains: literal, mode: 'insensitive' } },
        { targetId: { contains: literal, mode: 'insensitive' } },
      ];
    }

    const items = await this.prisma.adminAuditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
    });

    const hasMore = items.length > take;
    const results = hasMore ? items.slice(0, take) : items;
    const nextCursor = hasMore ? results[results.length - 1]?.id : undefined;

    return { items: await this.withNames(results), nextCursor };
  }

  /**
   * Adds the staff member's name and the item's own title to each row, so the
   * log reads as people and things instead of codes. Only names are returned:
   * no staff contact details, and no name for a shopper or brand account that
   * was acted on. The log still loads if a name can't be found.
   */
  private async withNames<
    T extends { actorUserId: string; targetType: string | null; targetId: string | null },
  >(rows: T[]) {
    if (rows.length === 0) return [];
    const actorIds = [...new Set(rows.map((row) => row.actorUserId))];
    const idsFor = (kind: AuditTargetKind) => [
      ...new Set(
        rows
          .filter((row) => auditTargetKind(row.targetType) === kind && UUID.test(row.targetId ?? ''))
          .map((row) => row.targetId as string),
      ),
    ];
    const titled = async (
      kind: AuditTargetKind,
      read: (ids: string[]) => Promise<Array<{ id: string; label: string | null }>>,
    ) => {
      const ids = idsFor(kind);
      return ids.length ? read(ids) : [];
    };

    try {
      const [actors, brands, products, collections, storeCollections] = await Promise.all([
        this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, userProfile: { select: { firstName: true, lastName: true } } },
        }),
        titled('brand', async (ids) =>
          (await this.prisma.brand.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }))
            .map(({ id, name }) => ({ id, label: name }))),
        titled('product', async (ids) =>
          (await this.prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }))
            .map(({ id, name }) => ({ id, label: name }))),
        titled('collection', async (ids) =>
          (await this.prisma.collection.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }))
            .map(({ id, title }) => ({ id, label: title }))),
        titled('storeCollection', async (ids) =>
          (await this.prisma.storeCollection.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }))
            .map(({ id, title }) => ({ id, label: title }))),
      ]);

      const actorById = new Map(
        actors.map((actor) => [
          actor.id,
          {
            firstName: actor.userProfile?.firstName ?? '',
            lastName: actor.userProfile?.lastName ?? '',
          },
        ]),
      );
      const labelMap = (found: Array<{ id: string; label: string | null }>) =>
        new Map<string, string | null>(found.map(({ id, label }): [string, string | null] => [id, label]));
      const labels: Record<AuditTargetKind, Map<string, string | null>> = {
        brand: labelMap(brands),
        product: labelMap(products),
        collection: labelMap(collections),
        storeCollection: labelMap(storeCollections),
      };

      return rows.map((row) => {
        const kind = auditTargetKind(row.targetType);
        return {
          ...row,
          actor: actorById.get(row.actorUserId) ?? null,
          targetLabel: (kind && row.targetId ? labels[kind].get(row.targetId) : null) || null,
        };
      });
    } catch (error: any) {
      this.logger.warn(`Audit log names could not be read: ${error?.message ?? error}`);
      return rows.map((row) => ({ ...row, actor: null, targetLabel: null }));
    }
  }

  private extractIp(req: Request): string | null {
    return req.socket?.remoteAddress ?? null;
  }
}
