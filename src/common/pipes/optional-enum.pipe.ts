import { ArgumentMetadata, ParseEnumPipe } from '@nestjs/common';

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
