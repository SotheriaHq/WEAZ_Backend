import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { createGlobalValidationPipes } from '../common/pipes/global-validation.pipe';
import { MAX_COMMERCE_AMOUNT } from '../common/pricing/commerce-amount';
import { RequestPayoutDto } from '../payout/dto/payout-request.dto';
import {
  CollectionCollabDto,
  CollectionInviteLinkDto,
} from '../collections/dto/collection-request-input.dto';
import { QueryCustomOrderRefundReviewsDto } from '../custom-order-admin/dto/custom-order-admin.dto';
import { BulkRemoveThreadsDto } from './moderation/dto/bulk-remove-threads.dto';
import {
  DisputeCreateDto,
  PayoutStatusDto,
  SettlementRepairDto,
  SlaCreateDto,
  SystemConfigBulkDto,
} from './admin-request-input.dto';
import {
  CreateCommissionRuleDto,
  UpdateCommissionRuleDto,
} from './finance/commission-rule.dto';

const UUID = '3f2c1a9e-8b7d-4c6e-9f0a-1b2c3d4e5f60';

@Controller('probe')
class ProbeController {
  @Post('commission')
  commission(@Body() dto: CreateCommissionRuleDto) {
    return { dto };
  }

  @Post('commission/:id')
  commissionUpdate(
    @Param('id') _id: string,
    @Body() dto: UpdateCommissionRuleDto,
  ) {
    return { dto };
  }

  @Post('payout')
  payout(@Body() dto: RequestPayoutDto) {
    return { dto };
  }

  @Post('payout-status')
  payoutStatus(@Body() dto: PayoutStatusDto) {
    return { dto };
  }

  @Post('repair')
  repair(@Body() dto: SettlementRepairDto) {
    return { dto };
  }

  @Post('sla')
  sla(@Body() dto: SlaCreateDto) {
    return { dto };
  }

  @Post('config')
  config(@Body() dto: SystemConfigBulkDto) {
    return { dto };
  }

  @Post('threads')
  threads(@Body() dto: BulkRemoveThreadsDto) {
    return { dto };
  }

  @Post('dispute')
  dispute(@Body() dto: DisputeCreateDto) {
    return { dto };
  }

  @Post('collab')
  collab(@Body() dto: CollectionCollabDto) {
    return { dto };
  }

  @Post('invite')
  invite(@Body() dto: CollectionInviteLinkDto) {
    return { dto };
  }

  @Get('refund-reviews')
  refundReviews(@Query() dto: QueryCustomOrderRefundReviewsDto) {
    return { dto };
  }
}

// HTTP round trips; generous timeout for a shared, loaded machine.
jest.setTimeout(30_000);

