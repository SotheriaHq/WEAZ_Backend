import { MarketSectionConfig, Prisma } from '@prisma/client';
import {
  MARKET_SECTION_CODE_DEFAULTS,
  SUPPORTED_MARKET_SECTION_KEYS,
} from 'src/market/market-governance-config.service';
import { mergePipelineSpecsStrict } from 'src/market/pipeline/market-published-specs';
import { PipelineSpec } from 'src/market/pipeline/market-pipeline.types';
import { lockForTransaction } from 'src/common/transaction-lock.util';
import { MarketSectionItemDto } from 'src/market/dto/market-section.dto';

export const lockClassicRails = (tx: Prisma.TransactionClient) =>
  lockForTransaction(tx, 'market-classic-rails');

export interface MarketSectionPresentation {
  sectionKey: string;
  title: string;
  subtitle: string | null;
  enabled: boolean;
  status: 'DRAFT' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  sourceType: string;
  rankingProfileKey: string | null;
  displayOrder: number;
  previewItemLimit: number;
  detailPageLimit: number;
  minimumItems: number;
  viewAllEnabled: boolean;
  viewAllLabel: string | null;
  fallbackMode: string;
  fallbackSectionKey: string | null;
  guestEnabled: boolean;
  requiresAuth: boolean;
  newBrandReservedRatio: number;
  metadata: Prisma.JsonValue | null;
  startsAt: string | null;
  endsAt: string | null;
}

export interface MarketSectionDraftDefinition {
  spec: PipelineSpec;
  presentation: MarketSectionPresentation;
}

type CarriedColumns = Pick<
  MarketSectionPresentation,
  | 'sourceType'
  | 'rankingProfileKey'
  | 'viewAllEnabled'
  | 'viewAllLabel'
  | 'fallbackMode'
  | 'fallbackSectionKey'
  | 'newBrandReservedRatio'
  | 'metadata'
>;

export function isClassicSectionKey(key: string): boolean {
  return (SUPPORTED_MARKET_SECTION_KEYS as readonly string[]).includes(key);
}

export function carriedColumns(
  key: string,
  row: MarketSectionConfig | null,
): CarriedColumns {
  if (row)
    return {
      sourceType: row.sourceType,
      rankingProfileKey: row.rankingProfileKey,
      viewAllEnabled: row.viewAllEnabled,
      viewAllLabel: row.viewAllLabel,
      fallbackMode: row.fallbackMode,
      fallbackSectionKey: row.fallbackSectionKey,
      newBrandReservedRatio: row.newBrandReservedRatio,
      metadata: row.metadata ?? null,
    };
  const fallback = MARKET_SECTION_CODE_DEFAULTS.find(
    (config) => config.sectionKey === key,
  );
  return {
    sourceType: fallback?.sourceType ?? 'PRODUCT',
    rankingProfileKey: fallback?.rankingProfileKey ?? null,
    viewAllEnabled: fallback?.viewAllEnabled ?? true,
    viewAllLabel: fallback?.viewAllLabel ?? null,
    fallbackMode: fallback?.fallbackMode ?? 'CODE_DEFAULTS',
    fallbackSectionKey: fallback?.fallbackSectionKey ?? null,
    newBrandReservedRatio: fallback?.newBrandReservedRatio ?? 0,
    metadata: (fallback?.metadata as Prisma.JsonValue | undefined) ?? null,
  };
}

