import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';

export const DISCOVERY_SECTION_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const DISCOVERY_MAX_POSITION = 500;

export class DiscoveryAttributionDto {
  @IsOptional()
  @IsString()
  @Matches(DISCOVERY_SECTION_PATTERN)
  sourceSection?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(DISCOVERY_MAX_POSITION)
  sourcePosition?: number;
}

export type DiscoveryAttribution = {
  sourceSection: string | null;
  sourcePosition: number | null;
};

export function resolveDiscoveryAttribution(
  input: unknown,
): DiscoveryAttribution {
  const record =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : {};
  const section =
    typeof record.sourceSection === 'string' &&
    DISCOVERY_SECTION_PATTERN.test(record.sourceSection)
      ? record.sourceSection
      : null;
  const position =
    section !== null &&
    typeof record.sourcePosition === 'number' &&
    Number.isSafeInteger(record.sourcePosition) &&
    record.sourcePosition >= 0 &&
    record.sourcePosition <= DISCOVERY_MAX_POSITION
      ? record.sourcePosition
      : null;
  return { sourceSection: section, sourcePosition: position };
}
