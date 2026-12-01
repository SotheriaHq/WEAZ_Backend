import {
  evaluateMarketLists,
  gini,
  ndcgAtK,
  precisionAtK,
} from './market-eval';

describe('market offline evaluation metrics', () => {
  const rel = (entries: Array<[string, number]>) => new Map(entries);

  it('precision@k counts relevant products in the top k over k', () => {
    expect(
      precisionAtK(
        ['a', 'b', 'c', 'd'],
        rel([
          ['b', 1],
          ['d', 4],
        ]),
        4,
      ),
    ).toBe(0.5);
    expect(precisionAtK(['a', 'b'], rel([['b', 1]]), 4)).toBe(0.25);
    expect(precisionAtK([], rel([['b', 1]]), 4)).toBe(0);
  });

  it('NDCG@k is 1 for the ideal order and lower when strong outcomes sit low', () => {
    const relevance = rel([
      ['buy', 4],
      ['cart', 3],
      ['open', 1],
    ]);
    expect(ndcgAtK(['buy', 'cart', 'open'], relevance, 3)).toBeCloseTo(1, 12);
    const flipped = ndcgAtK(['open', 'cart', 'buy'], relevance, 3)!;
    expect(flipped).toBeGreaterThan(0);
    expect(flipped).toBeLessThan(1);
    // Exponential gain: (2^1-1)/1 + (2^3-1)/log2(3) + (2^4-1)/2 over the ideal.
    const ideal = 15 + 7 / Math.log2(3) + 1 / 2;
    expect(flipped).toBeCloseTo((1 + 7 / Math.log2(3) + 15 / 2) / ideal, 12);
  });

  it('NDCG@k draws the ideal from every relevant product, not only ranked ones', () => {
    expect(ndcgAtK(['x', 'y'], rel([['z', 4]]), 2)).toBe(0);
    expect(ndcgAtK(['x', 'y'], rel([]), 2)).toBeNull();
  });

  it('rejects k outside 1 to 200', () => {
    expect(() => precisionAtK(['a'], rel([]), 0)).toThrow(RangeError);
    expect(() => ndcgAtK(['a'], rel([]), 201)).toThrow(RangeError);
    expect(() => evaluateMarketLists([], 1.5)).toThrow(RangeError);
  });

  it('gini is 0 for even exposure and rises with concentration', () => {
    expect(gini([3, 3, 3])).toBeCloseTo(0, 12);
    expect(gini([1, 1, 1, 97])!).toBeGreaterThan(0.7);
    expect(gini([])).toBeNull();
    expect(gini([0, 0])).toBeNull();
  });

  it('gini counts unshown members, so a monopoly is concentrated, not even', () => {
    // One of 20 eligible members takes everything: 1 - 1/20.
    expect(gini([...Array(19).fill(0), 50])).toBeCloseTo(0.95, 12);
    expect(gini([0, 0, 7])).toBeCloseTo(2 / 3, 12);
    expect(gini([5, 0, 5, 0])).toBeCloseTo(0.5, 12);
    expect(gini([7])).toBe(0);
    expect(gini([NaN, -1, 4, 4])).toBeCloseTo(0, 12);
  });

  it('macro-averages only judged lists and counts distinct products shown', () => {
    const result = evaluateMarketLists(
      [
        { key: 'a', ranked: ['p1', 'p2'], relevance: rel([['p1', 2]]) },
        { key: 'b', ranked: ['p2', 'p3'], relevance: rel([['p3', 2]]) },
        { key: 'c', ranked: ['p4'], relevance: rel([]) },
      ],
      2,
    );
    expect(result.lists).toBe(3);
    expect(result.judged).toBe(2);
    expect(result.precisionAtK).toBe(0.5);
    expect(result.ndcgAtK).toBeCloseTo((1 + 1 / Math.log2(3)) / 2, 12);
    expect(result.productsShown).toBe(4);
    expect(evaluateMarketLists([], 2)).toMatchObject({
      judged: 0,
      precisionAtK: null,
      ndcgAtK: null,
    });
  });
});
