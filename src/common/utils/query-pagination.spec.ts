import {
  BadRequestException,
  Controller,
  Get,
  INestApplication,
  Query,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OrderStatus } from '@prisma/client';
import * as request from 'supertest';
import { createGlobalValidationPipes } from '../pipes/global-validation.pipe';
import { OptionalEnumPipe } from '../pipes/optional-enum.pipe';
import {
  MAX_QUERY_LIMIT,
  MAX_QUERY_PAGE,
  queryLimit,
  queryPage,
} from './query-pagination';

describe('queryLimit', () => {
  it('uses the route default when the value is missing or empty', () => {
    expect(queryLimit(undefined)).toBe(20);
    expect(queryLimit('')).toBe(20);
    expect(queryLimit(undefined, { fallback: 50 })).toBe(50);
  });

  it('accepts whole numbers and serves oversized pages at the ceiling', () => {
    expect(queryLimit('25')).toBe(25);
    expect(queryLimit(' 25 ')).toBe(25);
    expect(queryLimit('1000000')).toBe(MAX_QUERY_LIMIT);
    expect(queryLimit('150', { max: 200 })).toBe(150);
    expect(queryLimit('500', { max: 200 })).toBe(200);
  });

  it.each(['abc', '0', '-5', '2.5', '1e3', '0x10', ['10', '20'], {}])(
    'refuses %j instead of sending it to the database',
    (raw) => {
      expect(() => queryLimit(raw)).toThrow(BadRequestException);
    },
  );

  it('names the parameter in the message without echoing the value', () => {
    expect(() => queryLimit('secret', { name: 'pageSize' })).toThrow(
      'pageSize must be a positive whole number',
    );
  });
});

describe('queryPage', () => {
  it('defaults to the first page and accepts whole numbers', () => {
    expect(queryPage(undefined)).toBe(1);
    expect(queryPage('3')).toBe(3);
  });

  it('refuses invalid and out-of-range pages', () => {
    expect(() => queryPage('0')).toThrow(BadRequestException);
    expect(() => queryPage('abc')).toThrow(BadRequestException);
    expect(() => queryPage(String(MAX_QUERY_PAGE + 1))).toThrow(
      'page is out of range',
    );
  });
});

@Controller('probe')
class ProbeController {
  @Get('orders')
  orders(
    @Query('status', new OptionalEnumPipe(OrderStatus)) status?: OrderStatus,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return {
      status: status ?? null,
      page: queryPage(page),
      limit: queryLimit(limit),
    };
  }
}

describe('enumerated filters and paging over HTTP (production pipes)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProbeController],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      ...createGlobalValidationPipes({ warn: jest.fn(), error: jest.fn() }),
    );
    await app.init();
  });
  afterAll(async () => app?.close());

  const get = (query: string) =>
    request(app.getHttpServer()).get(`/probe/orders${query}`);

  it('treats a missing or empty filter as no filter', async () => {
    expect((await get('').expect(200)).body).toEqual({
      status: null,
      page: 1,
      limit: 20,
    });
    expect((await get('?status=').expect(200)).body.status).toBeNull();
  });

  it('passes a valid member through', async () => {
    expect(
      (await get('?status=SHIPPED&page=2&limit=50').expect(200)).body,
    ).toEqual({
      status: 'SHIPPED',
      page: 2,
      limit: 50,
    });
  });

  it('refuses unknown or repeated members with a 400, not a database 500', async () => {
    const res = await get('?status=NOT_A_STATUS').expect(400);
    expect(JSON.stringify(res.body)).not.toContain('NOT_A_STATUS');
    await get('?status=SHIPPED&status=PENDING').expect(400);
  });

  it('refuses malformed paging and caps an oversized page size', async () => {
    await get('?limit=abc').expect(400);
    await get('?page=-1').expect(400);
    expect((await get('?limit=999999').expect(200)).body.limit).toBe(
      MAX_QUERY_LIMIT,
    );
  });
});
