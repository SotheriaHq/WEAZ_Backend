import { HEADERS_METADATA } from '@nestjs/common/constants';
import { MarketSectionController } from './market-section.controller';
import { MarketFlagsService } from './market-flags.service';

describe('MarketSectionController', () => {
  function fixture(
    options: { published?: boolean; seeAll?: boolean; kind?: string } = {},
  ) {
    const pipeline = {
      isPublishedSection: jest
        .fn()
        .mockResolvedValue(options.published ?? false),
      getSection: jest.fn().mockResolvedValue(
        options.kind === 'legacy'
          ? { kind: 'legacy' }
          : {
              kind: 'catalogue',
              section: {
                key: 'linen-edit',
                title: 'Linen edit',
                template: 'CATALOG_FILTER',
                viewAll: {},
              },
              data: {
                items: [],
                pagination: { nextCursor: null },
                availableSorts: ['newest'],
                meta: { asOf: '2026-11-27T00:00:00Z' },
              },
            },
      ),
    };
    const controller = new MarketSectionController(
      pipeline as any,
      {
        isEnabled: () => options.seeAll ?? true,
      } as unknown as MarketFlagsService,
    );
    return { controller, pipeline };
  }
  const req = (key: string, query = '') => ({
    originalUrl: `/market/sections/${key}${query}`,
  });

  it('has no preview list route any more', () => {
    expect(
      (MarketSectionController.prototype as any).getSections,
    ).toBeUndefined();
  });

  it('uses private no-store cache headers for See All', () => {
    expect(
      Reflect.getMetadata(
        HEADERS_METADATA,
        MarketSectionController.prototype.getSectionDetail,
      ),
    ).toContainEqual({ name: 'Cache-Control', value: 'private, no-store' });
  });

  it('serves a default key through the pipeline', async () => {
    const { controller, pipeline } = fixture();
    const body = await controller.getSectionDetail(
      'fresh-drops',
      undefined,
      undefined,
      req('fresh-drops'),
    );
    expect(pipeline.getSection).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'fresh-drops' }),
    );
    expect(body).toMatchObject({ availableSorts: ['newest'] });
  });

  it('serves an ACTIVE published key through the pipeline', async () => {
    const { controller, pipeline } = fixture({ published: true });
    await controller.getSectionDetail(
      'linen-edit',
      undefined,
      undefined,
      req('linen-edit'),
    );
    expect(pipeline.isPublishedSection).toHaveBeenCalledWith('linen-edit');
    expect(pipeline.getSection).toHaveBeenCalled();
  });

  it('answers 404 for a key the pipeline does not compose', async () => {
    const { controller, pipeline } = fixture({ published: false });
    await expect(
      controller.getSectionDetail(
        'unknown-section',
        undefined,
        undefined,
        req('unknown-section'),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(pipeline.getSection).not.toHaveBeenCalled();
  });

  it('answers 404 while See All is switched off', async () => {
    const { controller, pipeline } = fixture({ seeAll: false });
    await expect(
      controller.getSectionDetail(
        'fresh-drops',
        undefined,
        undefined,
        req('fresh-drops'),
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(pipeline.isPublishedSection).not.toHaveBeenCalled();
  });

  it.each(['24', '0d1f6a52-3c2b-4f43-9a37-2b0f6d0c9e11'])(
    'refuses a retired reader cursor before any lookup: %s',
    async (cursor) => {
      const { controller, pipeline } = fixture({ published: true });
      await expect(
        controller.getSectionDetail(
          'linen-edit',
          cursor,
          undefined,
          req('linen-edit', `?cursor=${cursor}`),
        ),
      ).rejects.toMatchObject({ response: { code: 'INVALID_CURSOR' } });
      expect(pipeline.isPublishedSection).not.toHaveBeenCalled();
      expect(pipeline.getSection).not.toHaveBeenCalled();
    },
  );

  it('refuses a repeated Market session', async () => {
    const { controller, pipeline } = fixture();
    await expect(
      controller.getSectionDetail(
        'fresh-drops',
        undefined,
        undefined,
        req(
          'fresh-drops',
          '?anonymousSessionId=aaaaaaaaaaaaaaaa&anonymousSessionId=bbbbbbbbbbbbbbbb',
        ),
      ),
    ).rejects.toMatchObject({ response: { code: 'INVALID_FILTER' } });
    expect(pipeline.getSection).not.toHaveBeenCalled();
  });

  it('refuses a sort on a list that keeps its own order', async () => {
    const { controller } = fixture({ kind: 'legacy' });
    await expect(
      controller.getSectionDetail(
        'fresh-drops',
        undefined,
        undefined,
        req('fresh-drops', '?sort=newest'),
      ),
    ).rejects.toMatchObject({ response: { code: 'UNSUPPORTED_SORT' } });
  });

  it('passes the signed-in viewer to the pipeline', async () => {
    const { controller, pipeline } = fixture();
    await controller.getSectionDetail('fresh-drops', undefined, undefined, {
      ...req('fresh-drops'),
      user: { id: 'user-1' },
    });
    expect(pipeline.getSection).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { userId: 'user-1' } }),
    );
  });
});
