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
