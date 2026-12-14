/**
 * Logs every time the event loop was held long enough to matter: a timer that should fire every
 * {@link STALL_PROBE_MS} and fires more than {@link STALL_LOG_MS} late means the process answered
 * nothing — `/api/health` included — for that long. On the hosted demo Render restarts the
 * instance once its health check waits 5 s, so the line is what tells which work held it.
 *
 * Attribution is after the fact (nothing runs during a stall): the line lists the API requests and
 * the labelled background work ({@link noteWorkEnded}) that ended inside the stalled window, each
 * with its own duration — the one that held the loop is among them, usually the longest.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { usageRoutePattern } from "./usageLog.js";

/** How often the probe timer asks to run (ms). */
const STALL_PROBE_MS = 500;
/** A probe this much later than asked is a stall worth a line (ms). */
export const STALL_LOG_MS = 1_000;
/** How many recently ended pieces of work are kept for attribution. */
const RECENT_WORK_KEPT = 64;
/** How many of them a stall line names, longest first. */
const STALL_LINE_NAMES = 6;

type EndedWork = { what: string; endedAt: number; ms: number };

const recent: EndedWork[] = [];
let probe: NodeJS.Timeout | null = null;

const nowMs = (): number => performance.now();

/** Records a piece of work that ended now, begun at `startedAt` (`performance.now()`). */
export function noteWorkEnded(what: string, startedAt: number): void {
  const endedAt = nowMs();
  recent.push({ what, endedAt, ms: endedAt - startedAt });
  if (recent.length > RECENT_WORK_KEPT) recent.splice(0, recent.length - RECENT_WORK_KEPT);
}

/** Records each `/api` request's duration when its response finishes (route pattern, never ids). */
export function stallLogRequestMiddleware(): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.path.startsWith("/api/")) return next();
    const startedAt = nowMs();
    res.on("finish", () => {
      noteWorkEnded(`${req.method} ${usageRoutePattern(req) ?? "(unmatched)"}`, startedAt);
    });
    next();
  };
}

/** The stall line for a probe `lateMs` late that fired at `firedAt`: what ended in the window. */
export function stallLine(lateMs: number, firedAt: number, ended: readonly EndedWork[]): string {
  const windowStart = firedAt - lateMs - STALL_PROBE_MS;
  const inWindow = ended
    .filter((w) => w.endedAt >= windowStart && w.endedAt <= firedAt)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, STALL_LINE_NAMES)
    .map((w) => `${w.what} ${w.ms.toFixed(0)} ms`);
  return `event-loop: held ${lateMs.toFixed(0)} ms; ended in it: ${inWindow.length > 0 ? inWindow.join(", ") : "nothing labelled"}`;
}

/** Starts the probe (once per process; unref'd, so it never keeps the process alive). */
export function startEventLoopStallLog(): void {
  if (probe) return;
  let expectedAt = nowMs() + STALL_PROBE_MS;
  probe = setInterval(() => {
    const firedAt = nowMs();
    const lateMs = firedAt - expectedAt;
    expectedAt = firedAt + STALL_PROBE_MS;
    if (lateMs >= STALL_LOG_MS) console.warn(stallLine(lateMs, firedAt, recent));
  }, STALL_PROBE_MS);
  probe.unref();
}

