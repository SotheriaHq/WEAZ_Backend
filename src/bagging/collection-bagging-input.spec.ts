import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { JwtAuthGuard } from '../auth/guard/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guard/optional-jwt-auth.guard';
import { createGlobalValidationPipes } from '../common/pipes/global-validation.pipe';
import { BagCountPresenter } from './bag-count.presenter';
import { BagEligibilityService } from './bag-eligibility.service';
import { BagValidationService } from './bag-validation.service';
import { BaggingController } from './bagging.controller';
import { CollectionBaggingService } from './collection-bagging.service';

describe('collection bagging HTTP input', () => {
  const id = '10ad3ac1-5c0f-45ed-9f54-2346b0f816d1';
  const findBuyer = jest.fn();
  const write = jest.fn();
  let app: INestApplication;

  beforeAll(async () => {
    const bagging = new CollectionBaggingService(
      { user: { findUnique: findBuyer }, $transaction: write } as any,
      {} as BagEligibilityService,
      new BagValidationService(),
      {} as BagCountPresenter,
    );
    const module = await Test.createTestingModule({
      controllers: [BaggingController],
      providers: [
        { provide: BagEligibilityService, useValue: {} },
        { provide: BagCountPresenter, useValue: {} },
        { provide: CollectionBaggingService, useValue: bagging },
      ],
    })
      .overrideGuard(OptionalJwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context) {
          context.switchToHttp().getRequest().user = { id };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      ...createGlobalValidationPipes({ warn: () => undefined, error: () => undefined }),
    );
    await app.init();
  });
  afterAll(async () => app?.close());
  beforeEach(() => jest.clearAllMocks());

  it.each(['bag-selected', 'bag-all'])(
    'rejects the whole invalid selection before any database access on %s',
    async (path) => {
      const selections = { [id]: { quantity: 2 }, second: { quantity: 0.5 } };
      const input =
        path === 'bag-all' ? { selections } : { selections, productIds: [id] };
      await request(app.getHttpServer())
        .post('/bag/collections/' + id + '/' + path)
        .send(input)
        .expect(400);
      expect(findBuyer).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );
  it.each([
    { selections: { one: { price: 1 } } },
    { acknowledgements: { unrecognized: true } },
    { acknowledgements: { staleFittingsAccepted: 'maybe' } },
  ])('rejects malformed nested fields', async (input) => {
    await request(app.getHttpServer())
      .post('/bag/collections/' + id + '/bag-all')
      .send(input)
      .expect(400);
    expect(write).not.toHaveBeenCalled();
  });
  it('rejects malformed JSON and invalid route identifiers', async () => {
    await request(app.getHttpServer())
      .post('/bag/collections/' + id + '/bag-all')
      .type('json')
      .send('{')
      .expect(400);
    await request(app.getHttpServer())
      .post('/bag/collections/invalid/bag-all')
      .send({})
      .expect(400);
    expect(findBuyer).not.toHaveBeenCalled();
  });
});
