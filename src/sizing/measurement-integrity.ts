
import type { CanonicalMeasurementKey } from './measurement-normalization.service';

export type MeasurementProblemCode =
  | 'IMPLAUSIBLE'
  /** Possible on any body, but not on one of this height. */
  | 'OUT_OF_PROPORTION'
  /** Looks like a girth measured across the front rather than all the way round. */
  | 'LIKELY_HALF_GIRTH'
  /** Looks like inches typed into a centimetre field. */
  | 'LIKELY_INCHES';

export type MeasurementProblem = {
  key: CanonicalMeasurementKey;
  code: MeasurementProblemCode;
  value: number;
  message: string;
  expected?: { min: number; max: number };
  suggestedValue?: number;
};

export const PLAUSIBLE_RANGE_CM: Record<
  CanonicalMeasurementKey,
  { min: number; max: number }
> = {
  HEIGHT: { min: 120, max: 230 },
  CHEST_BUST: { min: 60, max: 200 },
  WAIST: { min: 45, max: 200 },
  HIP_SEAT: { min: 60, max: 200 },
  SHOULDER: { min: 28, max: 70 },
  SLEEVE_LENGTH: { min: 40, max: 95 },
  INSEAM: { min: 50, max: 110 },
  NECK_COLLAR: { min: 25, max: 65 },
};

const HEIGHT_PROPORTION_BANDS: Partial<
  Record<CanonicalMeasurementKey, { min: number; max: number }>
> = {
  CHEST_BUST: { min: 0.45, max: 0.78 },
  WAIST: { min: 0.38, max: 0.75 },
  HIP_SEAT: { min: 0.46, max: 0.78 },
  SHOULDER: { min: 0.19, max: 0.29 },
  SLEEVE_LENGTH: { min: 0.28, max: 0.44 },
  INSEAM: { min: 0.38, max: 0.55 },
  NECK_COLLAR: { min: 0.16, max: 0.27 },
};

const GIRTH_KEYS: CanonicalMeasurementKey[] = [
  'CHEST_BUST',
  'WAIST',
  'HIP_SEAT',
  'NECK_COLLAR',
];

const HOW_TO_TAKE: Record<CanonicalMeasurementKey, string> = {
  HEIGHT: 'standing straight, barefoot, crown of the head to the floor',
  CHEST_BUST: 'all the way around the fullest part, under the arms',
  WAIST: 'all the way around the narrowest part, above the belly button',
  HIP_SEAT: 'all the way around the fullest part of your seat',
  SHOULDER: 'straight across the back, shoulder bone to shoulder bone',
  SLEEVE_LENGTH: 'shoulder bone to wrist, arm slightly bent',
  INSEAM: 'inside the leg, crotch down to the ankle',
  NECK_COLLAR: 'all the way around the base of the neck, where a collar sits',
};

const round1 = (value: number) => Math.round(value * 10) / 10;

export function labelFor(key: CanonicalMeasurementKey): string {
  switch (key) {
    case 'HEIGHT':
      return 'height';
    case 'CHEST_BUST':
      return 'chest/bust';
    case 'WAIST':
      return 'waist';
    case 'HIP_SEAT':
      return 'hip/seat';
    case 'SHOULDER':
      return 'shoulder width';
    case 'SLEEVE_LENGTH':
      return 'sleeve length';
    case 'INSEAM':
      return 'inseam';
    case 'NECK_COLLAR':
      return 'neck';
    default:
      return String(key).toLowerCase().replace(/_/g, ' ');
  }
}

function inPlausibleRange(key: CanonicalMeasurementKey, value: number): boolean {
  const range = PLAUSIBLE_RANGE_CM[key];
  return value >= range.min && value <= range.max;
}

