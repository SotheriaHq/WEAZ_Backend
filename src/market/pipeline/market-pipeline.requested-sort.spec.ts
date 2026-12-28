import { applyRequestedPipelineSort } from './market-pipeline.requested-sort';

const row = (id: string, price: number | null, publishedAt: string) => ({
  candidate: { id, effectivePriceAmount: price, firstPublishedAt: publishedAt },
});

describe('Market rail follows the chosen list sort', () => {
  // Ranked by recency, as the Explore row ranks them.
  const ranked = [
    row('a', 95000, '2026-12-20T00:00:00Z'),
    row('b', 100000, '2026-12-19T00:00:00Z'),
    row('c', 99500, '2026-12-18T00:00:00Z'),
    row('d', null, '2026-12-17T00:00:00Z'),
  ];
  const explore = {
    template: 'CATALOG_FILTER' as const,
    sorts: ['newest', 'price_asc', 'price_desc'] as const,
  };

  it('orders the Explore row by price, low to high, when the shopper asks', () => {
    expect(
      applyRequestedPipelineSort(ranked, explore as any, {
        sort: 'price_asc',
      }).map((entry) => entry.candidate.id),
    ).toEqual(['a', 'c', 'b', 'd']);
  });

  it('orders it high to low and newest first on request', () => {
    expect(
      applyRequestedPipelineSort(ranked, explore as any, {
        sort: 'price_desc',
      }).map((entry) => entry.candidate.id),
    ).toEqual(['b', 'c', 'a', 'd']);
    expect(
      applyRequestedPipelineSort([...ranked].reverse(), explore as any, {
        sort: 'newest',
      }).map((entry) => entry.candidate.id),
    ).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps the ranked order with no sort, an unsupported sort, or another rail', () => {
    expect(applyRequestedPipelineSort(ranked, explore as any, {})).toBe(ranked);
    expect(
      applyRequestedPipelineSort(ranked, explore as any, { sort: 'popular' }),
    ).toBe(ranked);
    expect(
      applyRequestedPipelineSort(
        ranked,
        { template: 'TREND', sorts: ['trending', 'price_asc'] } as any,
        { sort: 'price_asc' },
      ),
    ).toBe(ranked);
  });
});
