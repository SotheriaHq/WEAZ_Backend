import {
  ArgumentMetadata,
  BadRequestException,
  ValidationPipe,
  type ValidationPipeOptions,
} from '@nestjs/common';
import { TransformationType } from 'class-transformer';
import { getMetadataStorage, type ValidationError } from 'class-validator';

/**
 * Implicit conversion (class-transformer `enableImplicitConversion`) turns any
 * wire value into the declared scalar type: `"false"` and `"0"` become `true`,
 * `true`, `""`, `"0x10"` and `"1e3"` become numbers, and an object becomes the
 * string `"[object Object]"`. Query strings and form fields only carry text, so
 * a boolean filter sent as `false` used to arrive as `true`.
 *
 * This pipe keeps the global conversion contract existing clients rely on and
 * removes its ambiguity. Before conversion it checks each raw value against
 * the type class-transformer is about to convert it to, using the same type
 * resolution (`@Type` first, else the declared design type):
 *
 * - boolean: `true`/`false` or the text `"true"`/`"false"`;
 * - number: a JSON number or plain decimal text, within the safe integer
 *   range; empty text means "not sent";
 * - string: text, or a number/boolean (kept as before: unambiguous);
 *   never an object.
 *
 * An array field holds at most `DEFAULT_MAX_ARRAY_ITEMS` entries unless it
 * declares its own `@ArrayMaxSize`; the length is checked before any element
 * is converted or validated.
 *
 * A property with its own `@Transform` owns its parsing; only the
 * unambiguous `"true"`/`"false"` text is normalized for it, so transforms that
 * read the already-converted value see the right boolean. Single named
 * values (`@Query('page') page: number`, `@Body('isEnabled') isEnabled:
 * boolean`) follow the same rules instead of Nest's `+value` and
 * `value === 'true'` (query/route) or no check at all (body).
 */

type Scalar = typeof Boolean | typeof Number | typeof String;
type TypeMetadata = {
  typeFunction: (options?: unknown) => unknown;
  options?: { discriminator?: unknown };
};
type TransformerStorage = {
  findTypeMetadata(target: object, property: string): TypeMetadata | undefined;
  findTransformMetadatas(
    target: object,
    property: string,
    transformationType: TransformationType,
  ): unknown[];
};

// class-transformer keeps decorator metadata in this internal module;
// @nestjs/mapped-types reads the same module to copy it between classes.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const transformerStorage = (
  require('class-transformer/cjs/storage') as {
    defaultMetadataStorage: TransformerStorage;
  }
).defaultMetadataStorage;

const DECIMAL_TEXT = /^-?\d+(?:\.\d+)?$/;
const MAX_DEPTH = 32;
/**
 * Structural ceiling for any array field that does not declare its own
 * `@ArrayMaxSize`; equal to the largest limit a route already enforces
 * (bulk-upload row retries). Checked before any element is converted or
 * validated, so an oversized list costs one length read.
 */
export const DEFAULT_MAX_ARRAY_ITEMS = 1000;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !Buffer.isBuffer(value);

const isScalar = (type: unknown): type is Scalar =>
  type === Boolean || type === Number || type === String;

const validationMetadatas = (target: Function) =>
  getMetadataStorage().getTargetValidationMetadatas(target, '', true, false);

const validatedProperties = (target: Function): string[] => [
  ...new Set(validationMetadatas(target).map((meta) => meta.propertyName)),
];

/** Properties that declare their own `@ArrayMaxSize`. */
const ownArrayLimits = (target: Function): Set<string> =>
  new Set(
    validationMetadatas(target)
      .filter((meta) => meta.name === 'arrayMaxSize')
      .map((meta) => meta.propertyName),
  );

/** True for classes the validator knows (DTOs), not Date/Object/Array. */
const isDtoClass = (type: unknown): type is Function =>
  typeof type === 'function' &&
  type !== Object &&
  type !== Array &&
  type !== Date &&
  !isScalar(type) &&
  validatedProperties(type).length > 0;

const problem = (property: string, message: string): ValidationError => ({
  property,
  children: [],
  constraints: { strictScalar: `${property} ${message}` },
});

export type StrictScalarResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string };

/** One raw wire value against the scalar it is about to become. */
export function strictScalar(
  raw: unknown,
  type: Scalar,
  ownsParsing = false,
): StrictScalarResult {
  if (raw === undefined || raw === null) return { ok: true, value: raw };
  if (type === Boolean) {
    if (raw === 'true') return { ok: true, value: true };
    if (raw === 'false') return { ok: true, value: false };
    if (ownsParsing || typeof raw === 'boolean')
      return { ok: true, value: raw };
    return { ok: false, message: 'must be true or false' };
  }
  if (ownsParsing) return { ok: true, value: raw };
  if (type === Number) {
    let value: unknown = raw;
    if (typeof raw === 'string') {
      if (raw === '') return { ok: true, value: undefined };
      if (!DECIMAL_TEXT.test(raw))
        return { ok: false, message: 'must be a plain decimal number' };
      value = Number(raw);
    }
    if (typeof value !== 'number')
      return { ok: false, message: 'must be a number' };
    if (Number.isFinite(value) && Math.abs(value) > Number.MAX_SAFE_INTEGER)
      return { ok: false, message: 'is outside the supported number range' };
    return { ok: true, value };
  }
  if (isPlainObject(raw))
    return { ok: false, message: 'must be text, not an object' };
  return { ok: true, value: raw };
}

