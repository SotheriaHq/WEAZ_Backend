import { ValidateBy, ValidationOptions } from 'class-validator';

/**
 * Owner decision OD-FG-1 (3 December 2026): names that pose as the platform
 * itself are reserved for user-chosen brand names, usernames and store names.
 *
 * The check compares a folded form: compatibility-decomposed (so full-width
 * letters fold to ASCII), accents dropped, lowercased, and every character
 * outside a-z0-9 removed. "ARU Official", "aru_support" and "Wiez-Help" are
 * refused; a name that merely contains the word, such as "Aru Couture", is
 * allowed. Admin routes do not use this check.
 */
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

export function isReservedName(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const folded = foldNameForReservedCheck(value);
  return folded.length > 0 && RESERVED_NAME_PATTERN.test(folded);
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
