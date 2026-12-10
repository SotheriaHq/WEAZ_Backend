import type { Prisma } from '@prisma/client';
import { resolveCustomOrderLeadTimeCap } from 'src/store/store-policy-constraints';

export type ClampedCustomOrderConfiguration = {
  id: string;
  fromDays: number;
  toDays: number;
  version: number;
};

export function clampedRushLeadDays(
  rushProductionLeadDays: number | null,
  productionLeadDays: number,
): number | null {
  if (rushProductionLeadDays == null) return null;
  if (rushProductionLeadDays < productionLeadDays)
    return rushProductionLeadDays;
  return Math.max(1, productionLeadDays - 1);
}

export async function clampCustomOrderProductionToStoreLeadTime(
  tx: Prisma.TransactionClient,
  params: { brandId: string; shippingRules: unknown; actorId: string },
): Promise<ClampedCustomOrderConfiguration[]> {
  const cap = resolveCustomOrderLeadTimeCap(params.shippingRules);
  if (!cap) return [];

  const overCap = await tx.customOrderConfiguration.findMany({
    where: { brandId: params.brandId, productionLeadDays: { gt: cap.maxDays } },
    select: {
      id: true,
      productionLeadDays: true,
      rushProductionLeadDays: true,
    },
    orderBy: { id: 'asc' },
  });

  const clamped: ClampedCustomOrderConfiguration[] = [];
  for (const configuration of overCap) {
    const rushProductionLeadDays = clampedRushLeadDays(
      configuration.rushProductionLeadDays,
      cap.maxDays,
    );
    const latest = await tx.customOrderConfigurationVersion.findFirst({
      where: { configurationId: configuration.id },
      orderBy: { version: 'desc' },
      select: { snapshotJson: true },
    });
    const snapshot =
      latest?.snapshotJson &&
      typeof latest.snapshotJson === 'object' &&
      !Array.isArray(latest.snapshotJson)
        ? (latest.snapshotJson as Record<string, unknown>)
        : null;
    const updated = await tx.customOrderConfiguration.update({
      where: { id: configuration.id },
      data: {
        productionLeadDays: cap.maxDays,
        rushProductionLeadDays,
        ...(snapshot ? { currentVersion: { increment: 1 } } : {}),
      },
      select: { currentVersion: true },
    });
    if (snapshot) {
      await tx.customOrderConfigurationVersion.create({
        data: {
          configurationId: configuration.id,
          version: updated.currentVersion,
          snapshotJson: {
            ...snapshot,
            productionLeadDays: cap.maxDays,
            rushProductionLeadDays,
          } as Prisma.InputJsonValue,
          createdById: params.actorId,
        },
      });
    }
    clamped.push({
      id: configuration.id,
      fromDays: configuration.productionLeadDays,
      toDays: cap.maxDays,
      version: updated.currentVersion,
    });
  }
  return clamped;
}