export function derivePresentation(
  spec: PipelineSpec,
  carried: CarriedColumns,
): MarketSectionPresentation {
  const classic = isClassicSectionKey(spec.key);
  return {
    sectionKey: spec.key,
    title: spec.title,
    subtitle: spec.subtitle,
    enabled: classic && spec.status === 'ACTIVE',
    status: classic ? spec.status : 'DRAFT',
    sourceType: carried.sourceType,
    rankingProfileKey: carried.rankingProfileKey,
    displayOrder: spec.placement.order,
    previewItemLimit: spec.capacity.preview,
    detailPageLimit: spec.capacity.page,
    minimumItems: spec.capacity.minItems,
    viewAllEnabled: carried.viewAllEnabled,
    viewAllLabel: carried.viewAllLabel,
    fallbackMode: carried.fallbackMode,
    fallbackSectionKey: carried.fallbackSectionKey,
    guestEnabled: spec.audience.guests,
    requiresAuth: !spec.audience.guests,
    newBrandReservedRatio: carried.newBrandReservedRatio,
    metadata: carried.metadata,
    startsAt: spec.schedule.startsAt,
    endsAt: spec.schedule.endsAt,
  };
}

export function presentationColumns(presentation: MarketSectionPresentation) {
  return {
    title: presentation.title,
    subtitle: presentation.subtitle,
    enabled: presentation.enabled,
    status: presentation.status,
    sourceType: presentation.sourceType as MarketSectionConfig['sourceType'],
    rankingProfileKey: presentation.rankingProfileKey,
    displayOrder: presentation.displayOrder,
    previewItemLimit: presentation.previewItemLimit,
    detailPageLimit: presentation.detailPageLimit,
    minimumItems: presentation.minimumItems,
    viewAllEnabled: presentation.viewAllEnabled,
    viewAllLabel: presentation.viewAllLabel,
    fallbackMode: presentation.fallbackMode,
    fallbackSectionKey: presentation.fallbackSectionKey,
    guestEnabled: presentation.guestEnabled,
    requiresAuth: presentation.requiresAuth,
    newBrandReservedRatio: presentation.newBrandReservedRatio,
    metadata:
      presentation.metadata === null
        ? Prisma.JsonNull
        : (presentation.metadata as Prisma.InputJsonValue),
    startsAt: presentation.startsAt ? new Date(presentation.startsAt) : null,
    endsAt: presentation.endsAt ? new Date(presentation.endsAt) : null,
  };
}

export function mergeSectionSpecs(
  published: readonly unknown[],
  candidate?: PipelineSpec,
): PipelineSpec[] {
  return mergePipelineSpecsStrict(published, candidate);
}

const PREVIEW_ITEMS = 12;

export interface MarketSectionPreviewSummary {
  title: string;
  subtitle: string | null;
  template: string;
  productList: boolean;
  fallbackUsed: boolean;
  fallbackReason: string | null;
  candidateCount: number;
  minItems: number;
  items: Array<{
    id: string;
    title: string;
    entityType: MarketSectionItemDto['entityType'];
    imageUrl: string | null;
    fileId: string | null;
    price: number | null;
    currency: string | null;
  }>;
}

export function summarisePreview(result: {
  kind: string;
  section: {
    title: string;
    subtitle: string | null;
    template: string;
    metadata: {
      fallbackUsed: boolean;
      fallbackReason: string | null;
      candidateCount: number;
      minItems: number;
    };
  };
  data?: { items: readonly MarketSectionItemDto[] };
}): MarketSectionPreviewSummary {
  const { section } = result;
  const items = result.kind === 'catalogue' ? (result.data?.items ?? []) : [];
  return {
    title: section.title,
    subtitle: section.subtitle,
    template: section.template,
    productList: result.kind === 'catalogue',
    fallbackUsed: section.metadata.fallbackUsed,
    fallbackReason: section.metadata.fallbackReason,
    candidateCount: section.metadata.candidateCount,
    minItems: section.metadata.minItems,
    items: items.slice(0, PREVIEW_ITEMS).map((item) => ({
      id: item.id,
      title: item.title,
      entityType: item.entityType,
      imageUrl: item.media?.thumbnailUrl ?? item.media?.url ?? null,
      fileId: item.media?.fileId ?? null,
      price: item.price?.effectiveAmount ?? null,
      currency: item.price?.currency ?? null,
    })),
  };
}
