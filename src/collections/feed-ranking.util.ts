
export interface RankableFeedRow {
  id: string;
  ownerId: string;
  createdAt: Date | string;
  updatedAt: Date | string;
  threadsCount?: number | null;
  commentsCount?: number | null;
  viewsCount?: number | null;
  collectionCollabsCount?: number | null;
  mediaCount?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NEW_CONTENT_WINDOW_MS = 48 * 60 * 60 * 1000;
const NEW_CONTENT_SCORE_FLOOR = 0.6;

const ROTATION_WEIGHT_MIN = 0.35;
const ROTATION_WEIGHT_MAX = 1.2;

export function rotationWeightForScore(score: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(score) ? score : 0));
  return ROTATION_WEIGHT_MIN + (ROTATION_WEIGHT_MAX - ROTATION_WEIGHT_MIN) * clamped;
}

export function seededUnit(seed: string, itemId: string): number {
  const input = `${seed}:${itemId}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) + 0.5) / 4294967296.5;
}

const toMs = (value: Date | string): number => {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
};

const countOf = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

export function scoreFeedRow(row: RankableFeedRow, nowMs: number): number {
  const freshestMs = Math.max(toMs(row.updatedAt), toMs(row.createdAt));
  const ageDays = Math.max(0, (nowMs - freshestMs) / DAY_MS);
  const recency = Math.exp(-ageDays / 5);

  const engagementRaw =
    3 * countOf(row.commentsCount) +
    2 * countOf(row.threadsCount) +
    countOf(row.collectionCollabsCount) +
    0.2 * countOf(row.viewsCount);
  const engagement = Math.min(1, Math.log1p(engagementRaw) / 8);

  const richness = Math.min(countOf(row.mediaCount), 5) / 5;

  let score = 0.5 * recency + 0.35 * engagement + 0.15 * richness;

  if (nowMs - freshestMs < NEW_CONTENT_WINDOW_MS) {
    score = Math.max(score, NEW_CONTENT_SCORE_FLOOR);
  }

  return score;
}

export function rankFeedRows<T extends RankableFeedRow>(
  rows: T[],
  seed: string,
  nowMs: number = Date.now(),
): T[] {
  const keyed = rows.map((row) => ({
    row,
    key:
      seededUnit(seed, row.id) **
      (1 / rotationWeightForScore(scoreFeedRow(row, nowMs))),
  }));
  keyed.sort((a, b) => b.key - a.key || (a.row.id < b.row.id ? -1 : 1));

  const ordered = keyed.map((entry) => entry.row);
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i].ownerId !== ordered[i - 1].ownerId) continue;
    for (let j = i + 1; j < ordered.length; j += 1) {
      if (ordered[j].ownerId !== ordered[i - 1].ownerId) {
        const swap = ordered[i];
        ordered[i] = ordered[j];
        ordered[j] = swap;
        break;
      }
    }
  }
  return ordered;
}


export const MIX_CURSOR_PREFIX = 'mix_';

export function createFeedSeed(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 0xffffffff).toString(36)}`;
}

export function encodeMixCursor(seed: string, offset: number): string {
  return `${MIX_CURSOR_PREFIX}${seed}_${offset}`;
}

export function parseMixCursor(
  cursor?: string | null,
): { seed: string; offset: number } | null {
  if (!cursor || !cursor.startsWith(MIX_CURSOR_PREFIX)) return null;
  const body = cursor.slice(MIX_CURSOR_PREFIX.length);
  const splitAt = body.lastIndexOf('_');
  if (splitAt <= 0) return null;
  const seed = body.slice(0, splitAt);
  const offset = Number.parseInt(body.slice(splitAt + 1), 10);
  if (!seed || !Number.isFinite(offset) || offset < 0) return null;
  return { seed, offset };
}