function resolveType(target: Function, property: string, raw: object): unknown {
  const typeMetadata = transformerStorage.findTypeMetadata(target, property);
  if (typeMetadata) {
    if (typeMetadata.options?.discriminator) return undefined;
    try {
      return typeMetadata.typeFunction({
        newObject: {},
        object: raw,
        property,
      });
    } catch {
      return undefined;
    }
  }
  return Reflect.getMetadata('design:type', target.prototype, property);
}

/**
 * A normalized copy of `raw` for `target`, collecting every ambiguous scalar.
 * Only properties class-transformer would convert are touched.
 */
export function normalizeStrictScalars(
  raw: unknown,
  target: Function,
  errors: ValidationError[],
  path = '',
  depth = 0,
): unknown {
  if (!isPlainObject(raw) || depth > MAX_DEPTH) return raw;
  let copy: Record<string, unknown> | null = null;
  let limited: Set<string> | null = null;
  for (const property of validatedProperties(target)) {
    if (!Object.prototype.hasOwnProperty.call(raw, property)) continue;
    const value = raw[property];
    const field = path ? `${path}.${property}` : property;
    if (Array.isArray(value) && value.length > DEFAULT_MAX_ARRAY_ITEMS) {
      limited ??= ownArrayLimits(target);
      if (!limited.has(property)) {
        errors.push(
          problem(
            field,
            `must contain at most ${DEFAULT_MAX_ARRAY_ITEMS} items`,
          ),
        );
        continue;
      }
    }
    const type = resolveType(target, property, raw);
    let next: unknown = value;
    if (isScalar(type)) {
      const ownsParsing =
        transformerStorage.findTransformMetadatas(
          target,
          property,
          TransformationType.PLAIN_TO_CLASS,
        ).length > 0;
      const check = (item: unknown, at: string): unknown => {
        const result = strictScalar(item, type, ownsParsing);
        if (!('message' in result)) return result.value;
        errors.push(problem(at, result.message));
        return item;
      };
      // class-transformer converts arrays element by element.
      next = Array.isArray(value)
        ? value.map((item, index) => check(item, `${field}.${index}`))
        : check(value, field);
    } else if (isDtoClass(type)) {
      next = Array.isArray(value)
        ? value.map((item, index) =>
            normalizeStrictScalars(
              item,
              type,
              errors,
              `${field}.${index}`,
              depth + 1,
            ),
          )
        : normalizeStrictScalars(value, type, errors, field, depth + 1);
    }
    if (next !== value) {
      copy ??= { ...raw };
      if (next === undefined) delete copy[property];
      else copy[property] = next;
    }
  }
  return copy ?? raw;
}

export class StrictValidationPipe extends ValidationPipe {
  private readonly rejectAmbiguous: (errors: ValidationError[]) => unknown;

  constructor(options: ValidationPipeOptions = {}) {
    super(options);
    this.rejectAmbiguous =
      options.exceptionFactory ??
      (() => new BadRequestException('Invalid input.'));
  }

  async transform(
    value: unknown,
    metadata: ArgumentMetadata,
  ): Promise<unknown> {
    const { metatype } = metadata;
    if (metatype && isDtoClass(metatype) && metadata.type !== 'custom') {
      const errors: ValidationError[] = [];
      const normalized = normalizeStrictScalars(value, metatype, errors);
      if (errors.length > 0) throw this.rejectAmbiguous(errors);
      return super.transform(normalized, metadata);
    }
    return super.transform(value, metadata);
  }

  /** A single named value with a scalar type: same rules as DTO fields. */
  protected transformPrimitive(
    value: unknown,
    metadata: ArgumentMetadata,
  ): unknown {
    const { type, metatype, data } = metadata;
    if (
      !data ||
      (type !== 'param' && type !== 'query' && type !== 'body') ||
      !isScalar(metatype)
    )
      return super.transformPrimitive(value, metadata);
    if (value === undefined) return undefined;
    if (metatype === String) {
      // Repeated keys keep their established comma-joined text; an object
      // (`?key[a]=1`) never names a single value.
      if (isPlainObject(value))
        throw this.rejectAmbiguous([
          problem(data, 'must be text, not an object'),
        ]);
      return String(value);
    }
    const result = strictScalar(value, metatype);
    if ('message' in result)
      throw this.rejectAmbiguous([problem(data, result.message)]);
    return result.value;
  }
}
