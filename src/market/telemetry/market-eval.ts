/**
 * WP13 offline replay metrics (Testing §4.1): score a ranking against what
 * people later did with the ranked products. Pure functions; the replay SQL
 * supplies the lists and the outcomes. Aggregates only.
 */

/** Graded gain per outcome signal: stronger intent counts more. */
export const MARKET_EVAL_GAINS = {
  OPEN: 1,
  CLICK: 1,
  ITEM_CLICK: 1,
  PRODUCT_VIEW: 1,
  SAVE: 2,
  WISHLIST: 2,
  ADD_TO_CART: 3,
  PURCHASE: 4,
} as const;

export type MarketEvalSignal = keyof typeof MARKET_EVAL_GAINS;
export const MARKET_EVAL_SIGNALS = Object.keys(
  MARKET_EVAL_GAINS,
) as MarketEvalSignal[];

/** productId -> best gain observed in the outcome window. */
export type MarketEvalRelevance = ReadonlyMap<string, number>;

export type MarketEvalList = {
  key: string;
  ranked: readonly string[];
  relevance: MarketEvalRelevance;
};

export type MarketEvalResult = {
  lists: number;
  /** Lists with at least one relevant product; the others carry no signal. */
  judged: number;
  precisionAtK: number | null;
  ndcgAtK: number | null;
  /** Distinct products placed in the top k across all lists. */
  productsShown: number;
};

function assertK(k: number): void {
  if (!Number.isInteger(k) || k < 1 || k > 200)
    throw new RangeError('k must be an integer from 1 to 200');
}

export function precisionAtK(
  ranked: readonly string[],
  relevance: MarketEvalRelevance,
  k: number,
): number {
  assertK(k);
  const top = ranked.slice(0, k);
  if (top.length === 0) return 0;
  return top.filter((id) => (relevance.get(id) ?? 0) > 0).length / k;
}

/** Exponential-gain DCG, the usual form for graded relevance. */
function dcg(gains: readonly number[]): number {
  return gains.reduce(
    (sum, gain, index) => sum + (2 ** gain - 1) / Math.log2(index + 2),
    0,
  );
}

/** NDCG@k; the ideal ordering is drawn from every relevant product. */
export function ndcgAtK(
  ranked: readonly string[],
  relevance: MarketEvalRelevance,
  k: number,
): number | null {
  assertK(k);
  const ideal = [...relevance.values()]
    .filter((gain) => gain > 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  const best = dcg(ideal);
  if (best === 0) return null;
  return dcg(ranked.slice(0, k).map((id) => relevance.get(id) ?? 0)) / best;
}

/**
 * Gini of a distribution over a whole population; 0 is even, values near 1
 * are concentrated. Zeros are members: pass every eligible member, shown or
 * not. Dropping them would make one member taking everything read as 0.
 */
export function gini(counts: readonly number[]): number | null {
  const values = counts
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  const total = values.reduce((sum, n) => sum + n, 0);
  if (values.length === 0 || total === 0) return null;
  const weighted = values.reduce((sum, n, i) => sum + (i + 1) * n, 0);
  return (
    (2 * weighted) / (values.length * total) -
    (values.length + 1) / values.length
  );
}

/** Macro-averaged over lists that carry at least one relevant product. */
export function evaluateMarketLists(
  lists: readonly MarketEvalList[],
  k: number,
): MarketEvalResult {
  assertK(k);
  let precision = 0;
  let ndcg = 0;
  let judged = 0;
  const shown = new Set<string>();
  for (const list of lists) {
    list.ranked.slice(0, k).forEach((id) => shown.add(id));
    const score = ndcgAtK(list.ranked, list.relevance, k);
    if (score === null) continue;
    judged += 1;
    ndcg += score;
    precision += precisionAtK(list.ranked, list.relevance, k);
  }
  return {
    lists: lists.length,
    judged,
    precisionAtK: judged ? precision / judged : null,
    ndcgAtK: judged ? ndcg / judged : null,
    productsShown: shown.size,
  };
}
