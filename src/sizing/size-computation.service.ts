import { Injectable, NotFoundException } from '@nestjs/common';
import {
  Prisma,
  FabricStretch,
  FitPreference,
  FitType,
  GarmentCategory,
  RecommendationConfidenceLabel,
  SizingRegion,
} from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CanonicalMeasurementKey,
  MeasurementGender,
  MeasurementNormalizationService,
} from './measurement-normalization.service';
import { SizeRecommendationResponseDto } from './dto/size-recommendation.dto';
import {
  sizingBodyFromProfileGender,
  type SizingBody,
} from '../common/profile-gender';
import {
  applyBodyBands,
  inseamLengthClass,
  sleeveLengthClass,
} from './chart-bands';
import {
  auditMeasurements,
  labelFor,
  type MeasurementProblem,
} from './measurement-integrity';
import {
  type FitDirection,
  primaryFactor,
  scoreMeasurement,
} from './size-scoring';

type ChartSource =
  | 'PRODUCT_METADATA'
  | 'PRODUCT'
  | 'VARIANT_METADATA'
  | 'VARIANT'
  | 'CATEGORY'
  | 'BRAND'
  | 'REGIONAL'
  | 'INTERNATIONAL'
  | 'NONE';

type WeightedSlot = {
  key: CanonicalMeasurementKey;
  weight: number;
  primary?: boolean;
  direction?: FitDirection;
};

type SelectedChartVersion = {
  source: ChartSource;
  version: any | null;
};

type ScoreRow = {
  row: any;
  score: number;
  baseScore: number;
  reasons: string[];
  warnings: string[];
  usedMeasurements: string[];
};

const CONFIDENCE_BANDS: Array<{
  min: number;
  label: RecommendationConfidenceLabel;
}> = [
  { min: 0.9, label: RecommendationConfidenceLabel.VERY_HIGH },
  { min: 0.8, label: RecommendationConfidenceLabel.HIGH },
  { min: 0.65, label: RecommendationConfidenceLabel.MODERATE },
  { min: 0, label: RecommendationConfidenceLabel.LOW },
];

export const GARMENT_MEASUREMENT_WEIGHTS: Record<
  GarmentCategory,
  WeightedSlot[]
> = {
  [GarmentCategory.TOP]: [
    { key: 'CHEST_BUST', weight: 65, primary: true },
    { key: 'SHOULDER', weight: 25 },
    { key: 'WAIST', weight: 10, direction: 'OVER_ONLY' },
  ],
  [GarmentCategory.BOTTOM]: [
    { key: 'WAIST', weight: 55, primary: true },
    { key: 'HIP_SEAT', weight: 45, primary: true },
  ],
  [GarmentCategory.GOWN]: [
    { key: 'CHEST_BUST', weight: 30, primary: true },
    { key: 'WAIST', weight: 25, primary: true },
    { key: 'HIP_SEAT', weight: 35, primary: true },
    { key: 'SHOULDER', weight: 10 },
  ],
  [GarmentCategory.DRESS]: [
    { key: 'CHEST_BUST', weight: 30, primary: true },
    { key: 'WAIST', weight: 25, primary: true },
    { key: 'HIP_SEAT', weight: 35, primary: true },
    { key: 'SHOULDER', weight: 10 },
  ],
  [GarmentCategory.FORMAL_SHIRT]: [
    { key: 'NECK_COLLAR', weight: 55, primary: true },
    { key: 'CHEST_BUST', weight: 30 },
    { key: 'SHOULDER', weight: 15 },
  ],
  [GarmentCategory.JACKET]: [
    { key: 'CHEST_BUST', weight: 65, primary: true },
    { key: 'SHOULDER', weight: 25 },
    { key: 'WAIST', weight: 10, direction: 'OVER_ONLY' },
  ],
  [GarmentCategory.SKIRT]: [
    { key: 'WAIST', weight: 55, primary: true },
    { key: 'HIP_SEAT', weight: 45, primary: true },
  ],
  [GarmentCategory.UNISEX_TOP]: [
    { key: 'CHEST_BUST', weight: 65, primary: true },
    { key: 'SHOULDER', weight: 25 },
    { key: 'WAIST', weight: 10, direction: 'OVER_ONLY' },
  ],
  [GarmentCategory.UNISEX_BOTTOM]: [
    { key: 'HIP_SEAT', weight: 45, primary: true },
    { key: 'WAIST', weight: 55, primary: true },
  ],
  [GarmentCategory.OTHER]: [
    { key: 'CHEST_BUST', weight: 40, primary: true },
    { key: 'WAIST', weight: 25 },
    { key: 'HIP_SEAT', weight: 25 },
    { key: 'SHOULDER', weight: 10 },
  ],
};

