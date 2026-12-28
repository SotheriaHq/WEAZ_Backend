import { ReviewableSnapshot } from './content-change-detection';

/**
 * A brand on pre-review that edits the text of a design that is already live
 * does not change the live design. The edit is kept on its review submission
 * (inside contentSnapshot, under liveRevision) and is written to the design
 * only when an admin approves it. Until then shoppers see the last approved
 * text.
 */
export type LiveDesignRevision = {
  title: string | null;
  description: string | null;
  type: string | null;
};

export type LiveRevisionSnapshot = ReviewableSnapshot & {
  liveRevision: LiveDesignRevision;
};

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

/** The staged edit kept on a submission, or null for an ordinary one. */
export function readLiveRevision(
  contentSnapshot: unknown,
): LiveDesignRevision | null {
  if (
    !contentSnapshot ||
    typeof contentSnapshot !== 'object' ||
    Array.isArray(contentSnapshot)
  )
    return null;
  const revision = (contentSnapshot as { liveRevision?: unknown }).liveRevision;
  if (!revision || typeof revision !== 'object' || Array.isArray(revision))
    return null;
  const value = revision as Record<string, unknown>;
  return {
    title: textOrNull(value.title),
    description: textOrNull(value.description),
    type: textOrNull(value.type),
  };
}
