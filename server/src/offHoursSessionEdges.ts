import { dropKeyVariant, publishLiveInputChange } from "./cacheRegistry.js";
import { dateAtTimeZoneWallClock } from "./chileDate.js";
import { deploymentProfile } from "./config.js";
import { isNyseTradingDay, nextNyseSessionYmd } from "./marketHolidays.js";
import { nyseWallClock } from "./nyseSession.js";
import { OFF_HOURS_KEY_SUFFIX, offHoursPricesEnabled, outsideOffHoursMode } from "./offHoursPrices.js";
import { ScheduledJob } from "./schedulerKernel.js";

/**
 * The NYSE regular session's edges, where the off-hours cache variant turns on or off
 * (docs/off-hours-prices-plan.md Phase 4). The variant's key (`|oh:1`, `cacheKeyVariantSuffix`)
 * is looked up only while the setting is on and the session is closed, so at 09:30 its entries
 * stop being read and at 16:05 they are read again — an entry built before the open (a
 * pre-market price) must not be the one read after the close. Both edges drop the variant
 * whatever the setting (a slow-lane copy is one too), and with the setting on publish a `$mode`
 * move, so every tab refetches what read the mode and the warmer rebuilds the selected bundles.
 */

/** The session edges in New York wall time: the open and the end of the close's grace (`isNyseRegularSessionOpen`). */
const EDGES: readonly { hour: number; minute: number }[] = [
  { hour: 9, minute: 30 },
  { hour: 16, minute: 5 },
];

/** The next session edge (09:30 or 16:05 New York on a NYSE trading day) strictly after `nowMs`. */
export function nextNyseSessionEdgeMs(nowMs: number): number {
  let ymd = nyseWallClock(new Date(nowMs)).ymd;
  if (!isNyseTradingDay(ymd)) {
    const next = nextNyseSessionYmd(ymd);
    if (next == null) throw new Error(`no NYSE session found after ${ymd}`);
    ymd = next;
  }
  for (let i = 0; i < 2; i += 1) {
    for (const e of EDGES) {
      const at = dateAtTimeZoneWallClock(ymd, e.hour, e.minute, "America/New_York").getTime();
      if (at > nowMs) return at;
    }
    const next = nextNyseSessionYmd(ymd);
    if (next == null) throw new Error(`no NYSE session found after ${ymd}`);
    ymd = next;
  }
  throw new Error(`no NYSE session edge found after ${new Date(nowMs).toISOString()}`);
}

let onSelectedVariantChanged: (() => void) | null = null;

/** The warmer's rebuild of the selected bundles at an edge while the setting is on. */
export function setOffHoursSessionEdgeListener(listener: (() => void) | null): void {
  onSelectedVariantChanged = listener;
}

/** One edge: drop the variant; with the setting on, announce the mode move and rewarm. */
export function runOffHoursSessionEdge(now: Date = new Date()): number {
  return outsideOffHoursMode(() => {
    const dropped = dropKeyVariant(OFF_HOURS_KEY_SUFFIX);
    if (offHoursPricesEnabled()) {
      publishLiveInputChange(now.toISOString(), { mode: true });
      onSelectedVariantChanged?.();
    }
    return dropped;
  });
}

const sessionEdgeJob = new ScheduledJob({
  name: "off-hours:session-edge",
  // Not gated on the cache warmer: reading a stale variant is a correctness matter. The demo
  // never reads the variant (the setting is off there).
  enabled: () => !deploymentProfile().demo,
  next: nextNyseSessionEdgeMs,
  run: async () => {
    const dropped = runOffHoursSessionEdge();
    if (dropped > 0) console.log(`off-hours:session-edge — dropped ${dropped} off-hours cache entr${dropped === 1 ? "y" : "ies"}`);
    return "ok";
  },
});

export function startOffHoursSessionEdges(): void {
  sessionEdgeJob.start();
}
