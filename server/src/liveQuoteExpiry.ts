import { publishLiveInputChange } from "./cacheRegistry.js";
import { chileWallClockAt } from "./chileDate.js";
import { fxDayDueYmd, fxDayEndInstant } from "./forexDay.js";
import { liveFxPairs } from "./fxLive.js";
import { liveQuotesMaxAgeMs } from "./liveMarketQuotesConfig.js";
import { liveQuoteExpiries } from "./liveMarketQuotesDb.js";
import { ScheduledJob } from "./schedulerKernel.js";

/**
 * A live quote stops being live when it ages past `liveQuotesMaxAgeMs` with no newer one (a feed
 * outage, the demo asleep, a server with its feeds off): readers then fall back to the stored close.
 * No row is written at that instant, so this job publishes the move, as a tick would. The quote that
 * ends the gap is a change already (`quoteValueChanged`: no fresh prior row).
 *
 * The fx day's end is announced here too, for every live pair: from it today's rate is the session's
 * last live one whatever its age (`closedFxDayLivePairRate`), which is another rate than the stored
 * close read since the quote expired.
 */

/** Expiries and fx day ends at or before this instant were announced (or predate the process). */
let handledUntilMs = Date.now();

/** Announces what stopped or started being today's live price since the last pass; returns how many inputs moved. */
export function runDueLiveQuoteExpiries(now: Date = new Date()): number {
  const nowMs = now.getTime();
  const due = liveQuoteExpiries().filter((e) => e.atMs > handledUntilMs && e.atMs <= nowMs);
  const tickers = due.filter((e) => e.kind === "equity").map((e) => e.symbol);
  const fxDayEnded = fxDayEndInstant(fxDayDueYmd(now)).getTime() > handledUntilMs;
  const fx = fxDayEnded ? liveFxPairs().map((p) => p.key) : due.filter((e) => e.kind === "fx").map((e) => e.symbol);
  if (tickers.length + fx.length > 0) publishLiveInputChange(now.toISOString(), { tickers, fx });
  handledUntilMs = nowMs;
  return tickers.length + fx.length;
}

/** The next expiry on file or today's fx day end; at most one full age ahead (a quote written meanwhile expires no sooner). */
export function nextLiveQuoteExpiryMs(nowMs: number): number {
  const fxDayEnd = fxDayEndInstant(chileWallClockAt(new Date(nowMs)).ymd).getTime();
  const ahead = [fxDayEnd, ...liveQuoteExpiries().map((e) => e.atMs)].filter((at) => at > nowMs);
  return Math.min(nowMs + liveQuotesMaxAgeMs(), ...ahead);
}

const expiryJob = new ScheduledJob({
  name: "live-quotes:expiry",
  // Not gated on the live quotes: a server whose feeds are off still holds rows that expire.
  enabled: () => true,
  next: nextLiveQuoteExpiryMs,
  run: async () => {
    runDueLiveQuoteExpiries();
    return "ok";
  },
});

export function startLiveQuoteExpiry(): void {
  handledUntilMs = Date.now();
  expiryJob.start();
}

/** Tests: expiries at or before `ms` count as announced. */
export function setLiveQuoteExpiriesHandledUntilForTest(ms: number): void {
  handledUntilMs = ms;
}
