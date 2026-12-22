import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { dropKeyVariant, publishLiveInputChange } from "./cacheRegistry.js";
import { deploymentProfile } from "./config.js";
import type { SessionMarket } from "./cacheDependencies.js";
import { OFF_HOURS_KEY_SUFFIX, offHoursPricesEnabled, outsideOffHoursMode } from "./offHoursPrices.js";
import { listPricedSessionMarketIds, registeredTickersOfMarket } from "./marketSymbols.js";
import { ScheduledJob } from "./schedulerKernel.js";
import {
  NYSE,
  isMarketTradingDay,
  marketLocalInstant,
  marketSessionTimes,
  marketWallClock,
  nextMarketSessionYmd,
  requireMarket,
  type MarketId,
} from "./marketSession.js";

/**
 * The regular sessions' edges (docs/off-hours-prices-plan.md Phase 4, docs/history/live-day-anchor-plan.md).
 *
 * **Opens** (each market's open on its trading days, `marketSession.ts`: NYSE 09:30 New York,
 * London 08:00 London, Santiago 09:30 Chile): the market's live day anchor rolls, so an `anchors` move is published for it
 * (what read the anchor is dropped and open tabs refetch it) and the warmer rebuilds. On the demo
 * too: it shows stocks as well.
 *
 * **Every edge moves its market's prices.** Which stored row is a ticker's price today is decided by
 * the market's phase (`stockTodayPrice`: the live quote in session, the held print in a break and
 * after the close, else the bar), and the hold ends at the market's own midnight, when the phase
 * turns from `after_close` to `before_open`. No row is written at those instants, so each one (the
 * open, a lunch break's two ends, the close's grace, midnight) publishes a move of the market's tickers, as a tick
 * would. Without it a cached account row kept the price of the phase it was built in beside a
 * headline built in the next one (2026-12-22, the value map refused the brokerage card twice: at
 * Santiago's close with the day's bar on file, and at New York's midnight with no bar).
 *
 * **NYSE edges** (the open and 16:05 New York, the end of the close's grace,
 * `isMarketSessionOpen(NYSE)`; every market whose `off_hours_quotes` is set): the off-hours cache variant turns on or off. Its key (`|oh:1`,
 * `cacheKeyVariantSuffix`) is looked up only while the setting is on and the session is closed,
 * so at 09:30 its entries stop being read and at 16:05 they are read again — an entry built
 * before the open (a pre-market price) must not be the one read after the close. Both edges drop
 * the variant whatever the setting (a slow-lane copy is one too), and with the setting on publish
 * a `$mode` move, so every tab refetches what read the mode and the warmer rebuilds the
 * selected bundles. Never on the demo (it never reads the variant).
 */

export type SessionEdge = {
  market: SessionMarket;
  /** `close`: the end of the close's grace; `day_end`: the market's midnight after a trading day. */
  kind: "open" | "break_start" | "break_end" | "close" | "day_end";
  atMs: number;
};

/**
 * The edges of `market`'s trading day `ymd`, in time order: every instant its phase (`marketPhase`)
 * changes, but for the midnight from a closed day into a trading day, where no price moves (both
 * read the last session's).
 */
function edgesOfDay(market: MarketId, ymd: string): SessionEdge[] {
  const times = marketSessionTimes(market, ymd);
  if (times == null) return [];
  const at = (kind: SessionEdge["kind"], day: string, minutes: number): SessionEdge => ({
    market,
    kind,
    atMs: marketLocalInstant(market, day, minutes).getTime(),
  });
  return [
    at("open", ymd, times.open),
    ...(times.breakStart != null && times.breakEnd != null
      ? [at("break_start", ymd, times.breakStart), at("break_end", ymd, times.breakEnd)]
      : []),
    at("close", ymd, times.close + requireMarket(market).close_grace_minutes),
    at("day_end", addDaysIso(ymd, 1), 0),
  ];
}

function nextEdgeOf(market: MarketId, nowMs: number, kinds: ReadonlySet<SessionEdge["kind"]> = ALL_KINDS): SessionEdge {
  let ymd = marketWallClock(market, new Date(nowMs)).ymd;
  if (!isMarketTradingDay(market, ymd)) {
    const next = nextMarketSessionYmd(market, ymd);
    if (next == null) throw new Error(`no ${market} session found after ${ymd}`);
    ymd = next;
  }
  for (let i = 0; i < 2; i += 1) {
    for (const e of edgesOfDay(market, ymd)) {
      if (kinds.has(e.kind) && e.atMs > nowMs) return e;
    }
    const next = nextMarketSessionYmd(market, ymd);
    if (next == null) throw new Error(`no ${market} session found after ${ymd}`);
    ymd = next;
  }
  throw new Error(`no ${market} session edge found after ${new Date(nowMs).toISOString()}`);
}

const ALL_KINDS: ReadonlySet<SessionEdge["kind"]> = new Set(["open", "break_start", "break_end", "close", "day_end"]);
const OPEN_AND_CLOSE: ReadonlySet<SessionEdge["kind"]> = new Set(["open", "close"]);
const OPEN_ONLY: ReadonlySet<SessionEdge["kind"]> = new Set(["open"]);

