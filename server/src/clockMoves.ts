import { nextLiveQuoteExpiryMs, runDueLiveQuoteExpiries } from "./liveQuoteExpiry.js";
import { nextSessionEdge, runDueSessionEdges } from "./marketSessionEdges.js";

/**
 * The moves the clock makes with no write (a session edge, a live quote aging out), run at request
 * entry when due. Their jobs run them on time and tell open tabs; a request must not depend on a
 * timer that is late (the machine slept, the event loop was held), as it does not for the day rollover.
 */
let nextDueMs = 0;

/** A pass that threw is not repeated by every request: the next one is this long after. */
const FAILED_PASS_RETRY_MS = 60_000;

export function runDueClockMoves(now: Date = new Date()): void {
  const nowMs = now.getTime();
  if (nowMs < nextDueMs) return;
  nextDueMs = nowMs + FAILED_PASS_RETRY_MS;
  runDueSessionEdges(now);
  runDueLiveQuoteExpiries(now);
  nextDueMs = Math.min(nextSessionEdge(nowMs).atMs, nextLiveQuoteExpiryMs(nowMs));
}

/** Tests: the next call looks for due moves whatever the last one found. */
export function forgetNextClockMoveForTest(): void {
  nextDueMs = 0;
}
