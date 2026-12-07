import { CustomOrderStatus, Prisma, Role, UserStatus } from '@prisma/client';


export const TERMINAL_CUSTOM_ORDER_STATUSES: CustomOrderStatus[] = [
  CustomOrderStatus.COMPLETED,
  CustomOrderStatus.CLOSED,
  CustomOrderStatus.CANCELLED_BY_BUYER_PRE_ACCEPTANCE,
  CustomOrderStatus.REJECTED_BY_BRAND,
  CustomOrderStatus.REFUND_IN_PROGRESS,
];

export type AdminAttentionReason =
  | 'STALE_OPERATIONAL_STATUS'
  | 'BRAND_ACCEPTANCE_TIMEOUT'
  | 'STALE_STAGE'
  | 'PAYOUT_RELEASE_ELIGIBLE'
  | 'DISPUTE_OPENED'
  | 'ISSUE_REPORTED'
  | 'FLAG_RISK'
  | string;

export type AttentionPrisma = {
  customOrder: {
    updateMany: (
      args: Prisma.CustomOrderUpdateManyArgs,
    ) => Promise<Prisma.BatchPayload>;
  };
};

const DEFAULT_COOLDOWN_HOURS = 6;

export function resolveAttentionCooldownHours(
  envValue: string | undefined = process.env
    .CUSTOM_ORDER_ATTENTION_COOLDOWN_HOURS,
): number {
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_COOLDOWN_HOURS;
  }
  return Math.min(parsed, 168); // cap at 7 days
}

export function adminAttentionActiveWhere(
  extra: Prisma.CustomOrderWhereInput = {},
): Prisma.CustomOrderWhereInput {
  return {
    ...extra,
    adminAttentionRequiredAt: { not: null },
    anonymizedAt: null,
    status: { notIn: TERMINAL_CUSTOM_ORDER_STATUSES },
  };
}

export async function markAdminAttention(
  prisma: AttentionPrisma,
  customOrderId: string,
  reason: AdminAttentionReason,
  options?: {
    cooldownHours?: number;
    onError?: (message: string) => void;
    throwOnError?: boolean;
  },
): Promise<boolean> {
  const cooldownHours =
    options?.cooldownHours ?? resolveAttentionCooldownHours();
  const cooldownCutoff = new Date(Date.now() - cooldownHours * 60 * 60 * 1000);

  try {
    const result = await prisma.customOrder.updateMany({
      where: {
        id: customOrderId,
        adminAttentionRequiredAt: null,
        anonymizedAt: null,
        status: { notIn: TERMINAL_CUSTOM_ORDER_STATUSES },
        OR: [
          { adminAttentionClearedAt: null },
          { adminAttentionClearedAt: { lt: cooldownCutoff } },
        ],
      },
      data: {
        adminAttentionRequiredAt: new Date(),
        adminAttentionReason: reason,
        adminAttentionClearedAt: null,
        adminAttentionClearedById: null,
      },
    });
    return result.count > 0;
  } catch (error) {
    if (options?.throwOnError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    options?.onError?.(
      `Failed to set admin-attention flag for custom order ${customOrderId}: ${message}`,
    );
    return false;
  }
}

export async function clearAdminAttention(
  prisma: AttentionPrisma,
  customOrderId: string,
  adminUserId?: string | null,
  options?: { onError?: (message: string) => void },
): Promise<boolean> {
  try {
    const result = await prisma.customOrder.updateMany({
      where: {
        id: customOrderId,
        adminAttentionRequiredAt: { not: null },
      },
      data: {
        adminAttentionRequiredAt: null,
        adminAttentionClearedAt: new Date(),
        adminAttentionClearedById: adminUserId ?? null,
      },
    });
    return result.count > 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options?.onError?.(
      `Failed to clear admin-attention flag for custom order ${customOrderId}: ${message}`,
    );
    return false;
  }
}

export async function clearAdminAttentionMany(
  prisma: AttentionPrisma,
  customOrderIds: string[],
  adminUserId?: string | null,
  options?: { onError?: (message: string) => void },
): Promise<number> {
  const unique = Array.from(new Set(customOrderIds.filter(Boolean)));
  if (unique.length === 0) {
    return 0;
  }
  try {
    const result = await prisma.customOrder.updateMany({
      where: {
        id: { in: unique },
        adminAttentionRequiredAt: { not: null },
      },
      data: {
        adminAttentionRequiredAt: null,
        adminAttentionClearedAt: new Date(),
        adminAttentionClearedById: adminUserId ?? null,
      },
    });
    return result.count;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options?.onError?.(
      `Failed to bulk-clear admin-attention flags: ${message}`,
    );
    return 0;
  }
}

export async function markAdminAttentionMany(
  prisma: AttentionPrisma,
  customOrderIds: string[],
  reason: AdminAttentionReason,
  options?: {
    cooldownHours?: number;
    onError?: (message: string) => void;
  },
): Promise<number> {
  const unique = Array.from(new Set(customOrderIds.filter(Boolean)));
  if (unique.length === 0) {
    return 0;
  }
  const cooldownHours =
    options?.cooldownHours ?? resolveAttentionCooldownHours();
  const cooldownCutoff = new Date(Date.now() - cooldownHours * 60 * 60 * 1000);
  try {
    const result = await prisma.customOrder.updateMany({
      where: {
        id: { in: unique },
        adminAttentionRequiredAt: null,
        anonymizedAt: null,
        status: { notIn: TERMINAL_CUSTOM_ORDER_STATUSES },
        OR: [
          { adminAttentionClearedAt: null },
          { adminAttentionClearedAt: { lt: cooldownCutoff } },
        ],
      },
      data: {
        adminAttentionRequiredAt: new Date(),
        adminAttentionReason: reason,
        adminAttentionClearedAt: null,
        adminAttentionClearedById: null,
      },
    });
    return result.count;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options?.onError?.(`Failed to bulk-set admin-attention flags: ${message}`);
    return 0;
  }
}

let activeAdminIdsCache: { ids: string[]; expiresAt: number } | null = null;
const DEFAULT_ADMIN_IDS_TTL_MS = 60_000;

type AdminLookupPrisma = {
  user: {
    findMany: (args: {
      where: unknown;
      select: { id: true };
      take: number;
    }) => Promise<Array<{ id: string }>>;
  };
};

export async function loadActiveAdminIds(
  prisma: AdminLookupPrisma,
  take = 50,
): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: {
      role: { in: [Role.Admin, Role.SuperAdmin] },
      status: UserStatus.ACTIVE,
    },
    select: { id: true },
    take,
  });
  return admins.map((admin) => admin.id);
}

export async function getCachedActiveAdminIds(
  prisma: AdminLookupPrisma,
  options?: { ttlMs?: number; take?: number },
): Promise<string[]> {
  const ttlMs = options?.ttlMs ?? DEFAULT_ADMIN_IDS_TTL_MS;
  const now = Date.now();
  if (activeAdminIdsCache && activeAdminIdsCache.expiresAt > now) {
    return activeAdminIdsCache.ids;
  }

  const ids = await loadActiveAdminIds(prisma, options?.take ?? 50);
  activeAdminIdsCache = { ids, expiresAt: now + ttlMs };
  return ids;
}

export function clearActiveAdminIdsCache() {
  activeAdminIdsCache = null;
}

export async function mapPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;

  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      await worker(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
}
