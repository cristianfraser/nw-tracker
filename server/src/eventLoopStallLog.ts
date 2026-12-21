/**
 * Logs every time the event loop was held long enough to matter: a timer that should fire every
 * {@link STALL_PROBE_MS} and fires more than {@link STALL_LOG_MS} late means the process answered
 * nothing — `/api/health` included — for that long. On the hosted demo Render restarts the
 * instance once its health check waits 5 s, so the line is what tells which work held it.
 *
 * Attribution is after the fact (nothing runs during a stall): the line lists the API requests,
 * the labelled background work (`stallWork.ts`) and the garbage-collector pauses that ended inside
 * the stalled window, each with its own duration — the one that held the loop is among them,
 * usually the longest — then the requests and pieces of work still running, with their age (a cold
 * build whose client gave up, or a sync source between its stretches). The line is written one
 * turn after the late probe, so response `finish` events and GC entries delivered in that turn
 * are counted.
 */
import { PerformanceObserver, constants as perfConstants } from "node:perf_hooks";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { beginWork, noteWorkEnded, recentWork, runningWork, type EndedWork, type RunningWork } from "./stallWork.js";
import { usageRoutePattern } from "./usageLog.js";

/** How often the probe timer asks to run (ms). */
const STALL_PROBE_MS = 500;
/** A probe this much later than asked is a stall worth a line (ms). */
export const STALL_LOG_MS = 1_000;
/** How many ended pieces a stall line names, longest first. */
const STALL_LINE_NAMES = 6;
/** How many running pieces it names, oldest first. */
const STALL_LINE_RUNNING = 4;
/** A GC pause this long is recorded as work (ms); shorter ones never matter to a 1 s stall. */
const GC_RECORD_MS = 50;

let probe: NodeJS.Timeout | null = null;
let gcObserver: PerformanceObserver | null = null;

const nowMs = (): number => performance.now();

/**
 * Records each `/api` request (route pattern, never ids) as running from its arrival until its
 * response finishes or its connection closes, whichever comes first.
 */
export function stallLogRequestMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith("/api/")) return next();
    // The route pattern is known only once routing ran: the running entry names the path with its
    // numeric segments as `:id`; the ended entry names the pattern.
    const end = beginWork(`${req.method} ${req.path.replace(/\/\d+(?=\/|$)/g, "/:id")}`);
    const finish = () => end(`${req.method} ${usageRoutePattern(req) ?? "(unmatched)"}`);
    res.on("finish", finish);
    res.on("close", finish);
    next();
  };
}

const GC_KINDS: Record<number, string> = {
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: "major",
  [perfConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
  [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
};

/** The stall line for a probe `lateMs` late that fired at `firedAt`: what ended in the window, what still runs. */
export function stallLine(
  lateMs: number,
  firedAt: number,
  ended: readonly EndedWork[],
  stillRunning: readonly RunningWork[] = []
): string {
  const windowStart = firedAt - lateMs - STALL_PROBE_MS;
  const inWindow = ended
    .filter((w) => w.endedAt >= windowStart && w.endedAt <= firedAt)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, STALL_LINE_NAMES)
    .map((w) => `${w.what} ${w.ms.toFixed(0)} ms`);
  const running = stillRunning
    .filter((w) => w.startedAt <= firedAt)
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, STALL_LINE_RUNNING)
    .map((w) => `${w.what} ${(firedAt - w.startedAt).toFixed(0)} ms`);
  const endedText = inWindow.length > 0 ? inWindow.join(", ") : "nothing labelled";
  return `event-loop: held ${lateMs.toFixed(0)} ms; ended in it: ${endedText}${running.length > 0 ? `; running: ${running.join(", ")}` : ""}`;
}

/** Starts the probe and the GC observer (once per process; unref'd, so it never keeps the process alive). */
export function startEventLoopStallLog(): void {
  if (probe) return;
  gcObserver = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (e.duration < GC_RECORD_MS) continue;
      const kind = (e as PerformanceEntry & { detail?: { kind?: number } | null }).detail?.kind;
      noteWorkEnded(`gc ${(kind != null && GC_KINDS[kind]) || "other"}`, e.startTime, e.startTime + e.duration);
    }
  });
  gcObserver.observe({ entryTypes: ["gc"] });
  let expectedAt = nowMs() + STALL_PROBE_MS;
  probe = setInterval(() => {
    const firedAt = nowMs();
    const lateMs = firedAt - expectedAt;
    expectedAt = firedAt + STALL_PROBE_MS;
    if (lateMs < STALL_LOG_MS) return;
    const stillRunning = runningWork();
    setImmediate(() => console.warn(stallLine(lateMs, firedAt, recentWork(), stillRunning)));
  }, STALL_PROBE_MS);
  probe.unref();
}
