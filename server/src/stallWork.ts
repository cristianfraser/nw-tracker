/**
 * The work the event-loop stall log can name (`eventLoopStallLog.ts`): labelled pieces that ended
 * recently, each with its duration, and pieces still running. A leaf with no imports, so any module
 * (the cache registry, the demo reset, the sync) can label its synchronous stretches without
 * reaching the HTTP side the log also watches.
 */

export type EndedWork = { what: string; endedAt: number; ms: number };
export type RunningWork = { what: string; startedAt: number };

/** How many recently ended pieces of work are kept for attribution. */
const RECENT_WORK_KEPT = 96;

const recent: EndedWork[] = [];
const running = new Map<number, RunningWork>();
let nextRunningId = 1;

/** Records a piece of work that ended at `endedAt` (default now), begun at `startedAt` (`performance.now()`). */
export function noteWorkEnded(what: string, startedAt: number, endedAt: number = performance.now()): void {
  recent.push({ what, endedAt, ms: endedAt - startedAt });
  if (recent.length > RECENT_WORK_KEPT) recent.splice(0, recent.length - RECENT_WORK_KEPT);
}

/**
 * Starts a piece of work that may span event-loop turns (a request, a sync source): listed as in
 * flight while it runs, and as ended (under `endedAs`, default its own name) once the returned
 * function is called; later calls do nothing.
 */
export function beginWork(what: string): (endedAs?: string) => void {
  const id = nextRunningId++;
  const startedAt = performance.now();
  running.set(id, { what, startedAt });
  return (endedAs = what) => {
    if (!running.delete(id)) return;
    noteWorkEnded(endedAs, startedAt);
  };
}

/** Runs `fn` synchronously and records it as one piece of work. */
export function timedWork<T>(what: string, fn: () => T): T {
  const startedAt = performance.now();
  try {
    return fn();
  } finally {
    noteWorkEnded(what, startedAt);
  }
}

export function recentWork(): readonly EndedWork[] {
  return recent;
}

export function runningWork(): readonly RunningWork[] {
  return [...running.values()];
}