describe('request bodies that previously skipped validation', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProbeController],
    }).compile();
    // Production accepts JSON bodies up to BODY_LIMIT (10 MB); Nest's test default is 100 KB.
    app = module.createNestApplication<NestExpressApplication>();
    app.useBodyParser('json', { limit: '10mb' });
    app.useGlobalPipes(
      ...createGlobalValidationPipes({ warn: jest.fn(), error: jest.fn() }),
    );
    await app.init();
  });
  afterAll(async () => app?.close());

  const post = (path: string, body: object) =>
    request(app.getHttpServer()).post(`/probe/${path}`).send(body);

  describe('commission rules', () => {
    const valid = { name: 'Standard', ratePercent: 10 };

    it('accepts a rate between 0 and 100 percent', async () => {
      expect(
        (await post('commission', valid).expect(201)).body.dto,
      ).toMatchObject(valid);
      await post('commission', { ...valid, ratePercent: 0 }).expect(201);
      await post('commission', { ...valid, ratePercent: 100 }).expect(201);
    });

    it.each([
      { ratePercent: -1 },
      { ratePercent: 100.01 },
      { ratePercent: 12.345 },
      { minFeeAmount: -1 },
      { maxFeeAmount: MAX_COMMERCE_AMOUNT + 1 },
      { currency: 'NAIRA' },
      { scope: 'GLOBAL' },
      { brandId: 'not-a-uuid' },
      { effectiveFrom: 'tomorrow' },
      { isDefault: 'yes' },
    ])('refuses %j', async (patch) => {
      await post('commission', { ...valid, ...patch }).expect(400);
    });

    it('requires a name and rate when creating but not when updating', async () => {
      await post('commission', { ratePercent: 5 }).expect(400);
      await post('commission', { name: 'x' }).expect(400);
      await post(`commission/${UUID}`, { isActive: false }).expect(201);
      await post(`commission/${UUID}`, { ratePercent: 101 }).expect(400);
    });
  });

  it('accepts a money payout amount and refuses text or out-of-range values', async () => {
    expect(
      (await post('payout', { amount: 2500.5 }).expect(201)).body.dto.amount,
    ).toBe(2500.5);
    // Before: a text amount reached `amount.toFixed` and the request failed with a 500.
    await post('payout', { amount: 'lots' }).expect(400);
    await post('payout', { amount: 0 }).expect(400);
    await post('payout', { amount: 1.005 }).expect(400);
    await post('payout', { amount: MAX_COMMERCE_AMOUNT + 1 }).expect(400);
    await post('payout', {}).expect(400);
  });

  it('keeps admin status changes to the declared values', async () => {
    await post('payout-status', { status: 'PAID' }).expect(201);
    await post('payout-status', { status: 'DONE' }).expect(400);
    await post('payout-status', { status: 'PAID', extra: 1 }).expect(400);
  });

  it('refuses a repair limit outside 1 to 100 instead of clamping it silently', async () => {
    await post('repair', {}).expect(201);
    await post('repair', { limit: 50 }).expect(201);
    await post('repair', { limit: 0 }).expect(400);
    await post('repair', { limit: 101 }).expect(400);
  });

  it('keeps SLA hours inside the Int column', async () => {
    await post('sla', { area: 'disputes', targetHours: 48 }).expect(201);
    await post('sla', { area: 'disputes', targetHours: 2_147_483_648 }).expect(
      400,
    );
    await post('sla', { area: 'disputes', targetHours: 1.5 }).expect(400);
    await post('sla', { area: '', targetHours: 4 }).expect(400);
  });

  it('checks every system-config entry', async () => {
    await post('config', { entries: [{ key: 'a', value: '1' }] }).expect(201);
    const res = await post('config', {
      entries: [
        { key: 'a', value: '1' },
        { key: 'b', value: { nested: true } },
      ],
    }).expect(400);
    expect(JSON.stringify(res.body)).toContain('entries.1.value');
    await post('config', { entries: 'a=1' }).expect(400);
  });

  it('checks ids and content types for every bulk-removal entry', async () => {
    const entry = { userId: UUID, contentId: UUID, contentType: 'POST' };
    await post('threads', { entries: [entry] }).expect(201);
    await post('threads', { entries: [{ ...entry, userId: 'u1' }] }).expect(
      400,
    );
    await post('threads', {
      entries: [{ ...entry, contentType: 'USER' }],
    }).expect(400);
    await post('threads', { entries: Array(1001).fill(entry) }).expect(400);
  });

  it('matches dispute input to the Dispute columns', async () => {
    const valid = {
      type: 'ORDER',
      reporterId: UUID,
      targetType: 'ORDER',
      targetId: UUID,
      description: 'Item never arrived',
    };
    await post('dispute', valid).expect(201);
    await post('dispute', { ...valid, type: 'BILLING' }).expect(400);
    await post('dispute', { ...valid, targetId: '42' }).expect(400);
  });

  it('keeps collaboration weight and invite lifetime to whole, bounded numbers', async () => {
    await post('collab', { weight: 3 }).expect(201);
    await post('collab', { weight: 0 }).expect(400);
    await post('collab', { weight: 2_147_483_648 }).expect(400);
    await post('invite', { ttlSeconds: 3600 }).expect(201);
    await post('invite', { ttlSeconds: 59 }).expect(400);
    // Owner decision: at most 14 days.
    await post('invite', { ttlSeconds: 1_209_600 }).expect(201);
    await post('invite', { ttlSeconds: 1_209_601 }).expect(400);
    await post('invite', { ttlSeconds: 'soon' }).expect(400);
  });

  it('reads the admin boolean filter "false" as false (it used to read as true)', async () => {
    const server = app.getHttpServer();
    const read = async (query: string) =>
      (await request(server).get(`/probe/refund-reviews?${query}`).expect(200))
        .body.dto.includeSettled;
    expect(await read('includeSettled=false')).toBe(false);
    expect(await read('includeSettled=true')).toBe(true);
    await request(server)
      .get('/probe/refund-reviews?includeSettled=0')
      .expect(400);
  });
});
