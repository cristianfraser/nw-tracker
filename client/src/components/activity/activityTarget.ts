import { useCallback, useState } from "react";
import { useSearchParams } from "react-router-dom";

/** The Activity page. */
export const ACTIVITY_PATH = "/panel/activity";

/** What the Activity page's drawer shows: a queue job, or an ingest run (with a unit selected in its graph). */
export type ActivityTarget = { kind: "job"; id: number } | { kind: "run"; id: number; unit: string | null };

const JOB = "job";
const RUN = "run";
const UNIT = "unit";

/** A link that opens a job in the Activity page's drawer (the dashboard feed, a condition). */
export function activityJobHref(id: number): string {
  return `${ACTIVITY_PATH}?${JOB}=${id}`;
}

function positiveId(raw: string | null): number | null {
  if (raw == null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

/** The drawer's target from the page's query (`?job=<id>`, `?run=<id>[&unit=<id>]`), or null. */
export function readActivityTarget(params: URLSearchParams): ActivityTarget | null {
  const job = positiveId(params.get(JOB));
  if (job != null) return { kind: "job", id: job };
  const run = positiveId(params.get(RUN));
  if (run != null) return { kind: "run", id: run, unit: params.get(UNIT) };
  return null;
}

/**
 * The drawer's state, in the URL (docs/history/activity-timeline-plan.md §1): opening pushes an entry, so
 * Back closes the drawer or goes to the thing shown before; a link names what it opens.
 */
export function useActivityTarget(): {
  target: ActivityTarget | null;
  open: (target: ActivityTarget) => void;
  close: () => void;
} {
  const [params, setParams] = useSearchParams();
  const target = readActivityTarget(params);
  const open = useCallback(
    (next: ActivityTarget) => {
      const q = new URLSearchParams();
      if (next.kind === "job") q.set(JOB, String(next.id));
      else {
        q.set(RUN, String(next.id));
        if (next.unit != null) q.set(UNIT, next.unit);
      }
      setParams(q);
    },
    [setParams]
  );
  const close = useCallback(() => setParams(new URLSearchParams()), [setParams]);
  return { target, open, close };
}

/** Whether the drawer shows this target (a row draws itself as selected). */
export function sameTarget(a: ActivityTarget | null, b: ActivityTarget): boolean {
  if (a == null || a.kind !== b.kind || a.id !== b.id) return false;
  return a.kind === "job" || (b.kind === "run" && a.unit === b.unit);
}

/**
 * What the drawer shows while it opens, stays and closes: the target, kept through the close so the
 * drawer can slide out with its content before it unmounts (`closing`, then `onClosed`). Another
 * target replaces the shown one in place.
 */
export function useDrawerPresence(target: ActivityTarget | null): {
  shown: ActivityTarget | null;
  closing: boolean;
  onClosed: () => void;
} {
  const [shown, setShown] = useState<ActivityTarget | null>(target);
  const [closing, setClosing] = useState(false);
  // Adjusted while rendering (React's derived-state pattern): no frame shows the old state.
  if (target && (!sameTarget(shown, target) || closing)) {
    setShown(target);
    setClosing(false);
  } else if (!target && shown && !closing) {
    setClosing(true);
  }
  return {
    shown,
    closing,
    onClosed: () => {
      setShown(null);
      setClosing(false);
    },
  };
}
