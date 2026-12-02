import {
  Body,
  Controller,
  Get,
  INestApplication,
  Post,
  Query,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import * as request from 'supertest';
import { RequestBoolean, RequestDecimal } from '../decorators/request-scalar';
import { createGlobalValidationPipes } from './global-validation.pipe';

class NestedFlags {
  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsInt()
  count?: number;
}

class BodyDto {
  @IsOptional()
  @IsBoolean()
  flag?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  label?: string;

  // Pattern used across the codebase: reads the already-converted value.
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  coercedFlag?: boolean;

  @IsOptional()
  @RequestBoolean()
  @IsBoolean()
  formFlag?: boolean;

  @IsOptional()
  @RequestDecimal()
  @IsNumber({ maxDecimalPlaces: 2 })
  price?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => NestedFlags)
  nested?: NestedFlags;

  @IsOptional()
  @IsArray()
  @Type(() => Number)
  @IsInt({ each: true })
  ids?: number[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => NestedFlags)
  items?: NestedFlags[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @IsString({ each: true })
  declaredList?: string[];
}

class RequiredAmountDto {
  @IsInt()
  amount!: number;
}

class QueryDto {
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  inStock?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

@Controller('probe')
class ProbeController {
  @Post('body')
  body(@Body() dto: BodyDto) {
    return { dto };
  }

  @Post('required')
  required(@Body() dto: RequiredAmountDto) {
    return { dto };
  }

  @Get('query')
  query(@Query() dto: QueryDto) {
    return { dto };
  }

  @Get('primitive')
  primitive(@Query('page') page?: number, @Query('q') q?: string) {
    return { page: page ?? null, pageType: typeof page, q: q ?? null };
  }
}

describe('global strict validation (production pipe configuration)', () => {
  let app: INestApplication;
  const warn = jest.fn();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProbeController],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      ...createGlobalValidationPipes({ warn, error: jest.fn() }),
    );
    await app.init();
  });
  afterAll(async () => app?.close());

  const body = (input: unknown) =>
    request(app.getHttpServer())
      .post('/probe/body')
      .send(input as object);

  it.each([
    [{ flag: true }, true],
    [{ flag: false }, false],
    [{ flag: 'true' }, true],
    [{ flag: 'false' }, false],
  ])('accepts the boolean %j', async (input, expected) => {
    const res = await body(input).expect(201);
    expect(res.body.dto.flag).toBe(expected);
  });

  it.each([
    { flag: '0' },
    { flag: '1' },
    { flag: 'yes' },
    { flag: 1 },
    { flag: {} },
    { flag: [] },
  ])(
    'rejects the ambiguous boolean %j instead of reading it as true',
    async (input) => {
      const res = await body(input).expect(400);
      expect(res.body.errors[0].property).toBe('flag');
    },
  );

  it('gives a transform that reads the converted value the real boolean', async () => {
    expect(
      (await body({ coercedFlag: 'false' }).expect(201)).body.dto.coercedFlag,
    ).toBe(false);
    expect(
      (await body({ coercedFlag: 'true' }).expect(201)).body.dto.coercedFlag,
    ).toBe(true);
  });

  it.each([
    [{ amount: 5 }, 5],
    [{ amount: '5' }, 5],
    [{ amount: '0' }, 0],
  ])('accepts the number %j', async (input, expected) => {
    expect((await body(input).expect(201)).body.dto.amount).toBe(expected);
  });

  it.each([
    { amount: true },
    { amount: '0x10' },
    { amount: '1e3' },
    { amount: ' 5' },
    { amount: '5 ' },
    { amount: 'Infinity' },
    { amount: {} },
    { amount: 1e20 },
    { amount: '99999999999999999999' },
  ])('rejects the ambiguous or unsafe number %j', async (input) => {
    const res = await body(input).expect(400);
    expect(res.body.errors[0].property).toBe('amount');
  });

  it('treats empty text as not sent: optional stays absent, required fails', async () => {
    const optional = await body({ amount: '' }).expect(201);
    expect(optional.body.dto).not.toHaveProperty('amount');
    await request(app.getHttpServer())
      .post('/probe/required')
      .send({ amount: '' })
      .expect(400);
  });

  it('keeps unambiguous primitives as text but rejects objects for text fields', async () => {
    expect((await body({ label: 123 }).expect(201)).body.dto.label).toBe('123');
    const res = await body({ label: { toString: 'x' } }).expect(400);
    expect(res.body.errors[0].property).toBe('label');
  });

  it('checks nested objects and array elements with the same rules', async () => {
    const nested = await body({
      nested: { enabled: 'false', count: '2' },
    }).expect(201);
    expect(nested.body.dto.nested).toEqual({ enabled: false, count: 2 });
    const bad = await body({ nested: { enabled: 'no' } }).expect(400);
    expect(bad.body.errors[0].property).toBe('nested.enabled');
    expect((await body({ ids: ['1', 2] }).expect(201)).body.dto.ids).toEqual([
      1, 2,
    ]);
    const badItem = await body({ ids: ['1', '0x2'] }).expect(400);
    expect(badItem.body.errors[0].property).toBe('ids.1');
  });

  it('caps arrays without their own limit at 1000 entries, top level and nested', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => i);
    await body({ ids: ids(1000) }).expect(201);
    const top = await body({ ids: ids(1001) }).expect(400);
    expect(top.body.errors[0].property).toBe('ids');
    expect(JSON.stringify(top.body)).toContain('at most 1000 items');
    const nested = await body({
      items: [{ enabled: true, count: 1 }],
      nested: { enabled: true },
    }).expect(201);
    expect(nested.body.dto.items).toEqual([{ enabled: true, count: 1 }]);
    await body({ items: Array(1001).fill({ enabled: true }) }).expect(400);
  });

  it('lets a field that declares its own array limit use it', async () => {
    const list = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
    await body({ declaredList: list(1500) }).expect(201);
    await body({ declaredList: list(2001) }).expect(400);
  });

  it('leaves helper-owned parsing intact', async () => {
    const res = await body({ formFlag: 'false', price: '12.50' }).expect(201);
    expect(res.body.dto).toEqual({ formFlag: false, price: 12.5 });
  });

  it('never echoes the rejected value', async () => {
    const res = await body({ amount: 'secret-token-0x1' }).expect(400);
    expect(JSON.stringify(res.body)).not.toContain('secret-token');
  });

  it('applies the rules to query DTOs, where every value is text', async () => {
    const server = app.getHttpServer();
    expect(
      (await request(server).get('/probe/query?inStock=false').expect(200)).body
        .dto.inStock,
    ).toBe(false);
    expect(
      (
        await request(server)
          .get('/probe/query?inStock=true&limit=20')
          .expect(200)
      ).body.dto,
    ).toEqual({
      inStock: true,
      limit: 20,
    });
    await request(server).get('/probe/query?inStock=0').expect(400);
    await request(server).get('/probe/query?limit=1e1').expect(400);
    await request(server)
      .get('/probe/query?inStock=true&inStock=false')
      .expect(400);
  });

  it('parses single named query values strictly', async () => {
    const server = app.getHttpServer();
    expect(
      (await request(server).get('/probe/primitive?page=2').expect(200)).body,
    ).toMatchObject({
      page: 2,
      pageType: 'number',
    });
    expect(
      (await request(server).get('/probe/primitive?page=').expect(200)).body
        .page,
    ).toBeNull();
    await request(server).get('/probe/primitive?page=abc').expect(400);
    await request(server).get('/probe/primitive?page=0x10').expect(400);
    expect(
      (await request(server).get('/probe/primitive?q=a&q=b').expect(200)).body
        .q,
    ).toBe('a,b');
    // Express 5's simple query parser has no bracket objects: the key stays literal.
    expect(
      (await request(server).get('/probe/primitive?q[a]=1').expect(200)).body.q,
    ).toBeNull();
  });
});
