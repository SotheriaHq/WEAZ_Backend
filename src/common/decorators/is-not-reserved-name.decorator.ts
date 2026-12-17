import { ValidateBy, ValidationOptions } from 'class-validator';

export const RESERVED_NAME_PATTERN =
  /^(?:the|official|real)?(?:aru|wiez|weaz|threadly)(?:official|team|support|help|helpdesk|admin|staff|security|safety|verify|verification|verified|hq|app|care|customercare|service|info|payments|billing|market|marketplace|ng|nigeria|global)?$/;

export const RESERVED_NAME_MESSAGE =
  'This name is reserved. Please choose another.';

export function foldNameForReservedCheck(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

// Narrow supplement to the existing reserved-name policy: Greek and Cyrillic
// letter lookalikes with ASCII skeletons in Unicode TR39 confusables data.
// Other scripts are not restricted; unmapped letters keep their identity.
// https://www.unicode.org/Public/18.0.0/security/confusables.txt
const PROTECTED_NAME_LOOKALIKES = new Map(
  Object.entries({
    a: 'αаΑА', ae: 'ӕӔ', b: 'ЬΒВ', bl: 'Ы', c: 'сС', d: 'ԁ',
    e: 'еҽΕЕ', f: 'Ϝ', g: 'Ԍ', h: 'һҺΗН', i: 'ιі', j: 'ϳјͿЈ',
    k: 'ΚК', l: 'ΙІӏӀ', lo: 'Ю', m: 'ΜϺМ', n: 'Ν', o: 'οσϭоΟО',
    oy: 'ѹѸ', p: 'ρϸрΡР', q: 'ԛԚ', r: 'г', s: 'ѕЅ', t: 'ΤТ',
    u: 'υ', v: 'νѵѴ', w: 'ѡшԝԜ', x: 'хΧХ', y: 'γуүΥУҮ', z: 'Ζ',
    2: 'Ϩ', 3: 'ЗӠ', 6: 'Ϭб',
  }).flatMap(([folded, letters]) => Array.from(letters, (letter) => [letter, folded] as const)),
);

function foldProtectedNameLookalikes(value: string): string {
  return Array.from(value.normalize('NFKD').replace(/\p{M}/gu, ''), (character) =>
    PROTECTED_NAME_LOOKALIKES.get(character) ??
    (/[\p{L}\p{N}]/u.test(character) ? character.toLowerCase() : ''),
  ).join('');
}

export function isReservedName(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const folded = foldNameForReservedCheck(value);
  return RESERVED_NAME_PATTERN.test(folded) ||
    RESERVED_NAME_PATTERN.test(foldProtectedNameLookalikes(value));
}

export function IsNotReservedName(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isNotReservedName',
      validator: {
        validate: (value: unknown) => !isReservedName(value),
        defaultMessage: () => RESERVED_NAME_MESSAGE,
      },
    },
    validationOptions,
  );
}
