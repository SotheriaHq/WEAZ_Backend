import { CollectionsService } from './collections.service';

const DESIGN_ID = 'c26794f4-5e52-428c-8484-3022385f8f21';

function createService(row: unknown) {
  const findFirst = jest.fn().mockResolvedValue(row);
  const findMany = jest.fn();
  const buildMarketFeedItems = jest.fn().mockResolvedValue([{ id: 'media', collectionId: DESIGN_ID }]);
  const service = Object.assign(Object.create(CollectionsService.prototype), {
    searchCore: {
      analyzeQuery: (query: string) => ({ normalizedQuery: query, tokens: [] }),
      significantTokens: () => [],
    },
    prisma: { collection: { findFirst, findMany } },
    marketReadyMediaWhere: () => ({ fileUploadId: { not: null } }),
    marketFeedInclude: () => ({}),
    buildMarketFeedItems,
  }) as CollectionsService;
  return { service, findFirst, findMany, buildMarketFeedItems };
}

describe('Runway design permalinks', () => {
  it.each([undefined, 'authenticated-user'])('resolves only the exact public anchor for %s', async (requesterId) => {
    const row = { id: DESIGN_ID };
    const { service, findFirst, findMany, buildMarketFeedItems } = createService(row);
    const result = await service.getRunwayPinnedFeed({ anchorDesignId: DESIGN_ID, requesterId });

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ domain: 'DESIGN', status: 'PUBLISHED', visibility: 'PUBLIC', deletedAt: null, medias: { some: { fileUploadId: { not: null } } } }, { id: DESIGN_ID }] },
    }));
    expect(buildMarketFeedItems).toHaveBeenCalledWith([row], requesterId, undefined, undefined);
    expect(findMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      items: [{ id: 'media', collectionId: DESIGN_ID }],
      anchorIncluded: true,
      hasMore: false,
      nextCursor: null,
    });
  });

  it('passes a preferred media ID only to the eligible anchor', async () => {
    const row = { id: DESIGN_ID };
    const { service, buildMarketFeedItems } = createService(row);
    await service.getRunwayPinnedFeed({ anchorDesignId: DESIGN_ID, anchorMediaId: 'requested-media' });
    expect(buildMarketFeedItems).toHaveBeenCalledWith([row], undefined, undefined, 'requested-media');
  });

  it('does not fall back to an unrelated design for a private or missing permalink', async () => {
    const { service, findMany, buildMarketFeedItems } = createService(null);
    const result = await service.getRunwayPinnedFeed({ anchorDesignId: DESIGN_ID });
    expect(result).toMatchObject({ items: [], anchorIncluded: false, exhaustedReason: 'ANCHOR_NOT_VISIBLE' });
    expect(findMany).not.toHaveBeenCalled();
    expect(buildMarketFeedItems).not.toHaveBeenCalled();
  });

  it('does not query the catalog for an invalid ID or an empty search', async () => {
    const { service, findFirst, findMany } = createService(null);
    await expect(service.getRunwayPinnedFeed({ anchorDesignId: 'invalid' })).resolves.toMatchObject({ items: [], exhaustedReason: 'ANCHOR_NOT_VISIBLE' });
    await expect(service.getRunwayPinnedFeed({})).resolves.toMatchObject({ items: [], exhaustedReason: 'EMPTY_QUERY' });
    expect(findFirst).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