/** The earliest session edge of every market with a calendar strictly after `nowMs`. */
export function nextSessionEdge(nowMs: number): SessionEdge {
  return listPricedSessionMarketIds()
    .map((m) => nextEdgeOf(m, nowMs))
    .reduce((a, b) => (b.atMs < a.atMs ? b : a));
}

/** The next NYSE edge (09:30 or 16:05 New York on a NYSE trading day) strictly after `nowMs`. */
export function nextNyseSessionEdgeMs(nowMs: number): number {
  return nextEdgeOf(NYSE, nowMs, OPEN_AND_CLOSE).atMs;
}

/** The next regular open of `market` strictly after `nowMs`. */
export function nextMarketOpenMs(market: SessionMarket, nowMs: number): number {
  return nextEdgeOf(market, nowMs, OPEN_ONLY).atMs;
}

let onSessionEdge: (() => void) | null = null;

/** The warmer's rebuild at an edge that moved what it selects (an anchor roll, or the off-hours mode while the setting is on). */
export function setSessionEdgeListener(listener: (() => void) | null): void {
  onSessionEdge = listener;
}

/** One NYSE edge: drop the off-hours variant; with the setting on, announce the mode move and rewarm. */
export function runOffHoursSessionEdge(now: Date = new Date()): number {
  return outsideOffHoursMode(() => {
    const dropped = dropKeyVariant(OFF_HOURS_KEY_SUFFIX);
    if (offHoursPricesEnabled()) {
      publishLiveInputChange(now.toISOString(), { mode: true });
      onSessionEdge?.();
    }
    return dropped;
  });
}

/** One market's open: its live day anchor rolled; drop what read it and rewarm. */
export function runDayAnchorRoll(market: SessionMarket, now: Date = new Date()): void {
  publishLiveInputChange(now.toISOString(), { anchors: [market] });
  onSessionEdge?.();
}

/** One market's phase changed: today's price of its tickers may come from another stored row now. */
function publishPhaseChange(market: SessionMarket, now: Date): void {
  publishLiveInputChange(now.toISOString(), { tickers: registeredTickersOfMarket(market), fx: [] });
}

/** Everything due at `edge`. */
export function runSessionEdge(edge: SessionEdge, now: Date = new Date()): { droppedOffHours: number } {
  let droppedOffHours = 0;
  publishPhaseChange(edge.market, now);
  const variantTurns = OPEN_AND_CLOSE.has(edge.kind) && requireMarket(edge.market).off_hours_quotes === 1;
  if (variantTurns && !deploymentProfile().demo) droppedOffHours = runOffHoursSessionEdge(now);
  if (edge.kind === "open") runDayAnchorRoll(edge.market, now);
  return { droppedOffHours };
}

/** Every edge of every market with a calendar in `(fromMs, toMs]`, in time order. */
export function sessionEdgesBetween(fromMs: number, toMs: number): SessionEdge[] {
  const out: SessionEdge[] = [];
  for (const market of listPricedSessionMarketIds()) {
    for (let at = fromMs; ; ) {
      const edge = nextEdgeOf(market, at);
      if (edge.atMs > toMs) break;
      out.push(edge);
      at = edge.atMs;
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** Edges at or before this instant were handled (or predate the process). */
let handledUntilMs = Date.now();

/**
 * Runs every edge due since the last handled one, in time order. The mark advances past an edge
 * only once it ran: an edge that throws stops the pass, and it (with any edge at the same instant,
 * which may run twice — an edge is idempotent) runs again on the next pass.
 */
export function runDueSessionEdges(
  now: Date = new Date(),
  runEdge: (edge: SessionEdge, now: Date) => { droppedOffHours: number } = runSessionEdge
): number {
  const due = sessionEdgesBetween(handledUntilMs, now.getTime());
  let ran = 0;
  for (const edge of due) {
    try {
      const { droppedOffHours } = runEdge(edge, now);
      if (droppedOffHours > 0) {
        console.log(`market:session-edge — dropped ${droppedOffHours} off-hours cache entr${droppedOffHours === 1 ? "y" : "ies"}`);
      }
    } catch (e) {
      // `sessionEdgesBetween` reads `(from, to]`: just before the edge keeps it (and its same-instant siblings) due.
      handledUntilMs = edge.atMs - 1;
      throw e;
    }
    ran += 1;
  }
  handledUntilMs = now.getTime();
  return ran;
}

/** Tests: edges at or before `ms` count as handled. */
export function setSessionEdgesHandledUntilForTest(ms: number): void {
  handledUntilMs = ms;
}

/** A thrown edge is tried again after these delays, then at the next edge. */
const SESSION_EDGE_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

const sessionEdgeJob = new ScheduledJob({
  name: "market:session-edge",
  // Not gated on the cache warmer: reading a stale variant or anchor is a correctness matter.
  enabled: () => true,
  next: (nowMs) => nextSessionEdge(nowMs).atMs,
  run: async () => {
    runDueSessionEdges();
    return "ok";
  },
  retry: { delaysMs: SESSION_EDGE_RETRY_DELAYS_MS, when: "always", retryThrown: true },
});

export function startMarketSessionEdges(): void {
  handledUntilMs = Date.now();
  sessionEdgeJob.start();
}
