export const DISCOVERY_POLICY = 'runway-discovery-v1' as const;
export const DISCOVERY_PAGE_GROUP = 6;
export const DISCOVERY_MIN_BRANDS = 4;

export interface DiscoveryCandidate {
  id: string;
  ownerId: string;
  createdAt: Date;
  publishedAt?: Date;
  categoryId: string | null;
  tags: readonly string[];
  features: readonly string[];
  impressions: number | null;
  brandImpressions: number | null;
  brandFirstEligiblePublishedAt?: Date | null;
  engagements: number | null;
}
export type DiscoveryAnchor = Pick<DiscoveryCandidate, 'categoryId' | 'tags' | 'features'>;
const DAY = 86_400_000;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const measured = (value: number | null): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function overlap(anchor: readonly string[], candidate: readonly string[]) {
  const unique = [...new Set(anchor)];
  if (!unique.length) return 0.5;
  const present = new Set(candidate);
  return unique.filter(value => present.has(value)).length / unique.length;
}

function relativeExposure(value: number | null, population: readonly number[]) {
  // Missing/insufficient measurement is neutral, not proof of zero exposure.
  if (!measured(value) || population.length < 2) return 0.5;
  const min = Math.log1p(Math.min(...population));
  const max = Math.log1p(Math.max(...population));
  return max === min ? 0.5 : 1 - clamp((Math.log1p(value) - min) / (max - min));
}

export function scoreDiscoveryCandidates<T extends DiscoveryCandidate>(
  candidates: readonly T[], anchor: DiscoveryAnchor, now: number,
): Array<{row:T;score:number}> {
  const itemExposure = candidates.map(row => row.impressions).filter(measured);
  const brandExposure = Array.from(new Map(candidates.filter(row => measured(row.brandImpressions))
    .map(row => [row.ownerId, row.brandImpressions!])).values());
  return candidates.map(row => {
    const age = Math.max(0, (now - (row.publishedAt ?? row.createdAt).getTime()) / DAY);
    const relevance = 0.45 * overlap(anchor.features, row.features) +
      0.35 * overlap(anchor.tags, row.tags) +
      0.20 * (anchor.categoryId ? Number(anchor.categoryId === row.categoryId) : 0.5);
    const brandAge = row.brandFirstEligiblePublishedAt && Number.isFinite(row.brandFirstEligiblePublishedAt.getTime())
      ? Math.exp(-Math.max(0,(now-row.brandFirstEligiblePublishedAt.getTime())/DAY)/7) : 0.5;
    const fairness = 0.40 * relativeExposure(row.impressions, itemExposure) +
      0.30 * relativeExposure(row.brandImpressions, brandExposure) +
      0.15 * Math.exp(-age / 7) + 0.15 * brandAge;
    // Counted opens/clicks are events, not unique viewers, and may overlap.
    // Only use a bounded, smoothed event rate where the numerator and
    // denominator are actually observed; missing instrumentation is neutral.
    const engagement = measured(row.impressions) && measured(row.engagements)
      ? clamp((Math.min(row.engagements, row.impressions) + 10) / (row.impressions + 20))
      : 0.5;
    const freshAndEngagement = 0.60 * Math.exp(-age / 14) + 0.40 * engagement;
    return {row, score: 0.60 * relevance + 0.25 * fairness + 0.15 * freshAndEngagement};
  }).sort((a,b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
}

export function rankDiscovery<T extends DiscoveryCandidate>(
  candidates: readonly T[], anchor: DiscoveryAnchor, now: number,
): T[] {
  const remaining = scoreDiscoveryCandidates(candidates, anchor, now).map(value => value.row);
  const result: T[] = [];
  // Enforce diversity in stable six-card groups, only where distinct eligible
  // owners exist. Explicit sort modes do not call this function.
  while (remaining.length) {
    const target = Math.min(DISCOVERY_MIN_BRANDS, new Set(remaining.map(row => row.ownerId)).size, remaining.length);
    const shown = new Set<string>();
    for (let offset = 0; offset < DISCOVERY_PAGE_GROUP && remaining.length; offset++) {
      const slots = Math.min(DISCOVERY_PAGE_GROUP - offset, remaining.length);
      const lastOwner = result[result.length - 1]?.ownerId;
      const needNew = target - shown.size >= slots;
      const allowed = remaining.map((row,index) => ({row,index}))
        .filter(item => !needNew || !shown.has(item.row.ownerId));
      const choice = allowed.find(item => item.row.ownerId !== lastOwner) ?? allowed[0] ??
        remaining.map((row,index) => ({row,index})).find(item => item.row.ownerId !== lastOwner) ?? {index:0,row:remaining[0]};
      remaining.splice(choice.index,1);
      shown.add(choice.row.ownerId);
      result.push(choice.row);
    }
  }
  return result;
}
