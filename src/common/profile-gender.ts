
export const PROFILE_GENDERS = [
  'MALE',
  'FEMALE',
  'NON_BINARY',
  'UNSPECIFIED',
] as const;

export type ProfileGender = (typeof PROFILE_GENDERS)[number];

export const PROFILE_GENDER_OPTIONS: ReadonlyArray<{
  value: ProfileGender;
  label: string;
}> = [
  { value: 'MALE', label: 'Man' },
  { value: 'FEMALE', label: 'Woman' },
  { value: 'NON_BINARY', label: 'Non-binary' },
  { value: 'UNSPECIFIED', label: "I'd rather not say" },
];

export const PROFILE_GENDER_PROMPT = {
  title: 'How should we size clothes for you?',
  body: 'This helps ARU estimate your size and show clothes that fit how you shop. You can change it later in settings.',
  question: 'Are you a…',
} as const;

export function profileGenderLabel(
  gender: ProfileGender | null | undefined,
): string | null {
  if (!gender) return null;
  return PROFILE_GENDER_OPTIONS.find((option) => option.value === gender)?.label ?? null;
}

export type SizingBody = 'MEN' | 'WOMEN' | 'UNISEX';

export type FeedAudience = 'MALE' | 'FEMALE' | 'EVERYBODY';

export function isProfileGender(value: unknown): value is ProfileGender {
  return (
    typeof value === 'string' &&
    (PROFILE_GENDERS as readonly string[]).includes(value)
  );
}

export function parseProfileGender(value: unknown): ProfileGender | null {
  if (value == null) return null;
  const normalized = String(value).trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (normalized === 'MALE' || normalized === 'MAN' || normalized === 'MEN') {
    return 'MALE';
  }
  if (
    normalized === 'FEMALE' ||
    normalized === 'WOMAN' ||
    normalized === 'WOMEN'
  ) {
    return 'FEMALE';
  }
  if (
    normalized === 'NON_BINARY' ||
    normalized === 'NONBINARY' ||
    normalized === 'NB'
  ) {
    return 'NON_BINARY';
  }
  if (
    normalized === 'UNSPECIFIED' ||
    normalized === 'PREFER_NOT_TO_SAY' ||
    normalized === 'RATHER_NOT_SAY' ||
    normalized === 'UNDISCLOSED'
  ) {
    return 'UNSPECIFIED';
  }
  return null;
}

export function sizingBodyFromProfileGender(
  gender: ProfileGender | null | undefined,
): SizingBody {
  if (gender === 'MALE') return 'MEN';
  if (gender === 'FEMALE') return 'WOMEN';
  return 'UNISEX';
}

export function feedAudienceFromProfileGender(
  gender: ProfileGender | null | undefined,
): FeedAudience[] {
  if (gender === 'MALE') return ['MALE', 'EVERYBODY'];
  if (gender === 'FEMALE') return ['FEMALE', 'EVERYBODY'];
  return ['MALE', 'FEMALE', 'EVERYBODY'];
}

export function needsGenderPrompt(
  gender: ProfileGender | null | undefined,
): boolean {
  return gender == null;
}
