import {
  PipelineContext,
  PipelineSort,
  PipelineSpec,
} from './market-pipeline.types';

/** Sorts a shopper can ask the Market page for. */
export const MARKET_PAGE_SORTS: readonly PipelineSort[] = [
  'newest',
  'price_asc',
  'price_desc',
];

/** Rails that show the shopper's own filtered list and so follow its sort. */
const SORTABLE_TEMPLATES = new Set<PipelineSpec['template']>([
  'CATALOG_FILTER',
]);

type SortableRow = {
  readonly candidate: {
    readonly id: string;
    readonly effectivePriceAmount?: number | null;
    readonly firstPublishedAt: string | null;
  };
};

const price = (row: SortableRow) => {
  const value = row.candidate.effectivePriceAmount;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
};

const published = (row: SortableRow) => {
  const time = Date.parse(row.candidate.firstPublishedAt ?? '');
  return Number.isFinite(time) ? time : null;
};

/**
 * Puts a rail's ranked rows in the order the shopper chose. Rows without a
 * price or date go last; ties keep their ranked order.
 */
export function applyRequestedPipelineSort<T extends SortableRow>(
  rows: readonly T[],
  spec: Pick<PipelineSpec, 'template' | 'sorts'>,
  context: Pick<PipelineContext, 'sort'>,
): readonly T[] {
  const sort = context.sort;
  if (
    !sort ||
    !SORTABLE_TEMPLATES.has(spec.template) ||
    !spec.sorts.includes(sort) ||
    !MARKET_PAGE_SORTS.includes(sort)
  )
    return rows;
  const valueOf = sort === 'newest' ? published : price;
  const direction = sort === 'price_asc' ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: valueOf(row) }))
    .sort((a, b) => {
      if (a.value === null || b.value === null) {
        if (a.value === b.value) return a.index - b.index;
        return a.value === null ? 1 : -1;
      }
      if (a.value !== b.value) return (a.value - b.value) * direction;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}