export function expectedBandForHeight(
  key: CanonicalMeasurementKey,
  heightCm: number | null,
): { min: number; max: number } | null {
  if (heightCm == null || !inPlausibleRange('HEIGHT', heightCm)) return null;
  const band = HEIGHT_PROPORTION_BANDS[key];
  if (!band) return null;
  const global = PLAUSIBLE_RANGE_CM[key];
  return {
    min: Math.round(Math.max(global.min, heightCm * band.min)),
    max: Math.round(Math.min(global.max, heightCm * band.max)),
  };
}

function correctionWithin(
  key: CanonicalMeasurementKey,
  value: number,
  band: { min: number; max: number },
): { code: MeasurementProblemCode; suggestedValue: number } | null {
  if (GIRTH_KEYS.includes(key)) {
    const doubled = round1(value * 2);
    if (doubled >= band.min && doubled <= band.max) {
      return { code: 'LIKELY_HALF_GIRTH', suggestedValue: doubled };
    }
  }
  const asCm = round1(value * 2.54);
  if (asCm >= band.min && asCm <= band.max) {
    return { code: 'LIKELY_INCHES', suggestedValue: asCm };
  }
  const asInches = round1(value / 2.54);
  if (asInches >= band.min && asInches <= band.max) {
    return { code: 'LIKELY_INCHES', suggestedValue: asInches };
  }
  return null;
}

function describe(
  key: CanonicalMeasurementKey,
  value: number,
  band: { min: number; max: number } | null,
  heightCm: number | null,
  correction: { code: MeasurementProblemCode; suggestedValue: number } | null,
): string {
  const label = labelFor(key);
  const how = HOW_TO_TAKE[key];

  if (correction) {
    const unitNote =
      correction.code === 'LIKELY_HALF_GIRTH'
        ? `${label} is measured ${how}`
        : `check whether this one was taken in inches — your profile is set to centimetres`;
    return `${label} reads ${value} cm. ${band ? `For a height of ${heightCm} cm we would expect ${band.min}–${band.max} cm. ` : ''}Should this be ${correction.suggestedValue} cm? (${unitNote}.)`;
  }

  if (band && heightCm != null) {
    return `${label} reads ${value} cm, and for a height of ${heightCm} cm we would expect ${band.min}–${band.max} cm. Worth re-taking it — ${how} — and checking your unit is set to centimetres.`;
  }

  const global = PLAUSIBLE_RANGE_CM[key];
  const article = /^[aeiou]/i.test(label) ? 'an' : 'a';
  return `${label} reads ${value} cm, which is outside the range ${article} ${label} can be (${global.min}–${global.max} cm). Worth re-taking it — ${how} — and checking your unit is set to centimetres.`;
}

export function auditMeasurements(measurements: Record<string, number>): {
  trusted: Record<string, number>;
  problems: MeasurementProblem[];
} {
  const problems: MeasurementProblem[] = [];
  const trusted: Record<string, number> = {};

  const rawHeight = measurements.HEIGHT;
  const heightCm =
    Number.isFinite(rawHeight) && inPlausibleRange('HEIGHT', rawHeight)
      ? rawHeight
      : null;

  for (const [key, value] of Object.entries(measurements)) {
    const canonical = key as CanonicalMeasurementKey;
    if (!(canonical in PLAUSIBLE_RANGE_CM)) continue;
    if (!Number.isFinite(value) || value <= 0) continue;

    const band = expectedBandForHeight(canonical, heightCm);
    const globallyOk = inPlausibleRange(canonical, value);
    const proportionateOk = band ? value >= band.min && value <= band.max : true;

    if (globallyOk && proportionateOk) {
      trusted[canonical] = value;
      continue;
    }

    const correction = band ? correctionWithin(canonical, value, band) : null;
    const code: MeasurementProblemCode = correction
      ? correction.code
      : globallyOk
        ? 'OUT_OF_PROPORTION'
        : 'IMPLAUSIBLE';

    problems.push({
      key: canonical,
      code,
      value,
      message: describe(canonical, value, band, heightCm, correction),
      ...(band ? { expected: band } : {}),
      ...(correction ? { suggestedValue: correction.suggestedValue } : {}),
    });
  }

  return { trusted, problems };
}
