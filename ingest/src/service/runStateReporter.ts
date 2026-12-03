import type { IngestRunPlannedUnit, IngestRunProgress, IngestRunShape } from "nw-tracker-contracts";

/** How often, at most, the run's progress goes to the server. */
export const RUN_PROGRESS_INTERVAL_MS = 2_000;

export type RunStateReporter = {
  /** The run's planned shape: sent at once, before any progress. */
  shape: (units: IngestRunPlannedUnit[]) => void;
  /** The run's latest state: kept, and sent at most every interval (the latest wins). */
  progress: (snapshot: Omit<IngestRunProgress, "seq">) => void;
  /** No more sends; resolves once the send under way (if any) is over. Call before the report. */
  stop: () => Promise<void>;
};

/**
 * Sends a run in flight to the server for the Activity page (`POST …/shape`, then `…/progress`):
 * one request at a time, the shape first, then the newest progress snapshot at most every
 * `intervalMs` with a growing `seq`. A send that fails is logged and costs nothing but that view —
 * the run's report carries everything again; progress is dropped when the shape did not get through
 * (the server refuses progress without it).
 */
export function createRunStateReporter(deps: {
  runId: number;
  sendShape: (shape: IngestRunShape) => Promise<void>;
  sendProgress: (progress: IngestRunProgress) => Promise<void>;
  log: (message: string) => void;
  intervalMs?: number;
}): RunStateReporter {
  const interval = deps.intervalMs ?? RUN_PROGRESS_INTERVAL_MS;
  let shapeSent: Promise<boolean> | null = null;
  let latest: Omit<IngestRunProgress, "seq"> | null = null;
  let seq = 0;
  let lastSentAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  const failure = (what: string) => (err: unknown) =>
    deps.log(`run ${deps.runId}: ${what} not delivered — ${err instanceof Error ? err.message : String(err)}`);

  function schedule(): void {
    if (stopped || timer || inFlight || !latest) return;
    timer = setTimeout(flush, Math.max(0, lastSentAt + interval - Date.now()));
  }

  function flush(): void {
    timer = null;
    if (stopped || inFlight || !latest || !shapeSent) return;
    const snapshot = latest;
    latest = null;
    const shape = shapeSent;
    inFlight = (async () => {
      if (!(await shape)) return;
      lastSentAt = Date.now();
      await deps.sendProgress({ seq: seq++, ...snapshot }).catch(failure("progress"));
    })().finally(() => {
      inFlight = null;
      schedule();
    });
  }

  return {
    shape(units) {
      if (stopped || shapeSent) return;
      shapeSent = deps.sendShape({ units }).then(
        () => true,
        (err: unknown) => {
          failure("shape")(err);
          return false;
        }
      );
      schedule();
    },
    progress(snapshot) {
      if (stopped) return;
      latest = snapshot;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await shapeSent;
      await inFlight;
    },
  };
}
