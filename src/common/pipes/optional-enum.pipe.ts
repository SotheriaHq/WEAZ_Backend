import { ArgumentMetadata, ParseEnumPipe } from '@nestjs/common';

/**
 * An optional enumerated query filter. Missing or empty (`?status=`, sent by
 * "All" filters) means no filter; any other value must be one of the enum's
 * members, otherwise the request is refused with a 400 instead of reaching the
 * database and failing as a 500. The rejected value is never echoed.
 */
export class OptionalEnumPipe<
  T extends Record<string, unknown>,
> extends ParseEnumPipe<T> {
  constructor(enumType: T) {
    super(enumType, { optional: true });
  }

  async transform(value: unknown, metadata: ArgumentMetadata): Promise<T> {
    if (value === '') return undefined as unknown as T;
    return super.transform(value as T, metadata);
  }
}
