/**
 * When the live prices the app shows last moved, and what moved, for the client to refetch on
 * (2026-10-27; what moved since 2026-11-04). Data writes are announced here too (2026-11-30): the
 * change log's application publishes a `data` move (`dropForChanges` in `cacheRegistry.ts`), so an
 * import written by the ingest service or a script reaches open tabs within one poll.
 *
 * The client polls `GET /api/live-quotes/stamp?since=<the stamp it last saw>` and, when the stamp
 * changed, refetches only the queries whose response read a price that moved since then (each
 * response names the live inputs it read, `X-Live-Inputs`, `liveInputsHeader.ts`).
 *
 * A change is published at once: the responses it drops are rebuilt by the first request that
 * needs them, on top of the cached history (the warmer no longer rebuilds on a price change).
 *
 * Moves are kept in a bounded log. A `since` the log cannot answer — older than its oldest entry
 * once it has dropped some, or from before this process started — reads as "everything moved".
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { sortFxPairKeys, type SessionMarket } from "nw-tracker-contracts";
import { listSessionMarketIds } from "./marketSession.js";

export type LiveQuoteMoveSet = {
  /** Unknown or everything (a fresh process, a truncated log, the day's `fx_daily` close). */
  all: boolean;
  tickers: string[];
  /** Pair keys of the live rates that moved (`USD_CLP`, `EUR_USD`), the dollar first. */
  fx: string[];
  /** The dashboard's sync dimming changed (`syncDimmingWatch.ts`). */
  dimming: boolean;
  /** The database took a logged write (`cacheRegistry.ts` applied the change log). */
  data: boolean;
  /** The off-hours setting switched (`PUT /api/settings/off-hours-prices`). */
  mode: boolean;
  /** Markets whose live day anchor rolled (a regular open). */
  anchors: SessionMarket[];
};

export type LiveQuoteMove = {
  tickers?: readonly string[];
  fx?: readonly string[];
  dimming?: boolean;
  all?: boolean;
  data?: boolean;
  mode?: boolean;
  anchors?: readonly SessionMarket[];
};

type LogEntry = { at: string; move: LiveQuoteMove };

const MAX_LOG_ENTRIES = 500;

let log: LogEntry[] = [];
/** Moves at or before this instant are not in the log: process start, then the last dropped entry. */
let knownSince = new Date().toISOString();
let publishedAt: string | null = null;

/**
 * A write moved live prices at `at` (ISO): log what moved and publish the stamp. A move dated at
 * or before the published stamp (a poll logs the instant its fetch started, and a data write may
 * have been published meanwhile) is logged just after it: a client that already saw the stamp
 * asks for moves strictly after it, and would never see this one.
 */
export function noteLiveQuotesChanged(requestedAt: string, move: LiveQuoteMove): void {
  const at =
    publishedAt != null && requestedAt <= publishedAt
      ? new Date(Date.parse(publishedAt) + 1).toISOString()
      : requestedAt;
  log.push({ at, move });
  if (log.length > MAX_LOG_ENTRIES) {
    const dropped = log.splice(0, log.length - MAX_LOG_ENTRIES);
    knownSince = dropped[dropped.length - 1]!.at;
  }
  publishedAt = at;
}

export function liveQuotesStamp(): string | null {
  return publishedAt;
}

/** What moved after `since` (a stamp the client saw), or null when nothing did. */
export function liveQuoteMovesSince(since: string | null | undefined): LiveQuoteMoveSet | null {
  if (since == null || since === "" || since < knownSince) {
    return publishedAt == null ? null : { all: true, tickers: [], fx: [], dimming: false, data: true, mode: true, anchors: listSessionMarketIds() };
  }
  const tickers = new Set<string>();
  const fx = new Set<string>();
  const set: LiveQuoteMoveSet = { all: false, tickers: [], fx: [], dimming: false, data: false, mode: false, anchors: [] };
  const anchors = new Set<SessionMarket>();
  let any = false;
  for (const { at, move } of log) {
    if (at <= since) continue;
    any = true;
    if (move.all) set.all = true;
    for (const p of move.fx ?? []) fx.add(p);
    if (move.dimming) set.dimming = true;
    if (move.data) set.data = true;
    if (move.mode) set.mode = true;
    for (const m of move.anchors ?? []) anchors.add(m);
    for (const t of move.tickers ?? []) tickers.add(t.toUpperCase());
  }
  if (!any) return null;
  set.tickers = [...tickers].sort();
  set.fx = sortFxPairKeys(fx);
  set.anchors = [...anchors].sort();
  return set;
}

/**
 * A person's API write (`requestKind` "api-write"): the request itself and the change-log
 * application after it answers run inside {@link runAsOwnWrite}. {@link noteDataWritten} does not
 * announce what it applies there, since the client that wrote already refetches what it touched
 * (its mutation's `resources`); announcing it would make every open query refetch after each
 * edit. Writes by the ingest service, a script or another connection are announced.
 */
const ownWrite = new AsyncLocalStorage<true>();

export function runAsOwnWrite<T>(fn: () => T): T {
  return ownWrite.run(true, fn);
}

/** The change log was applied (`dropForChanges`): announce it as a data move, unless it is a person's own write. */
export function noteDataWritten(): void {
  if (ownWrite.getStore() === true) return;
  noteLiveQuotesChanged(new Date().toISOString(), { data: true });
}

/** Tests only. */
export function resetLiveQuotesStampForTest(startedAt: string): void {
  log = [];
  knownSince = startedAt;
  publishedAt = null;
}
