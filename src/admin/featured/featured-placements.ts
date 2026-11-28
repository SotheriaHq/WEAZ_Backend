import { BadRequestException } from '@nestjs/common';
import type { PipelineSpec } from 'src/market/pipeline/market-pipeline.types';

/** The original home-page featured slot. Quotas, notifications and the legacy
 * `Product.isFeatured` flag belong to this placement only. */
export const HOME_FEATURED_PLACEMENT = 'HOME_FEATURED';

/** Same shape the Market source readers accept. */
export const PLACEMENT_KEY_PATTERN = /^[A-Z0-9_:-]{1,80}$/;

/** Items one curated Market section may hold at once. */
export const MAX_PER_CURATED_PLACEMENT = 48;
export const MAX_CURATED_DURATION_DAYS = 30;
export const MAX_PLACEMENT_POSITION = 999;

export interface CuratedPlacement {
  readonly placementKey: string;
  readonly sectionKey: string;
  readonly title: string;
  readonly status: PipelineSpec['status'];
}

export function isHomePlacement(placementKey: string): boolean {
  return placementKey === HOME_FEATURED_PLACEMENT;
}

/** Reads an optional `placementKey` query value; rejects malformed keys. */
export function parsePlacementKey(value?: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!PLACEMENT_KEY_PATTERN.test(value))
    throw new BadRequestException('Invalid placementKey');
  return value;
}

/**
 * Curated product placements an admin can fill: every non-archived
 * CURATED_LIST section in the served spec set. Look pins (LOOK, LOOK:<id>)
 * target collections and are not offered here.
 */
export function curatedPlacementsFromSpecs(
  specs: readonly PipelineSpec[],
): CuratedPlacement[] {
  const byKey = new Map<string, CuratedPlacement>();
  for (const spec of specs) {
    const placementKey = spec.curated?.placementKey;
    if (
      spec.template !== 'CURATED_LIST' ||
      !placementKey ||
      spec.status === 'ARCHIVED' ||
      isHomePlacement(placementKey) ||
      placementKey === 'LOOK' ||
      placementKey.startsWith('LOOK:') ||
      byKey.has(placementKey)
    )
      continue;
    byKey.set(placementKey, {
      placementKey,
      sectionKey: spec.key,
      title: spec.title,
      status: spec.status,
    });
  }
  return [...byKey.values()].sort((a, b) =>
    a.placementKey.localeCompare(b.placementKey),
  );
}