@Injectable()
export class SizeComputationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly measurementNormalizer: MeasurementNormalizationService,
  ) {}

  private profileMeasurementsInCm(profile: any): Record<string, unknown> {
    const raw =
      profile?.measurements &&
      typeof profile.measurements === 'object' &&
      !Array.isArray(profile.measurements)
        ? (profile.measurements as Record<string, unknown>)
        : {};
    const preferredUnit = String(profile?.preferredLengthUnit ?? 'CM')
      .trim()
      .toUpperCase();
    if (preferredUnit !== 'IN') return raw;
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => {
        const scalar =
          typeof value === 'number'
            ? value
            : typeof value === 'string'
              ? Number(value.trim())
              : NaN;
        if (!Number.isFinite(scalar) || scalar <= 0) return [key, value];
        return [key, Math.round(scalar * 2.54 * 10) / 10];
      }),
    );
  }

  async getComputedUserSizing(userId: string, region?: SizingRegion) {
    const [profile, identity] = await Promise.all([
      (this.prisma as any).userSizeFitProfile.findUnique({
        where: { userId },
      }),
      this.loadSizingBody(userId),
    ]);
    const selectedRegion = this.normalizeRegion(
      region ?? profile?.preferredSizingRegion,
    );
    const preferredUnit = profile?.preferredLengthUnit ?? 'CM';
    const fitPreference = profile?.fitPreference ?? FitPreference.REGULAR;
    const measurementsCm = this.profileMeasurementsInCm(profile);
    const gender = identity.body;
    const normalized = this.measurementNormalizer.normalizeRecord(
      measurementsCm,
      {
        gender,
      },
    );
    const staleMeasurementWarning = this.isProfileStale(profile);

    const categories = [
      GarmentCategory.TOP,
      GarmentCategory.BOTTOM,
      GarmentCategory.DRESS,
      GarmentCategory.FORMAL_SHIRT,
      GarmentCategory.JACKET,
    ];

    const profileCharts = await this.selectProfileChartVersions(selectedRegion, categories);
    const categoryEntries = await Promise.all(
      categories.map(async (garmentCategory) => {
        const selectedChart = profileCharts.get(garmentCategory) ?? { source: 'NONE' as const, version: null };
        const result = this.computeAgainstChart({
          chartSelection: selectedChart,
          garmentCategory,
          region: selectedRegion,
          normalizedMeasurements: normalized.canonicalMeasurements,
          fitPreference,
          productFitType: null,
          fabricStretch: FabricStretch.UNKNOWN,
          staleMeasurementWarning,
          sizingBody: identity.body,
          context: 'PROFILE',
        });
        return [this.categoryResponseKey(garmentCategory), result];
      }),
    );

    const categoryBreakdown = Object.fromEntries(categoryEntries);
    const primary =
      (categoryBreakdown.tops?.recommendedSize
        ? categoryBreakdown.tops
        : null) ??
      Object.values(categoryBreakdown).find(
        (entry: any) => entry?.recommendedSize,
      ) ??
      categoryBreakdown.tops;

    const measurementProblems = auditMeasurements(
      normalized.canonicalMeasurements,
    ).problems;

    return {
      measurementProblems,
      estimatedSize: primary?.estimatedSize ?? null,
      displayRange: primary?.displayRange ?? null,
      confidenceScore: primary?.confidenceScore ?? 0,
      confidenceLabel:
        primary?.confidenceLabel ?? RecommendationConfidenceLabel.LOW,
      preferredRegion: selectedRegion,
      preferredUnit,
      fitPreference,
      categoryBreakdown,
      missingBaselineMeasurements: this.resolveMissingBaseline(
        normalized.canonicalMeasurements,
      ),
      staleMeasurementWarning,
      measurementUpdatePrompt: {
        requiredMeasurements: this.measurementNormalizer.canonicalBaselineKeys,
        missingMeasurements: this.resolveMissingBaseline(
          normalized.canonicalMeasurements,
        ),
      },
    };
  }

  async computeProductRecommendation(
    userId: string,
    productId: string,
    options: {
      variantId?: string | null;
      region?: SizingRegion | string | null;
      selectedSize?: string | null;
      measurementsOverride?: Record<string, unknown> | null;
    } = {},
  ): Promise<SizeRecommendationResponseDto> {
    const [profile, product, identity] = await Promise.all([
      (this.prisma as any).userSizeFitProfile.findUnique({ where: { userId } }),
      (this.prisma as any).product.findFirst({
        where: { id: productId, deletedAt: null, isActive: true },
        include: {
          brand: { select: { id: true, ownerId: true } },
          variants: { include: { sizingMetadata: true } },
          category: { select: { id: true, slug: true, name: true } },
          categoryType: { select: { id: true, slug: true, name: true } },
          sizingMetadata: true,
        },
      }),
      this.loadSizingBody(userId),
    ]);

    if (!product) {
      throw new NotFoundException('Product not found');
    }

    const selectedVariant = options.variantId
      ? (product.variants ?? []).find(
          (variant: any) => variant.id === options.variantId,
        )
      : null;
    const selectedRegion = this.normalizeRegion(
      options.region ??
        product.sizingMetadata?.region ??
        profile?.preferredSizingRegion,
    );
    const garmentCategory = this.resolveGarmentCategory(
      product,
      selectedVariant,
    );
    const gender =
      this.resolveProductGender(product) ?? identity.body;
    const measurementSource =
      options.measurementsOverride ?? this.profileMeasurementsInCm(profile);
    const normalized = this.measurementNormalizer.normalizeRecord(
      measurementSource,
      { gender },
    );
    const productFitType = this.resolveProductFitType(product, selectedVariant);
    const fabricStretch =
      selectedVariant?.sizingMetadata?.fabricStretch ??
      product.sizingMetadata?.fabricStretch ??
      FabricStretch.UNKNOWN;
    const selectedChart = await this.selectChartVersion({
      product,
      variant: selectedVariant,
      region: selectedRegion,
      garmentCategory,
    });

    const response = this.computeAgainstChart({
      chartSelection: selectedChart,
      garmentCategory,
      region: selectedRegion,
      normalizedMeasurements: normalized.canonicalMeasurements,
      fitPreference: profile?.fitPreference ?? FitPreference.REGULAR,
      productFitType,
      fabricStretch,
      staleMeasurementWarning: this.isProfileStale(profile),
      availableSizes: this.resolveAvailableSizes(product),
      sizingBody: gender === 'MEN' || gender === 'WOMEN' || gender === 'UNISEX'
        ? gender
        : identity.body,
    });

    if (
      options.selectedSize &&
      response.recommendedSize &&
      options.selectedSize !== response.recommendedSize
    ) {
      response.warnings.push(
        'Selected size differs from the computed recommendation.',
      );
    }

    return {
      ...response,
      normalizedMeasurements: normalized.canonicalMeasurements,
      userFitPreference: profile?.fitPreference ?? FitPreference.REGULAR,
      productFitType,
      fabricStretch,
    };
  }

  async buildCartRecommendationSnapshot(
    userId: string,
    product: any,
    input: {
      selectedSize?: string | null;
      selectedColor?: string | null;
      variantId?: string | null;
      measurementsOverride?: Record<string, unknown> | null;
    } = {},
  ): Promise<Record<string, unknown> | null> {
    try {
      const recommendation = await this.computeProductRecommendation(
        userId,
        product.id,
        {
          variantId: input.variantId,
          selectedSize: input.selectedSize,
          measurementsOverride: input.measurementsOverride,
        },
      );
      return this.toSnapshotJson(recommendation, {
        selectedSize: input.selectedSize ?? null,
        userFitPreference: null,
      });
    } catch {
      return null;
    }
  }

  async stageCustomOrderMeasurementContribution(customOrderId: string) {
    const order = await (this.prisma as any).customOrder.findUnique({
      where: { id: customOrderId },
      select: {
        id: true,
        buyerId: true,
        measurementSnapshotJson: true,
      },
    });
    if (!order) {
      throw new NotFoundException('Custom order not found');
    }

    const profile = await (this.prisma as any).userSizeFitProfile.findUnique({
      where: { userId: order.buyerId },
    });
    const normalized = this.measurementNormalizer.normalizeRecord(
      order.measurementSnapshotJson ?? {},
    );
    const current = this.measurementNormalizer.normalizeRecord(
      this.profileMeasurementsInCm(profile),
    );
    const preservedConflicts: Record<
      string,
      { current: number; incoming: number }
    > = {};
    const acceptedMeasurements: Record<string, number> = {};

    for (const [key, value] of Object.entries(
      normalized.canonicalMeasurements,
    )) {
      const currentValue = current.canonicalMeasurements[key];
      if (
        typeof currentValue === 'number' &&
        Math.abs(currentValue - value) > 0.5
      ) {
        preservedConflicts[key] = { current: currentValue, incoming: value };
      } else {
        acceptedMeasurements[key] = value;
      }
    }

    return (this.prisma as any).customOrderMeasurementContribution.create({
      data: {
        id: uuidv4(),
        customOrderId: order.id,
        userId: order.buyerId,
        profileId: profile?.id ?? null,
        profileVersionBefore: profile?.version ?? null,
        sourceMeasurements: order.measurementSnapshotJson ?? {},
        normalizedMeasurements: normalized.canonicalMeasurements,
        acceptedMeasurements,
        preservedConflicts,
        unmappedMeasurements: normalized.unknownMeasurements,
        status:
          Object.keys(preservedConflicts).length > 0
            ? 'REVIEW_REQUIRED'
            : 'STAGED',
      },
    });
  }

  toSnapshotJson(
    recommendation: SizeRecommendationResponseDto,
    context: {
      selectedSize?: string | null;
      userFitPreference?: string | null;
    } = {},
  ): Record<string, unknown> {
    const selectedSize =
      context.selectedSize ?? recommendation.recommendedSize ?? null;
    return {
      recommendedSize: recommendation.recommendedSize,
      selectedSize,
      alternativeSize: recommendation.alternativeSize,
      displayRange: recommendation.displayRange,
      confidenceScore: recommendation.confidenceScore,
      confidenceLabel: recommendation.confidenceLabel,
      reasonSummary: recommendation.reasons,
      warningsSummary: recommendation.warnings,
      chartSource: recommendation.chartSource,
      chartId: recommendation.chartId ?? null,
      chartVersionId: recommendation.chartVersionId ?? null,
      chartVersion: recommendation.chartVersion,
      selectedRegion: recommendation.selectedRegion,
      garmentCategory: recommendation.garmentCategory,
      userFitPreference:
        context.userFitPreference ?? recommendation.userFitPreference ?? null,
      productFitType: recommendation.productFitType ?? null,
      fabricStretch: recommendation.fabricStretch ?? null,
      wasManuallyChanged:
        Boolean(selectedSize) &&
        Boolean(recommendation.recommendedSize) &&
        selectedSize !== recommendation.recommendedSize,
      generatedAt: new Date().toISOString(),
    };
  }

  private computeAgainstChart(input: {
    chartSelection: SelectedChartVersion;
    garmentCategory: GarmentCategory;
    region: SizingRegion;
    normalizedMeasurements: Record<string, number>;
    fitPreference?: FitPreference | string | null;
    productFitType?: FitType | null;
    fabricStretch?: FabricStretch | null;
    staleMeasurementWarning?: boolean;
    availableSizes?: Set<string>;
    sizingBody?: SizingBody;
    context?: 'PRODUCT' | 'PROFILE';
  }): SizeRecommendationResponseDto {
    const version = input.chartSelection.version;
    const rawRows = Array.isArray(version?.rows) ? version.rows : [];
    const fallbackSource = [
      'REGIONAL',
      'INTERNATIONAL',
      'SYSTEM',
      'CATEGORY',
    ].includes(input.chartSelection.source);
    const rows =
      fallbackSource && rawRows.length > 0
        ? applyBodyBands(
            rawRows,
            input.region,
            input.sizingBody ?? 'UNISEX',
          )
        : rawRows;
    const weights =
      GARMENT_MEASUREMENT_WEIGHTS[input.garmentCategory] ??
      GARMENT_MEASUREMENT_WEIGHTS[GarmentCategory.OTHER];

    const audit = auditMeasurements(input.normalizedMeasurements);
    const measurements = audit.trusted;
    const measurementProblems = audit.problems;

    const missingMeasurements = weights
      .filter((slot) => measurements[slot.key] == null)
      .map((slot) => slot.key);

    if (!version || rows.length === 0) {
      return {
        estimatedSize: null,
        recommendedSize: null,
        displayRange: null,
        alternativeSize: null,
        confidenceScore: 0,
        confidenceLabel: RecommendationConfidenceLabel.LOW,
        reasons: [],
        warnings: [
          input.context === 'PROFILE'
            ? `Standard ${input.region} sizing charts have not been published yet, so a size cannot be estimated. This is a setup step on our side, not something missing from your measurements.`
            : 'No approved sizing chart is available for this product or category.',
        ],
        chartSource: null,
        chartVersion: null,
        chartId: null,
        chartVersionId: null,
        selectedRegion: input.region,
        garmentCategory: input.garmentCategory,
        manualOverrideAllowed: true,
        missingMeasurements,
        usedMeasurements: [],
        fallbackUsed: true,
        staleMeasurementWarning: input.staleMeasurementWarning ?? false,
        sizeChartUnavailable: true,
        measurementProblems,
      };
    }

    const primarySlots = weights.filter((slot) => slot.primary);
    const untrustedPrimary = primarySlots.filter(
      (slot) => measurements[slot.key] == null,
    );
    if (primarySlots.length > 0 && untrustedPrimary.length === primarySlots.length) {
      const blocking = untrustedPrimary.map((slot) => slot.key);
      const explained = measurementProblems.filter((problem) =>
        blocking.includes(problem.key),
      );
      return {
        estimatedSize: null,
        recommendedSize: null,
        displayRange: null,
        alternativeSize: null,
        confidenceScore: 0,
        confidenceLabel: RecommendationConfidenceLabel.LOW,
        reasons: [],
        warnings: [
          explained.length > 0
            ? `${explained.map((problem) => problem.message).join(' ')} Until that is corrected ARU will not guess a size for you.`
            : `${blocking.map((key) => labelFor(key)).join(' and ')} ${blocking.length === 1 ? 'is the measurement that decides' : 'are the measurements that decide'} this size, so it cannot be worked out without ${blocking.length === 1 ? 'it' : 'them'}.`,
        ],
        chartSource: input.chartSelection.source,
        chartVersion: version.version ?? null,
        chartId: version.chartId ?? version.chart?.id ?? null,
        chartVersionId: version.id ?? null,
        selectedRegion: input.region,
        garmentCategory: input.garmentCategory,
        manualOverrideAllowed: true,
        missingMeasurements,
        usedMeasurements: [],
        fallbackUsed: true,
        staleMeasurementWarning: input.staleMeasurementWarning ?? false,
        measurementProblems,
        primaryMeasurementUnavailable: true,
      };
    }

    let candidateRows = rows;
    if (input.availableSizes && input.availableSizes.size > 0) {
      const filtered = rows.filter((row: any) =>
        input.availableSizes.has(String(row.sizeLabel)),
      );
      if (filtered.length > 0) {
        candidateRows = filtered;
      }
    }

    const disagreement = this.measurementDisagreement(
      candidateRows,
      weights,
      measurements,
    );

    const scores = candidateRows
      .map((row: any) =>
        this.scoreRow(row, weights, measurements, {
          fitPreference: input.fitPreference,
          productFitType: input.productFitType,
          fabricStretch: input.fabricStretch ?? FabricStretch.UNKNOWN,
        }),
      )
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(a.row.sortOrder ?? 0) - Number(b.row.sortOrder ?? 0),
      );

    const best = scores[0];
    const alternative = scores[1] ?? null;
    const usedMeasurements = Array.from(
      new Set<string>(scores.flatMap((score) => score.usedMeasurements)),
    );

    if (!best || usedMeasurements.length === 0) {
      return {
        estimatedSize: null,
        recommendedSize: null,
        displayRange: null,
        alternativeSize: null,
        confidenceScore: 0,
        confidenceLabel: RecommendationConfidenceLabel.LOW,
        reasons: [],
        warnings: [
          'Important measurements are missing, so ARU cannot compute a reliable size estimate.',
        ],
        chartSource: input.chartSelection.source,
        chartVersion: version.version ?? null,
        chartId: version.chartId ?? version.chart?.id ?? null,
        chartVersionId: version.id ?? null,
        selectedRegion: input.region,
        garmentCategory: input.garmentCategory,
        manualOverrideAllowed: true,
        missingMeasurements,
        usedMeasurements,
        fallbackUsed: true,
        staleMeasurementWarning: input.staleMeasurementWarning ?? false,
        measurementProblems,
      };
    }

    const fallbackUsed = ![
      'PRODUCT_METADATA',
      'PRODUCT',
      'VARIANT_METADATA',
      'VARIANT',
    ].includes(input.chartSelection.source);
    let confidence = best.score;
    if (fallbackUsed)
      confidence -=
        input.chartSelection.source === 'INTERNATIONAL' ? 0.15 : 0.1;
    if (input.staleMeasurementWarning) confidence -= 0.07;
    confidence -= Math.min(0.18, missingMeasurements.length * 0.03);
    confidence -= Math.min(0.25, measurementProblems.length * 0.08);
    confidence = this.clamp(confidence, 0, 1);

    const lengthClass = this.heightLengthClass(
      input.normalizedMeasurements.HEIGHT,
    );
    const sleeveClass = sleeveLengthClass(
      input.normalizedMeasurements.SLEEVE_LENGTH,
    );
    const inseamClass = inseamLengthClass(
      input.normalizedMeasurements.INSEAM,
    );

    if (disagreement) {
      confidence -= 0.12;
      confidence = this.clamp(confidence, 0, 1);
    }

    const displayRange =
      alternative && Math.abs(best.score - alternative.score) <= 0.12
        ? `${best.row.sizeLabel}-${alternative.row.sizeLabel}`
        : String(best.row.sizeLabel);
    const warnings = Array.from(
      new Set([
        ...best.warnings,
        ...(fallbackUsed
          ? [
              `Recommendation used ${input.chartSelection.source.toLowerCase()} fallback sizing data.`,
            ]
          : []),
        ...(input.staleMeasurementWarning
          ? [
              'Saved measurements may be stale. Update them for better accuracy.',
            ]
          : []),
        ...(missingMeasurements.length > 0
          ? [
              `Missing measurements reduce confidence: ${missingMeasurements.join(', ')}.`,
            ]
          : []),
        ...measurementProblems.map((problem) => problem.message),
        ...(disagreement
          ? [
              `Your ${labelFor(disagreement.low.key)} points at ${disagreement.low.sizeLabel} while ${labelFor(disagreement.high.key)} points at ${disagreement.high.sizeLabel}. The size shown follows ${labelFor(primarySlots[0]?.key ?? disagreement.low.key)}, which is what designates this garment. Worth re-taking the other with the measuring guide.`,
            ]
          : []),
        ...(lengthClass === 'TALL'
          ? ['You are taller than this chart is cut for — check the body and sleeve length before ordering.']
          : lengthClass === 'SHORT'
            ? ['You are shorter than this chart is cut for — check the body and sleeve length before ordering.']
            : []),
        ...(sleeveClass === 'LONG'
          ? ['Your arms are long for a regular sleeve — look for tall or long fits.']
          : sleeveClass === 'SHORT'
            ? ['Your arms are short for a regular sleeve — look for short fits.']
            : []),
        ...(inseamClass === 'LONG'
          ? ['Your inside leg is long for a regular trouser — look for long or tall fits.']
          : inseamClass === 'SHORT'
            ? ['Your inside leg is short for a regular trouser — look for short fits.']
            : []),
      ]),
    );

    return {
      estimatedSize: String(best.row.sizeLabel),
      recommendedSize: String(best.row.sizeLabel),
      displayRange,
      alternativeSize: alternative ? String(alternative.row.sizeLabel) : null,
      confidenceScore: Number(confidence.toFixed(2)),
      confidenceLabel: this.confidenceLabel(confidence),
      reasons: best.reasons,
      warnings,
      chartSource: input.chartSelection.source,
      chartVersion: version.version ?? null,
      chartId: version.chartId ?? version.chart?.id ?? null,
      chartVersionId: version.id ?? null,
      selectedRegion: input.region,
      garmentCategory: input.garmentCategory,
      manualOverrideAllowed: true,
      missingMeasurements,
      usedMeasurements,
      fallbackUsed,
      staleMeasurementWarning: input.staleMeasurementWarning ?? false,
      measurementProblems,
      measurementsDisagree: Boolean(disagreement),
    };
  }

  private measurementDisagreement(
    rows: any[],
    weights: WeightedSlot[],
    measurements: Record<string, number>,
  ): {
    low: { key: CanonicalMeasurementKey; sizeLabel: string };
    high: { key: CanonicalMeasurementKey; sizeLabel: string };
  } | null {
    const MAX_SIZE_DISAGREEMENT = 3;

    const votes: Array<{
      key: CanonicalMeasurementKey;
      order: number;
      sizeLabel: string;
    }> = [];
    for (const slot of weights) {
      if (!slot.primary) continue;
      const value = measurements[slot.key];
      if (value == null) continue;

      let best: { order: number; sizeLabel: string; score: number } | null = null;
      for (const row of rows) {
        const range = this.rangeFor(row, slot.key);
        if (!range) continue;
        const { score } = scoreMeasurement(value, range.min, range.max);
        if (!best || score > best.score) {
          best = {
            order: Number(row.sortOrder ?? 0),
            sizeLabel: String(row.sizeLabel),
            score,
          };
        }
      }
      if (best) votes.push({ key: slot.key, order: best.order, sizeLabel: best.sizeLabel });
    }

    if (votes.length < 2) return null;

    const sorted = [...votes].sort((a, b) => a.order - b.order);
    const low = sorted[0];
    const high = sorted[sorted.length - 1];
    if (high.order - low.order <= MAX_SIZE_DISAGREEMENT) return null;
    return {
      low: { key: low.key, sizeLabel: low.sizeLabel },
      high: { key: high.key, sizeLabel: high.sizeLabel },
    };
  }

  private scoreRow(
    row: any,
    weights: WeightedSlot[],
    measurements: Record<string, number>,
    context: {
      fitPreference?: FitPreference | string | null;
      productFitType?: FitType | null;
      fabricStretch: FabricStretch;
    },
  ): ScoreRow {
    const totalWeight = weights.reduce((sum, item) => sum + item.weight, 0);
    let weightedScore = 0;
    let primaryWeighted = 0;
    let primaryWeight = 0;
    const reasons: string[] = [];
    const warnings: string[] = [];
    const usedMeasurements: string[] = [];

    for (const slot of weights) {
      const value = measurements[slot.key];
      if (value == null) continue;
      const range = this.rangeFor(row, slot.key);
      if (!range) continue;
      usedMeasurements.push(slot.key);
      const slotScore = scoreMeasurement(value, range.min, range.max, {
        stretch: context.fabricStretch,
        direction: slot.direction,
      });
      weightedScore += slot.weight * slotScore.score;
      if (slot.primary) {
        primaryWeighted += slot.weight * slotScore.score;
        primaryWeight += slot.weight;
      }
      if (slotScore.inside) {
        reasons.push(
          `${this.measurementLabel(slot.key)} measurement fits ${row.sizeLabel} range.`,
        );
      } else {
        warnings.push(
          `${this.measurementLabel(slot.key)} is outside ${row.sizeLabel} range.`,
        );
      }
      if (slotScore.nearUpperBoundary) {
        warnings.push(
          `${this.measurementLabel(slot.key)} is close to the upper boundary for ${row.sizeLabel}.`,
        );
        if (
          context.fitPreference === FitPreference.LOOSE ||
          context.fitPreference === 'RELAXED' ||
          context.productFitType === FitType.SLIM ||
          context.fabricStretch === FabricStretch.NONE ||
          context.fabricStretch === FabricStretch.LOW
        ) {
          weightedScore -= slot.weight * 0.06;
        }
      }
    }

    const baseScore = totalWeight > 0 ? weightedScore / totalWeight : 0;
    const primaryScore = primaryWeight > 0 ? primaryWeighted / primaryWeight : null;
    const gatedScore = baseScore * primaryFactor(primaryScore);
    return {
      row,
      baseScore,
      score: this.clamp(gatedScore, 0, 1),
      reasons: Array.from(new Set(reasons)).slice(0, 5),
      warnings: Array.from(new Set(warnings)).slice(0, 5),
      usedMeasurements,
    };
  }

  private async selectProfileChartVersions(region: SizingRegion, categories: GarmentCategory[]): Promise<Map<GarmentCategory, SelectedChartVersion>> {
    if (!categories.length) return new Map();
    const choices = await this.prisma.$queryRaw<Array<{ garmentCategory: GarmentCategory; versionId: string; source: 'REGIONAL' | 'INTERNATIONAL' }>>(Prisma.sql`
      SELECT requested."garmentCategory", selected.id AS "versionId", selected.source
      FROM unnest(${categories}::"GarmentCategory"[]) AS requested("garmentCategory")
      JOIN LATERAL (
        SELECT version.id,
          CASE WHEN chart."scopeType"='REGIONAL' THEN 'REGIONAL' ELSE 'INTERNATIONAL' END AS source
        FROM "SizeChart" chart JOIN "SizeChartVersion" version ON version."chartId"=chart.id
        WHERE chart.status='APPROVED' AND version.status='APPROVED' AND version."isActive"
          AND chart."scopeId" IS NULL AND chart."garmentCategory"=requested."garmentCategory"
          AND ((chart."scopeType"='REGIONAL' AND chart.region=${region}::"SizingRegion")
            OR (chart."scopeType"='SYSTEM' AND chart.region='INTERNATIONAL'))
        ORDER BY CASE WHEN chart."scopeType"='REGIONAL' THEN 0 ELSE 1 END, version.version DESC, version.id ASC
        LIMIT 1
      ) selected ON TRUE
    `);
    const ids = [...new Set(choices.map((choice) => choice.versionId))];
    const versions = ids.length ? await this.prisma.sizeChartVersion.findMany({
      where: { id: { in: ids }, status: 'APPROVED', isActive: true, chart: { status: 'APPROVED' } },
      include: { chart: true, rows: { orderBy: { sortOrder: 'asc' } } },
    }) : [];
    const byId = new Map(versions.map((version) => [version.id, version]));
    return new Map(choices.map((choice) => [choice.garmentCategory, { source: choice.source, version: byId.get(choice.versionId) ?? null }]));
  }

  private async selectChartVersion(input: {
    product?: any;
    variant?: any;
    region: SizingRegion;
    garmentCategory: GarmentCategory;
  }): Promise<SelectedChartVersion> {
    const product = input.product;
    const variant = input.variant;

    const directProductVersion = await this.findUsableVersion(
      product?.sizingMetadata?.chartVersionId,
      product?.sizingMetadata?.chartId,
    );
    if (directProductVersion)
      return { source: 'PRODUCT_METADATA', version: directProductVersion };

    const productScoped = await this.findScopedVersion(
      'PRODUCT',
      product?.id,
      input.region,
      input.garmentCategory,
    );
    if (productScoped) return { source: 'PRODUCT', version: productScoped };

    const directVariantVersion = await this.findUsableVersion(
      variant?.sizingMetadata?.chartVersionId,
      variant?.sizingMetadata?.chartId,
    );
    if (directVariantVersion)
      return { source: 'VARIANT_METADATA', version: directVariantVersion };

    const variantScoped = await this.findScopedVersion(
      'VARIANT',
      variant?.id,
      input.region,
      input.garmentCategory,
    );
    if (variantScoped) return { source: 'VARIANT', version: variantScoped };

    const categoryTypeVersion = await this.findScopedVersion(
      'CATEGORY',
      product?.categoryTypeId,
      input.region,
      input.garmentCategory,
    );
    if (categoryTypeVersion)
      return { source: 'CATEGORY', version: categoryTypeVersion };

    const categoryVersion = await this.findScopedVersion(
      'CATEGORY',
      product?.categoryId,
      input.region,
      input.garmentCategory,
    );
    if (categoryVersion)
      return { source: 'CATEGORY', version: categoryVersion };

    const brandVersion = await this.findScopedVersion(
      'BRAND',
      product?.brandId,
      input.region,
      input.garmentCategory,
    );
    if (brandVersion) return { source: 'BRAND', version: brandVersion };

    const regionalVersion = await this.findScopedVersion(
      'REGIONAL',
      null,
      input.region,
      input.garmentCategory,
    );
    if (regionalVersion)
      return { source: 'REGIONAL', version: regionalVersion };

    const internationalVersion = await this.findScopedVersion(
      'SYSTEM',
      null,
      SizingRegion.INTERNATIONAL,
      input.garmentCategory,
    );
    if (internationalVersion)
      return { source: 'INTERNATIONAL', version: internationalVersion };

    return { source: 'NONE', version: null };
  }

  private async findUsableVersion(
    versionId?: string | null,
    chartId?: string | null,
  ) {
    if (versionId) {
      const version = await (this.prisma as any).sizeChartVersion.findFirst({
        where: { id: versionId, status: 'APPROVED', isActive: true },
        include: { chart: true, rows: { orderBy: { sortOrder: 'asc' } } },
      });
      if (version) return version;
    }
    if (chartId) {
      return (this.prisma as any).sizeChartVersion.findFirst({
        where: { chartId, status: 'APPROVED', isActive: true },
        include: { chart: true, rows: { orderBy: { sortOrder: 'asc' } } },
        orderBy: [{ version: 'desc' }],
      });
    }
    return null;
  }

  private async findScopedVersion(
    scopeType: string,
    scopeId: string | null | undefined,
    region: SizingRegion,
    garmentCategory: GarmentCategory,
  ) {
    const scopeWhere: Record<string, unknown> = { scopeType };
    if (scopeId) {
      scopeWhere.scopeId = scopeId;
    } else {
      scopeWhere.scopeId = null;
    }
    return (this.prisma as any).sizeChartVersion.findFirst({
      where: {
        status: 'APPROVED',
        isActive: true,
        chart: {
          ...scopeWhere,
          status: 'APPROVED',
          region,
          garmentCategory,
        },
      },
      include: { chart: true, rows: { orderBy: { sortOrder: 'asc' } } },
      orderBy: [{ version: 'desc' }],
    });
  }

  private resolveGarmentCategory(product: any, variant?: any): GarmentCategory {
    const metadataCategory =
      variant?.sizingMetadata?.garmentCategory ??
      product?.sizingMetadata?.garmentCategory;
    if (metadataCategory && metadataCategory !== GarmentCategory.OTHER) {
      return metadataCategory;
    }
    const haystack = [
      product?.name,
      product?.category?.slug,
      product?.category?.name,
      product?.categoryType?.slug,
      product?.categoryType?.name,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (/(formal|dress).*(shirt)|collar/.test(haystack))
      return GarmentCategory.FORMAL_SHIRT;
    if (/gown/.test(haystack)) return GarmentCategory.GOWN;
    if (/dress/.test(haystack)) return GarmentCategory.DRESS;
    if (/jacket|coat|blazer/.test(haystack)) return GarmentCategory.JACKET;
    if (/skirt/.test(haystack)) return GarmentCategory.SKIRT;
    if (/trouser|pants|jeans|shorts|bottom/.test(haystack))
      return GarmentCategory.BOTTOM;
    return GarmentCategory.TOP;
  }

  private resolveProductFitType(product: any, variant?: any): FitType | null {
    const metadataFit =
      variant?.sizingMetadata?.fitType ?? product?.sizingMetadata?.fitType;
    if (metadataFit) return metadataFit;
    switch (product?.fitPreference) {
      case FitPreference.SLIM:
        return FitType.SLIM;
      case FitPreference.LOOSE:
        return FitType.RELAXED;
      case FitPreference.OVERSIZED:
        return FitType.OVERSIZED;
      case FitPreference.REGULAR:
        return FitType.REGULAR;
      default:
        return null;
    }
  }

  private resolveProductGender(product: any): MeasurementGender | null {
    if (product?.customGender === 'MEN') return 'MEN';
    if (product?.customGender === 'WOMEN') return 'WOMEN';
    return null;
  }

  private resolveAvailableSizes(product: any): Set<string> {
    const sizes = new Set<string>();
    for (const size of product?.sizes ?? []) {
      if (size) sizes.add(String(size));
    }
    for (const variant of product?.variants ?? []) {
      if (variant?.size) sizes.add(String(variant.size));
    }
    return sizes;
  }

  private resolveMissingBaseline(
    measurements: Record<string, number>,
  ): string[] {
    return this.measurementNormalizer.canonicalBaselineKeys.filter(
      (key) => measurements[key] == null,
    );
  }

  private resolveProfileGender(
    measurements: unknown,
  ): MeasurementGender | null {
    if (
      !measurements ||
      typeof measurements !== 'object' ||
      Array.isArray(measurements)
    ) {
      return null;
    }
    const keys = Object.keys(measurements as Record<string, unknown>);
    if (keys.some((key) => key.startsWith('MEN_'))) return 'MEN';
    if (keys.some((key) => key.startsWith('WOMEN_'))) return 'WOMEN';
    return null;
  }

  private async loadSizingBody(
    userId: string,
  ): Promise<{ gender: string | null; body: SizingBody }> {
    const identity = await (this.prisma as any).userProfile?.findUnique?.({
      where: { userId },
      select: { gender: true },
    });
    const gender = identity?.gender ?? null;
    return {
      gender,
      body: sizingBodyFromProfileGender(gender),
    };
  }

  private isProfileStale(profile: any): boolean {
    if (!profile) return true;
    const lastUpdatedAt = profile.lastUpdatedAt
      ? new Date(profile.lastUpdatedAt).getTime()
      : 0;
    if (!lastUpdatedAt) return true;
    const days = Number(profile.requireUpdateEveryDays ?? 14);
    return Date.now() - lastUpdatedAt > days * 24 * 60 * 60 * 1000;
  }

  private rangeFor(
    row: any,
    key: CanonicalMeasurementKey,
  ): { min: number; max: number } | null {
    const map: Record<CanonicalMeasurementKey, [string, string]> = {
      HEIGHT: ['heightMinCm', 'heightMaxCm'],
      CHEST_BUST: ['chestBustMinCm', 'chestBustMaxCm'],
      WAIST: ['waistMinCm', 'waistMaxCm'],
      HIP_SEAT: ['hipSeatMinCm', 'hipSeatMaxCm'],
      SHOULDER: ['shoulderMinCm', 'shoulderMaxCm'],
      SLEEVE_LENGTH: ['sleeveLengthMinCm', 'sleeveLengthMaxCm'],
      INSEAM: ['inseamMinCm', 'inseamMaxCm'],
      NECK_COLLAR: ['neckCollarMinCm', 'neckCollarMaxCm'],
    };
    const [minKey, maxKey] = map[key];
    const min = this.toNumber(row[minKey]);
    const max = this.toNumber(row[maxKey]);
    if (min == null && max == null) return null;
    return {
      min: min ?? max,
      max: max ?? min,
    };
  }

  private heightLengthClass(heightCm: number | null | undefined): string | null {
    if (heightCm == null || !Number.isFinite(heightCm)) return null;
    if (heightCm < 167) return 'SHORT';
    if (heightCm > 183) return 'TALL';
    return 'REGULAR';
  }

  private confidenceLabel(score: number): RecommendationConfidenceLabel {
    return (
      CONFIDENCE_BANDS.find((band) => score >= band.min)?.label ??
      RecommendationConfidenceLabel.LOW
    );
  }

  private normalizeRegion(value: unknown): SizingRegion {
    const normalized = this.measurementNormalizer.normalizeRegion(value);
    return normalized as SizingRegion;
  }

  private categoryResponseKey(category: GarmentCategory): string {
    switch (category) {
      case GarmentCategory.TOP:
      case GarmentCategory.UNISEX_TOP:
        return 'tops';
      case GarmentCategory.BOTTOM:
      case GarmentCategory.UNISEX_BOTTOM:
        return 'bottoms';
      case GarmentCategory.GOWN:
      case GarmentCategory.DRESS:
        return 'gownsDresses';
      case GarmentCategory.FORMAL_SHIRT:
        return 'formalShirts';
      case GarmentCategory.JACKET:
        return 'jackets';
      default:
        return category.toLowerCase();
    }
  }

  private measurementLabel(key: CanonicalMeasurementKey): string {
    return key
      .toLowerCase()
      .replace(/_/g, '/')
      .replace(/\b\w/g, (char) => char.toUpperCase());
  }

  private toNumber(value: unknown): number | null {
    if (value == null) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (
      typeof value === 'object' &&
      typeof (value as any).toNumber === 'function'
    ) {
      return (value as any).toNumber();
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
  }
}
