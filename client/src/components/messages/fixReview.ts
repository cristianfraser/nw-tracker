import type { ConditionFixReviewDto } from "nw-tracker-contracts/dto/conditionFindings";
import { formatGroupedDecimalExact } from "../../format";

type Review = ConditionFixReviewDto;

/** The fields that moved without the prediction naming them (docs/condition-triage-plan.md §4.6). */
export function unpredictedMoves(review: Review): Review["measured"] {
  return review.measured.filter((m) => !m.predicted);
}

/** Predicted fields that moved, after the unpredicted ones. */
export function orderedMoves(review: Review): Review["measured"] {
  return [...unpredictedMoves(review), ...review.measured.filter((m) => m.predicted)];
}

/**
 * «Take the fix» needs commands to copy, and — while a field moved that nobody predicted — the
 * user's acknowledgement of it.
 */
export function canTakeFix(review: Review): boolean {
  if (review.kind !== "code" || review.status !== "ready" || review.take_commands == null) return false;
  if (review.judge != null && !review.judge.within_tolerance) return false;
  return unpredictedMoves(review).length === 0 || review.acknowledged_at != null;
}

/** A measured value as text: numbers through the shared formatter, text as written, nothing as a dash. */
export function formatReviewValue(v: unknown): string {
  if (v == null) return "—";
  if (typeof v === "number") return formatGroupedDecimalExact(v);
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  return JSON.stringify(v);
}

export interface CapturePage {
  page: string;
  before: string | null;
  after: string | null;
  diff: string | null;
  gifBefore: string | null;
  gifAfter: string | null;
}

/** The captures by page: the pages that changed with their images, and the names of those that did not. */
export function groupCaptures(captures: Review["captures"]): { changed: CapturePage[]; unchanged: string[] } {
  const pages = new Map<string, CapturePage>();
  const unchanged = new Set<string>();
  for (const c of captures) {
    if (c.unchanged) {
      unchanged.add(c.page);
      continue;
    }
    const entry =
      pages.get(c.page) ?? { page: c.page, before: null, after: null, diff: null, gifBefore: null, gifAfter: null };
    if (c.kind === "before") entry.before = c.name;
    else if (c.kind === "after") entry.after = c.name;
    else if (c.kind === "diff") entry.diff = c.name;
    else if (c.kind === "gif_before") entry.gifBefore = c.name;
    else entry.gifAfter = c.name;
    pages.set(c.page, entry);
  }
  return { changed: [...pages.values()], unchanged: [...unchanged] };
}

/** Where a review's image or GIF is served from. */
export function reviewFileUrl(findingId: number, name: string): string {
  return `/api/conditions/findings/${findingId}/review/files/${encodeURIComponent(name)}`;
}
