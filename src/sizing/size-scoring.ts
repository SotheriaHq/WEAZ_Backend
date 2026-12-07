
import { FabricStretch } from '@prisma/client';

export type FitDirection = 'BOTH' | 'OVER_ONLY';

export type MeasurementScore = {
  score: number;
  inside: boolean;
  nearUpperBoundary: boolean;
};

const MIN_TOLERANCE_CM = 4;
const TOLERANCE_SHARE_OF_WIDTH = 0.6;

const EDGE_SCORE = 0.9;

export function stretchMultiplier(stretch: FabricStretch): number {
  if (stretch === FabricStretch.HIGH) return 1.45;
  if (stretch === FabricStretch.MEDIUM) return 1.2;
  return 1;
}

export function scoreMeasurement(
  value: number,
  min: number,
  max: number,
  options: { stretch?: FabricStretch; direction?: FitDirection } = {},
): MeasurementScore {
  const width = Math.max(1, max - min);
  const boundary = Math.max(1, width * 0.12);
  const tolerance =
    Math.max(MIN_TOLERANCE_CM, width * TOLERANCE_SHARE_OF_WIDTH) *
    stretchMultiplier(options.stretch ?? FabricStretch.UNKNOWN);

  if (value >= min && value <= max) {
    const nearUpperBoundary = max - value <= boundary;
    const nearLowerBoundary = value - min <= boundary;
    return {
      score: nearUpperBoundary || nearLowerBoundary ? EDGE_SCORE : 1,
      inside: true,
      nearUpperBoundary,
    };
  }

  const below = value < min;

  if (below && options.direction === 'OVER_ONLY') {
    return { score: EDGE_SCORE, inside: true, nearUpperBoundary: false };
  }

  const distance = below ? min - value : value - max;
  const ratio = distance / tolerance;
  return {
    score: EDGE_SCORE / (1 + ratio * ratio),
    inside: false,
    nearUpperBoundary: !below && distance <= boundary * 2,
  };
}

const PRIMARY_FLOOR = 0.2;

export function primaryFactor(primaryScore: number | null): number {
  if (primaryScore == null) return 1;
  return PRIMARY_FLOOR + (1 - PRIMARY_FLOOR) * primaryScore;
}
