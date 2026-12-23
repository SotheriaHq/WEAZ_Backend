const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

function hashSeed(input: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

function nextDigit(state: number): [number, number] {
  const next = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return [next % 10, next];
}

export const USER_UID_PREFIX = 'AR';
export const USER_UID_SUFFIX = 'U';
const USER_UID_DIGIT_COUNT = 10;

export function generateUserUid(userId: string, firstName?: string | null): string {
  const initialRaw = (firstName ?? '').trim().charAt(0).toUpperCase();
  const initial = /^[A-Z]$/.test(initialRaw) ? initialRaw : 'X';

  let state = hashSeed(`${userId}:${firstName ?? ''}`);
  let digits = '';
  for (let i = 0; i < USER_UID_DIGIT_COUNT; i += 1) {
    const [digit, nextState] = nextDigit(state);
    digits += String(digit);
    state = nextState;
  }

  return `${USER_UID_PREFIX}${initial}${digits}${USER_UID_SUFFIX}`;
}

export const PROFILE_UID_PATTERN = /^(?:AR[A-Z][0-9]{10}U|WIE[A-Z][0-9]{10}Z)$/;

export function canonicalProfileUid(value: unknown): string | null {
  if (!isProfileUid(value)) return null;
  return value.startsWith('WIE') ? `AR${value.slice(3, -1)}U` : value;
}

export function isProfileUid(value: unknown): value is string {
  return typeof value === 'string' && PROFILE_UID_PATTERN.test(value);
}
