import { dropKeyVariant, publishLiveInputChange } from "./cacheRegistry.js";
import { chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { deploymentProfile } from "./config.js";
import type { SessionMarket } from "./cacheDependencies.js";
import { londonWallClock } from "./londonSession.js";
import {
  isChileBusinessDay,
  isLondonTradingDay,
  isNyseTradingDay,
  nextChileBusinessDayYmd,
  nextLondonSessionYmd,
  nextNyseSessionYmd,
} from "./marketHolidays.js";
import { nyseWallClock } from "./nyseSession.js";
import { OFF_HOURS_KEY_SUFFIX, offHoursPricesEnabled, outsideOffHoursMode } from "./offHoursPrices.js";
import { ScheduledJob } from "./schedulerKernel.js";

/**
 * The regular sessions' edges (docs/off-hours-prices-plan.md Phase 4, docs/live-day-anchor-plan.md).
 *
 * **Opens** (NYSE 09:30 New York, London 08:00 London, Santiago 09:30 Chile, each on its market's
 * trading days): the market's live day anchor rolls, so an `anchors` move is published for it
 * (what read the anchor is dropped and open tabs refetch it) and the warmer rebuilds. On the demo
 * too: it shows stocks as well.
 *
 * **NYSE edges** (the open and 16:05 New York, the end of the close's grace,
 * `isNyseRegularSessionOpen`): the off-hours cache variant turns on or off. Its key (`|oh:1`,
 * `cacheKeyVariantSuffix`) is looked up only while the setting is on and the session is closed,
 * so at 09:30 its entries stop being read and at 16:05 they are read again — an entry built
 * before the open (a pre-market price) must not be the one read after the close. Both edges drop
 * the variant whatever the setting (a slow-lane copy is one too), and with the setting on publish
 * a `$mode` move, so every tab refetches what read the mode and the warmer rebuilds the
 * selected bundles. Never on the demo (it never reads the variant).
 */

export type SessionEdge = { market: SessionMarket; kind: "open" | "close"; atMs: number };

type MarketSpec = {
  market: SessionMarket;
  timeZone: string;
  /** The wall-clock edges of a trading day. */
  edges: readonly { kind: "open" | "close"; hour: number; minute: number }[];
  ymdAt: (now: Date) => string;
  isTradingDay: (ymd: string) => boolean;
  nextTradingDay: (ymd: string) => string | null;
};

const SPECS: readonly MarketSpec[] = [
  {
    market: "nyse",
    timeZone: "America/New_York",
    edges: [
      { kind: "open", hour: 9, minute: 30 },
      { kind: "close", hour: 16, minute: 5 },
    ],
    ymdAt: (now) => nyseWallClock(now).ymd,
    isTradingDay: isNyseTradingDay,
    nextTradingDay: nextNyseSessionYmd,
  },
  {
    market: "london",
    timeZone: "Europe/London",
    edges: [{ kind: "open", hour: 8, minute: 0 }],
    ymdAt: (now) => londonWallClock(now).ymd,
    isTradingDay: isLondonTradingDay,
    nextTradingDay: nextLondonSessionYmd,
  },
  {
    market: "santiago",
    timeZone: "America/Santiago",
    edges: [{ kind: "open", hour: 9, minute: 30 }],
    ymdAt: (now) => chileWallClockAt(now).ymd,
    isTradingDay: isChileBusinessDay,
    nextTradingDay: nextChileBusinessDayYmd,
  },
];

function nextEdgeOf(spec: MarketSpec, nowMs: number): SessionEdge {
  let ymd = spec.ymdAt(new Date(nowMs));
  if (!spec.isTradingDay(ymd)) {
    const next = spec.nextTradingDay(ymd);
    if (next == null) throw new Error(`no ${spec.market} session found after ${ymd}`);
    ymd = next;
  }
  for (let i = 0; i < 2; i += 1) {
    for (const e of spec.edges) {
      const atMs = dateAtTimeZoneWallClock(ymd, e.hour, e.minute, spec.timeZone).getTime();
      if (atMs > nowMs) return { market: spec.market, kind: e.kind, atMs };
    }
    const next = spec.nextTradingDay(ymd);
    if (next == null) throw new Error(`no ${spec.market} session found after ${ymd}`);
    ymd = next;
  }
  throw new Error(`no ${spec.market} session edge found after ${new Date(nowMs).toISOString()}`);
}

/** The earliest session edge of the three markets strictly after `nowMs`. */
export function nextSessionEdge(nowMs: number): SessionEdge {
  return SPECS.map((spec) => nextEdgeOf(spec, nowMs)).reduce((a, b) => (b.atMs < a.atMs ? b : a));
}

/** The next NYSE edge (09:30 or 16:05 New York on a NYSE trading day) strictly after `nowMs`. */
export function nextNyseSessionEdgeMs(nowMs: number): number {
  return nextEdgeOf(SPECS[0]!, nowMs).atMs;
}

/** The next regular open of `market` strictly after `nowMs`. */
export function nextMarketOpenMs(market: SessionMarket, nowMs: number): number {
  const spec = SPECS.find((s) => s.market === market);
  if (!spec) throw new Error(`unknown market ${market}`);
  const open = spec.edges.find((e) => e.kind === "open")!;
  return nextEdgeOf({ ...spec, edges: [open] }, nowMs).atMs;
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

/** Everything due at `edge`. */
export function runSessionEdge(edge: SessionEdge, now: Date = new Date()): { droppedOffHours: number } {
  let droppedOffHours = 0;
  if (edge.market === "nyse" && !deploymentProfile().demo) droppedOffHours = runOffHoursSessionEdge(now);
  if (edge.kind === "open") runDayAnchorRoll(edge.market, now);
  return { droppedOffHours };
}

/** Every edge of the three markets in `(fromMs, toMs]`, in time order. */
export function sessionEdgesBetween(fromMs: number, toMs: number): SessionEdge[] {
  const out: SessionEdge[] = [];
  for (const spec of SPECS) {
    for (let at = fromMs; ; ) {
      const edge = nextEdgeOf(spec, at);
      if (edge.atMs > toMs) break;
      out.push(edge);
      at = edge.atMs;
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** Edges at or before this instant were handled (or predate the process). */
let handledUntilMs = Date.now();

const sessionEdgeJob = new ScheduledJob({
  name: "market:session-edge",
  // Not gated on the cache warmer: reading a stale variant or anchor is a correctness matter.
  enabled: () => true,
  next: (nowMs) => nextSessionEdge(nowMs).atMs,
  run: async () => {
    const now = new Date();
    const due = sessionEdgesBetween(handledUntilMs, now.getTime());
    handledUntilMs = now.getTime();
    for (const edge of due) {
      const { droppedOffHours } = runSessionEdge(edge, now);
      if (droppedOffHours > 0) {
        console.log(`market:session-edge — dropped ${droppedOffHours} off-hours cache entr${droppedOffHours === 1 ? "y" : "ies"}`);
      }
    }
    return "ok";
  },
});

export function startMarketSessionEdges(): void {
  handledUntilMs = Date.now();
  sessionEdgeJob.start();
}
