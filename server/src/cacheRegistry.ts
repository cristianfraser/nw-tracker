import { markJsonResponseCacheable } from "./jsonResponse.js";
import { noteAggregationCacheLookup } from "./requestCacheStats.js";
import {
  cacheDepNodeAffected,
  cacheDepNodeLiveInputs,
  cacheKeyVariantSuffix,
  runInCacheKeyVariant,
  cacheDepNodeReadsLiveInput,
  linkCacheDepNode,
  newCacheDepNode,
  runInCacheDepNode,
  type CacheDepNode,
  type LiveQuoteMoves,
  type SessionMarket,
} from "./cacheDependencies.js";
import {
  CACHE_FAMILIES,
  EXPENSE_METADATA_TABLES,
  familyReadsTable,
  HISTORY_TIER_PREFIX,
  type CacheFamily,
  type CacheFamilyName,
} from "./cacheFamilies.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { db, dbInTransaction, dbOutermostTransactionId } from "./db.js";
import { noteDataWritten, noteLiveQuotesChanged } from "./liveQuotesStamp.js";
import { applyChangeLog, endTransactionChanges, rewindAfterSavepointRollback, type ChangeLogSummary } from "./markInputChanges.js";
import { clearMarkSeries } from "./markSeriesStore.js";

/**
 * The cache registry (docs/untangle-plan.md F2): one store for every cached aggregation and API
 * payload, each key belonging to a family declared in `cacheFamilies.ts`, and one walk over that
 * table for every invalidation. It imports no domain module: domain modules build their keys from
 * `cacheFamilies.ts` and call {@link getAggregationCached}.
 *
 * The write signal is the change log (`markInputChanges.ts`): triggers in whichever connection
 * wrote name the table, and for a mark input the account and the date. The log is applied before
 * any cached read (when this connection wrote, or `data_version` says another one did), after
 * every API write (`index.ts`) and by the warmer's minute poll; each applied change drops the
 * families that read what changed and notifies the warmer. Market writers of this process add
 * their own notices ({@link invalidateMarketDataAggregations}), and the live-quote poll publishes
 * its moves through {@link publishLiveInputChange}.
 */

type Entry = {
  value: unknown;
  family: CacheFamilyName;
  /** The account an account-scoped family's key names. */
  accountId: number | null;
  /** The live inputs the build read (none for an untracked family). */
  node: CacheDepNode | null;
  /** Built inside a transaction: it may hold rows a rollback takes back (dropped when it ends). */
  builtInTransaction: boolean;
};

const cache = new Map<string, Entry>();

const FAMILIES_LONGEST_PREFIX_FIRST = (Object.entries(CACHE_FAMILIES) as [CacheFamilyName, CacheFamily][]).sort(
  (a, b) => b[1].prefix.length - a[1].prefix.length
);

function familyOfKey(key: string): [CacheFamilyName, CacheFamily] {
  for (const entry of FAMILIES_LONGEST_PREFIX_FIRST) if (key.startsWith(entry[1].prefix)) return entry;
  throw new Error(`cache: key ${key} belongs to no registered family (cacheFamilies.ts)`);
}

function accountIdOfKey(key: string, family: CacheFamily): number | null {
  if (!family.accountScoped) return null;
  const m = /^(\d+)(?:\||$)/.exec(key.slice(family.prefix.length));
  if (!m) throw new Error(`cache: account-scoped key ${key} names no account after ${family.prefix}`);
  return Number(m[1]);
}

/**
 * Chile calendar day the cached entries were built for. Aggregations bake in "today" (live
 * current-month perf row, appended today chart point, current-month cierre), so a long-running
 * process drops them at calendar rollover.
 */
let cacheDayYmd: string | null = null;

// Prepared once: every cached read checks it, and `db.pragma()` prepares a statement per call.
let dataVersionStmt: import("better-sqlite3").Statement<[], number> | null = null;

/**
 * SQLite `PRAGMA data_version` increments when *another connection* commits a write (a CLI import
 * running in its own process): the cross-process signal that the change log has rows to apply.
 */
function currentDbDataVersion(): number {
  dataVersionStmt ??= db.prepare<[], number>("PRAGMA data_version").pluck();
  return dataVersionStmt.get()!;
}

/**
 * The freshness check costs a statement or two, and one rebuild looks things up thousands of
 * times. Within one synchronous stretch (until the next microtask) it runs once, again only after
 * this connection wrote. Another connection's commit inside that stretch is seen at the next one,
 * as it would be had it landed a moment later.
 */
let checkedInStretch = false;
let checkedAtWriteCount = -1;
let appliedAtWriteCount = -1;
let appliedAtDataVersion: number | null = null;

/**
 * Bumped whenever the database may hold something a memo did not see (an applied change, a day
 * rollover, a full clear): `dbStateMemo.ts` clears its memos when it changes.
 */
let epoch = 0;

export function cacheEpoch(): number {
  return epoch;
}

/**
 * Bumped by every drop (an applied change, a market-data notice, a live tick, a declared input,
 * a transaction's end, the day rollover, a full clear), whether or not it found an entry: a build
 * that spans yields ({@link warmAggregationInPieces}) is stored only when it did not move.
 */
let invalidations = 0;

/** The transaction a lookup happened inside (`dbOutermostTransactionId`), until it is seen to have ended. */
let transactionSeen: number | null = null;

/**
 * A transaction that cached lookups saw has ended: drop what was built inside it (it may hold rows a
 * rollback took back) and replay the mark trims its rows caused (`endTransactionChanges`). A lookup
 * inside another transaction sees it too: the next document may begin before anything is read
 * outside, and a rolled-back one's change-log ids are the next one's.
 */
function noteTransactionState(): void {
  if (mutedSavepoints > 0) return;
  const open = dbInTransaction() ? dbOutermostTransactionId() : null;
  if (transactionSeen != null && transactionSeen !== open) {
    endTransactionChanges();
    dropWhere((entry) => entry.builtInTransaction);
    // The log is read again also when nothing was written since the last lookup.
    appliedAtWriteCount = -1;
    checkedAtWriteCount = -1;
  }
  transactionSeen = open;
}

/**
 * Inside {@link withChangeLogMuted}: a savepoint whose writes are either rolled back or kept whole,
 * and leave what is read inside it valid either way (`rederivation.ts`).
 */
let mutedSavepoints = 0;
let mutedOuterTransaction = false;

/**
 * Run `fn` without applying the change log or treating its savepoint as a transaction: the caller
 * guarantees that what is read inside it is what the database holds after it, whether the
 * savepoint is rolled back (nothing changed) or released (its rows are applied by the next lookup).
 */
export function withChangeLogMuted<T>(fn: () => T): T {
  if (mutedSavepoints === 0) mutedOuterTransaction = dbInTransaction();
  mutedSavepoints += 1;
  try {
    return fn();
  } finally {
    mutedSavepoints -= 1;
  }
}

/**
 * A savepoint whose writes were read inside it (not muted) was just rolled back, its transaction
 * still open. What was built inside it may hold rows the rollback took back, and the change-log rows
 * it applied are gone, their ids handed out again: drop what was built in the transaction, replay
 * its trims and read the log again from the rows that remain (`rewindAfterSavepointRollback`).
 */
export function noteSavepointRolledBack(): void {
  if (!dbInTransaction()) throw new Error("cache: a savepoint rollback noted outside a transaction");
  rewindAfterSavepointRollback();
  dropWhere((entry) => entry.builtInTransaction);
  appliedAtWriteCount = -1;
  checkedAtWriteCount = -1;
}

function lookupInTransaction(): boolean {
  return mutedSavepoints > 0 ? mutedOuterTransaction : dbInTransaction();
}

/** Drop what the day rollover and any change the log reports have made stale; run before every cached read. */
export function ensureCacheFresh(): void {
  noteTransactionState();
  const today = chileCalendarTodayYmd();
  const writeCount = dbWriteCount();
  if (checkedInStretch && writeCount === checkedAtWriteCount && cacheDayYmd === today) return;
  if (!checkedInStretch) {
    checkedInStretch = true;
    queueMicrotask(() => {
      checkedInStretch = false;
    });
  }
  checkedAtWriteCount = -1;
  if (cacheDayYmd !== today) {
    dropForDayRollover(cacheDayYmd);
    cacheDayYmd = today;
  }
  const dataVersion = currentDbDataVersion();
  if (mutedSavepoints === 0 && (writeCount !== appliedAtWriteCount || dataVersion !== appliedAtDataVersion)) {
    const summary = applyChangeLog(today);
    appliedAtWriteCount = dbWriteCount();
    appliedAtDataVersion = dataVersion;
    if (summary) dropForChanges(summary);
  }
  checkedAtWriteCount = dbWriteCount();
}

function dropAllButMarkSeries(): void {
  invalidations += 1;
  cache.clear();
  liveTier.maps.clear();
  declaredInputs.clear();
  epoch += 1;
}

/**
 * The Chile day changed: everything that bakes in «today» goes. Nothing dated before the day that
 * just ended changed with it, so a history memo with a trim rule keeps its entries, trimmed from
 * that day (it was «today» while they were built: nothing of it may be in them, and a rule that
 * bakes in the build day drops from it). The first rollover of a process has no ended day and
 * nothing cached.
 */
function dropForDayRollover(endedDay: string | null): void {
  if (endedDay == null) return dropAllButMarkSeries();
  invalidations += 1;
  for (const [key, entry] of cache) {
    const policy = entry.family === "history" ? historyTierPolicies.get(key) : undefined;
    if (!policy) cache.delete(key);
    else policy.trim(entry.value as Map<unknown, unknown>, endedDay, "rollover");
  }
  liveTier.maps.clear();
  declaredInputs.clear();
  epoch += 1;
}

/**
 * How a history memo answers a change (`historyTierMemo`'s second argument). A memo with no
 * policy is dropped whole by every change, which is always right.
 *
 * `trim(map, from, why)` removes every entry that evidence dated `from` or later can change and
 * keeps the rest. `from` is an ISO day (`0000-01-01` = the whole history): for `"change"` the
 * earliest day the applied change-log rows reach, their tables' reach rules applied
 * (`markInputChanges.ts`); for `"rollover"` the Chile day that just ended. A rule must be right
 * for both: an entry is kept only when nothing dated `from` or later is in it.
 *
 * `readsUndatedState`: the value also depends on something no dated row holds (sync state, a
 * setting): it is dropped whole by a market-data notice, which covers what no table holds.
 */
export type HistoryTierPolicy<K, V> = {
  trim: (map: Map<K, V>, from: string, why: "change" | "rollover") => void;
  readsUndatedState?: boolean;
};

const historyTierPolicies = new Map<string, HistoryTierPolicy<unknown, unknown>>();

/**
 * The rule of a memo whose every entry is one day's figure, computed from evidence dated on or
 * before that day: an entry goes when its day is `from` or later. `widenDays` drops that many
 * earlier days too, for a figure that can read evidence dated after its own day (a card's dollar
 * lines valued at a later pay-by rate).
 */
export function historyTrimByDay<K, V>(dayOf: (key: K, value: V) => string, widenDays = 0): HistoryTierPolicy<K, V> {
  return {
    trim(map, from) {
      const cutoff = widenDays > 0 && from > "0001-01-01" ? isoDayMinus(from, widenDays) : from;
      for (const [key, value] of map) if (dayOf(key, value) >= cutoff) map.delete(key);
    },
  };
}

function isoDayMinus(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/** Trim the history memos that have a rule from `from`; drop the others. */
function trimHistoryTier(from: string): void {
  for (const [key, entry] of cache) {
    if (entry.family !== "history") continue;
    const policy = historyTierPolicies.get(key);
    if (!policy) cache.delete(key);
    else policy.trim(entry.value as Map<unknown, unknown>, from, "change");
  }
}

/** Drop the entries `drop` names; returns how many went, per family. */
function dropWhere(drop: (entry: Entry, family: CacheFamily, key: string) => boolean): Map<CacheFamilyName, number> {
  invalidations += 1;
  const dropped = new Map<CacheFamilyName, number>();
  for (const [key, entry] of cache) {
    if (drop(entry, CACHE_FAMILIES[entry.family]!, key)) {
      cache.delete(key);
      dropped.set(entry.family, (dropped.get(entry.family) ?? 0) + 1);
    }
  }
  return dropped;
}

/** What the change log reported: drop the families that read it, then tell the warmer. */
function dropForChanges(s: ChangeLogSummary): void {
  liveTier.maps.clear();
  epoch += 1;
  const accounts = new Set(s.markAccountIds);
  let writesValuation = false;
  for (const t of s.writtenTables) if (!EXPENSE_METADATA_TABLES.has(t)) writesValuation = true;
  // Dated mark rows alone: the history tier is trimmed from the earliest day they reach. A write
  // row of a valuation table names no date, so it still drops the tier whole.
  const trimHistory = !writesValuation && s.markFrom != null;
  if (trimHistory) trimHistoryTier(s.markFrom!);
  const hasMarks = s.marksAll || accounts.size > 0;
  // How far the changes reach a family: every entry, the named accounts' (a mark row naming
  // accounts), or none — a family that reads none of the written or marked tables (a write row of
  // an expense table for a `valuation` family; a market table outside a family's `marketReads`).
  const reach = new Map<CacheFamilyName, "all" | "accounts" | "none">();
  const reachOf = (name: CacheFamilyName, family: CacheFamily) => {
    const known = reach.get(name);
    if (known) return known;
    let written = false;
    for (const t of s.writtenTables) {
      if ((family.reads === "any" || !EXPENSE_METADATA_TABLES.has(t)) && familyReadsTable(family, t)) written = true;
    }
    const marked = hasMarks && (s.markSources == null || [...s.markSources].some((t) => familyReadsTable(family, t)));
    const r = written || (marked && s.marksAll) ? "all" : marked ? "accounts" : "none";
    reach.set(name, r);
    return r;
  };
  const dropped = dropWhere((entry, family) => {
    if (trimHistory && entry.family === "history") return false;
    const r = reachOf(entry.family, family);
    if (r !== "accounts") return r === "all";
    return !family.accountScoped || accounts.has(entry.accountId!);
  });
  // Open tabs refetch on it (the client's stamp poll): the write may come from another connection
  // (the ingest service, a script), which no request of theirs would tell them about. A person's
  // own API write is not announced: their client refetches what it touched (`runAsOwnWrite`).
  noteDataWritten();
  invalidationListener?.(undefined, {
    cause: "change_log",
    writtenTables: [...s.writtenTables].sort(),
    markTables: s.markSources == null ? null : [...s.markSources].sort(),
    markAccounts: s.marksAll ? "all" : s.markAccountIds.length,
    historyTrimmedFrom: trimHistory ? s.markFrom : null,
    dropped,
  });
}

/**
 * Notified after every invalidation that drops what a rebuild should restore (an applied change,
 * a market-data notice, a full clear). The dashboard cache warmer registers here (from its start,
 * at boot) to schedule a debounced background rebuild; `scope` is set for market-data notices
 * (`"live_tail"` = a live-quote poll moved a price).
 */
let invalidationListener: AggregationInvalidationListener | null = null;

/**
 * What an applied change dropped, for the warmer's log: the tables the log named, how far its
 * mark rows reached (every account, or how many), the day the history tier was trimmed from
 * (null: dropped whole or untouched) and the entries dropped per family.
 */
export type CacheDropReport = {
  cause: "change_log" | "market_historical";
  writtenTables: string[];
  /** Null when the log missed a stretch (anything may have changed). */
  markTables: string[] | null;
  markAccounts: "all" | number;
  historyTrimmedFrom: string | null;
  dropped: ReadonlyMap<CacheFamilyName, number>;
};

export type AggregationInvalidationListener = (scope?: MarketDataInvalidationScope, report?: CacheDropReport) => void;

export function setAggregationInvalidationListener(listener: AggregationInvalidationListener | null): void {
  invalidationListener = listener;
}

/** Drop everything cached, the per-account mark series included (a full rebuild follows). */
export function clearAggregationCache(): void {
  dropAllButMarkSeries();
  clearMarkSeries();
  invalidationListener?.();
}

/**
 * The cached value under `key`, built by `build` on a miss. The key's family decides the rest:
 * inside a transaction a `bypassInTransaction` family builds without caching; the build runs in
 * its own dependency node (the live inputs it reads, `cacheDependencies.ts`) unless the family is
 * untracked; a `response` family's value is marked for one-time serialization; a promise that
 * rejects evicts its own entry, so the next lookup retries instead of replaying the error. A
 * build that throws caches nothing.
 */
export function getAggregationCached<T>(baseKey: string, build: () => T): T {
  const [name, family] = familyOfKey(baseKey);
  if (family.bypassInTransaction && lookupInTransaction()) return build();
  // An entry a live tick can reach may read a NYSE today price, which the off-hours setting
  // changes while the regular session is closed: each mode its own entry (`cacheKeyVariantSuffix`).
  const suffix = family.liveTick === "affected" ? cacheKeyVariantSuffix() : null;
  const key = suffix == null ? baseKey : baseKey + suffix;
  ensureCacheFresh();
  const hit = cache.get(key);
  if (hit) {
    noteAggregationCacheLookup(true);
    if (hit.node) linkCacheDepNode(hit.node);
    return hit.value as T;
  }
  noteAggregationCacheLookup(false);
  const node = family.untracked ? null : newCacheDepNode();
  // The build reads the variant its key names (`runInCacheKeyVariant`), even across a session edge.
  const pinned = suffix == null ? build : () => runInCacheKeyVariant(suffix, build);
  let value: unknown = node ? runInCacheDepNode(node, pinned) : pinned();
  if (value instanceof Promise) {
    const promise = family.response ? value.then(markJsonResponseCacheable) : value;
    promise.then(undefined, () => {
      if (cache.get(key)?.value === promise) cache.delete(key);
    });
    value = promise;
  } else if (family.response) {
    value = markJsonResponseCacheable(value);
  }
  cache.set(key, {
    value,
    family: name,
    accountId: accountIdOfKey(key, family),
    node,
    builtInTransaction: lookupInTransaction(),
  });
  if (node) linkCacheDepNode(node);
  return value as T;
}

/**
 * The value cached under `baseKey` (its variant key, as {@link getAggregationCached} would look it
 * up), or undefined when none is: never builds. The cache canary (`cacheCanary.ts`) reads what the
 * warm left, so a miss must stay a miss.
 */
export function peekAggregationCached(baseKey: string): unknown {
  const [, family] = familyOfKey(baseKey);
  const suffix = family.liveTick === "affected" ? cacheKeyVariantSuffix() : null;
  ensureCacheFresh();
  return cache.get(suffix == null ? baseKey : baseKey + suffix)?.value;
}

/** How many builds in pieces a warmer tries before building in one go ({@link warmAggregationInPieces}). */
export const WARM_IN_PIECES_ATTEMPTS = 3;

/**
 * Build `key`'s value with yields between its pieces (the cache warmer: `build` awaits between
 * synchronous pieces, so requests and health checks run in the gaps), and store it only if nothing
 * was dropped meanwhile. Nothing is cached while it builds: a lookup of `key` in a gap builds its
 * own value synchronously (and stores it), which this build then leaves in place. A drop in a gap
 * (an applied change, a market notice, a live tick, a declared input, the day rollover) may have
 * made a piece built before it stale, so the value is thrown away and `false` returned (the
 * caller tries again, or lets its ordinary lookup build it in one go). `refresh` runs before the check, for inputs
 * the reader declares itself (`dropFamiliesWhenInputChanged`). Never inside a transaction.
 *
 * The value must be what the ordinary lookup's build returns (a plain value, not a promise).
 * Returns whether `key` is cached afterwards by this call or an earlier one.
 */
export async function warmAggregationInPieces<T>(
  baseKey: string,
  build: () => Promise<T>,
  refresh?: () => void
): Promise<boolean> {
  const [name, family] = familyOfKey(baseKey);
  // The variant is the one at the start, and the build is pinned to it (`runInCacheKeyVariant`).
  const suffix = family.liveTick === "affected" ? cacheKeyVariantSuffix() : null;
  const key = suffix == null ? baseKey : baseKey + suffix;
  if (dbInTransaction()) throw new Error(`cache: ${key} warmed in pieces inside a transaction`);
  refresh?.();
  ensureCacheFresh();
  if (cache.has(key)) return true;
  const before = invalidations;
  const node = family.untracked ? null : newCacheDepNode();
  const pinned = suffix == null ? build : () => runInCacheKeyVariant(suffix, build);
  const value = node ? await runInCacheDepNode(node, pinned) : await pinned();
  if (value instanceof Promise) throw new Error(`cache: ${key} warmed in pieces must build a plain value`);
  refresh?.();
  ensureCacheFresh();
  if (cache.has(key)) return true;
  if (invalidations !== before || dbInTransaction()) return false;
  cache.set(key, {
    value: family.response ? markJsonResponseCacheable(value) : value,
    family: name,
    accountId: accountIdOfKey(key, family),
    node,
    builtInTransaction: false,
  });
  return true;
}

/**
 * A named memo map in the history tier: results computed only from evidence dated strictly before
 * Chile today — a historical mark, an account's deposit events, an fx row on a past date. A
 * live-quote tick moves nothing such a result reads (no historical reader reads
 * `live_market_quotes`), so this tier survives it and the rebuild after a tick recomputes only
 * today's marks and the current-month rows on top of it. Every other invalidation drops it.
 *
 * An entry may only depend on the database's rows (whose writes the change log reports); never on
 * a live quote, the live fx row, or the wall clock beyond the Chile day. Inside a transaction it
 * is a throwaway map: a report-only import reads rows it then rolls back.
 */
export function historyTierMemo<K, V>(name: string, policy?: HistoryTierPolicy<K, V>): Map<K, V> {
  const key = `${HISTORY_TIER_PREFIX}${name}`;
  if (policy && !historyTierPolicies.has(key)) historyTierPolicies.set(key, policy as unknown as HistoryTierPolicy<unknown, unknown>);
  return getAggregationCached(key, () => new Map<K, V>());
}

/**
 * Run `build` for a history-tier entry, enforcing the tier's contract: it must read no live input
 * (a live quote, the live dollar, or a gate deciding whether to read one). Throws when it did — a
 * history-tier result that read a live price would survive the tick that moves it.
 */
export function buildHistoryTierValue<T>(what: string, build: () => T): T {
  const node = newCacheDepNode();
  const value = runInCacheDepNode(node, build);
  if (cacheDepNodeReadsLiveInput(node)) {
    const read = cacheDepNodeLiveInputs(node);
    const named = [...read.tickers, ...[...read.fx].map((p) => `fx ${p}`), ...(read.syncDimming ? ["sync dimming"] : []), ...[...read.anchors].map((m) => `day anchor ${m}`)];
    throw new Error(
      `history tier: ${what} read a live input (${named.join(", ")}); it may only read evidence dated before today`
    );
  }
  return value;
}

/**
 * The live tier: memos of today's live figures (an account's today value) for the rest of the
 * current UTC minute, so one rebuild asks each account once instead of once per reader. Dropped
 * by every invalidation (a live-quote tick only where it read a moved price) and when the minute
 * turns. Inside a transaction nothing is memoized.
 */
type LiveTierEntry = { value: unknown; node: CacheDepNode };
let liveTier: { minute: number; maps: Map<string, Map<unknown, LiveTierEntry>> } = { minute: -1, maps: new Map() };

/**
 * `build()` memoized in the live tier under (`name`, `key`). The entry keeps the live inputs its
 * build read and passes them on to whatever is built around a later hit, like a cache entry.
 */
export function liveTierCached<K, V>(baseName: string, key: K, build: () => V): V {
  if (dbInTransaction()) return build();
  ensureCacheFresh();
  const suffix = cacheKeyVariantSuffix();
  const name = baseName + suffix;
  const minute = Math.floor(Date.now() / 60_000);
  if (liveTier.minute !== minute) liveTier = { minute, maps: new Map() };
  let map = liveTier.maps.get(name);
  if (!map) {
    map = new Map();
    liveTier.maps.set(name, map);
  }
  const hit = map.get(key);
  if (hit) {
    linkCacheDepNode(hit.node);
    return hit.value as V;
  }
  const node = newCacheDepNode();
  const value = runInCacheDepNode(node, () => runInCacheKeyVariant(suffix, build));
  map.set(key, { value, node });
  linkCacheDepNode(node);
  return value;
}

/**
 * Inputs a family reads that no table holds (`dropFamiliesWhenInputChanged`): the last value seen
 * per family set and input name.
 */
const declaredInputs = new Map<string, string>();

/**
 * A value `families` read that no table write reports (the live dollar rate the expense lines
 * priced unpaid dollars at): when it differs from the one seen last, the families are dropped.
 * Called by the reader before it reads them.
 */
export function dropFamiliesWhenInputChanged(families: readonly CacheFamilyName[], input: string, value: string): void {
  ensureCacheFresh();
  const id = `${families.join(",")}|${input}`;
  const prev = declaredInputs.get(id);
  declaredInputs.set(id, value);
  if (prev === undefined || prev === value) return;
  const names = new Set(families);
  dropWhere((entry) => names.has(entry.family));
}

/**
 * What a market-data notice from this process covers, which decides whether the history tier and
 * the mark series survive it:
 * - `historical` (default): rows dated in the past — EOD closes, fx/UF, fund units, or a state
 *   no table holds (the global sync's Fintual state). Every mark from that date forward can move.
 * - `live_tail`: `live_market_quotes` only, which no historical mark reads. The mark series and the
 *   history tier stay; today's mark is recomputed on the next read because it is never cached.
 *
 * Unknown callers get the conservative default — only pass `live_tail` from the live-quotes poll
 * (through {@link publishLiveInputChange}), whose writes are confined to that table.
 */
export type MarketDataInvalidationScope = "historical" | "live_tail";

/**
 * Market-data writes from this process carry no account/date and may write no logged table: drop
 * the families that read market data (`historicalMarket`, or for a live tick the `liveTick:
 * "affected"` entries — those that read a moved price when `moves` says what moved) and notify the
 * warmer.
 */
export function invalidateMarketDataAggregations(
  scope: MarketDataInvalidationScope = "historical",
  moves?: LiveQuoteMoves
): void {
  if (scope === "live_tail" && moves) {
    dropLiveTickAffected(moves);
    invalidationListener?.(scope);
    return;
  }
  liveTier.maps.clear();
  if (scope === "historical") {
    // The rows the sync wrote are in the log too: apply them first (marks trimmed from their dates).
    ensureCacheFresh();
    // A history memo with a trim rule was already trimmed from the rows' dates; it goes whole only
    // when it reads state no row holds.
    const dropped = dropWhere((entry, family, key) => {
      if (entry.family !== "history") return family.historicalMarket;
      const policy = historyTierPolicies.get(key);
      return !policy || policy.readsUndatedState === true;
    });
    invalidationListener?.(scope, {
      cause: "market_historical",
      writtenTables: [],
      markTables: [],
      markAccounts: 0,
      historyTrimmedFrom: null,
      dropped,
    });
    return;
  } else {
    dropWhere((_entry, family) => family.liveTick === "affected");
  }
  invalidationListener?.(scope);
}

/**
 * A live-quote poll moved `moves`: drop, among the `liveTick: "affected"` entries, those that read
 * a moved price or whose inputs are unknown, and the live-tier memos that read one. Everything
 * else stays; what is dropped rebuilds on top of the history tier.
 */
function dropLiveTickAffected(moves: LiveQuoteMoves, keySuffix?: string): void {
  const memo = new Map<CacheDepNode, boolean>();
  for (const [name, map] of liveTier.maps) {
    if (keySuffix !== undefined && !name.endsWith(keySuffix)) continue;
    for (const [k, entry] of [...map]) {
      if (cacheDepNodeAffected(entry.node, moves, memo)) map.delete(k);
    }
  }
  dropWhere(
    (entry, family, key) =>
      family.liveTick === "affected" &&
      (keySuffix === undefined || key.endsWith(keySuffix)) &&
      (!entry.node || cacheDepNodeAffected(entry.node, moves, memo))
  );
}

/**
 * A live input moved that only the `suffix` key variant reads (an off-hours trade written while the
 * off-hours setting is off): drop, among that variant's entries, what read it, as a tick would,
 * and announce nothing — the entries in use (the bare keys) never read it, so they stay and no
 * tab refetches. Keeps the unselected variant's copy (the warmer's slow lane builds it) coherent,
 * so a switch reads figures built on one set of prices.
 */
export function dropKeyVariantAffected(suffix: string, moves: LiveQuoteMoves): void {
  if (suffix === "") throw new Error("dropKeyVariantAffected: empty suffix");
  dropLiveTickAffected(moves, suffix);
}

/** What moved, as the client's stamp and the live-tick drop both need it. */
export type LiveInputChange =
  | { all: true }
  | { tickers: readonly string[]; fx: readonly string[] }
  | { dimming: true }
  | { mode: true }
  | { anchors: readonly SessionMarket[] };

/**
 * A live input moved at `at` (ISO): publish it for the client's stamp (`liveQuotesStamp.ts`) and
 * drop what read it. `all`: the move cannot be scoped (the day's `fx_daily` close was written).
 */
export function publishLiveInputChange(at: string, change: LiveInputChange): void {
  if ("all" in change) {
    noteLiveQuotesChanged(at, { all: true });
    invalidateMarketDataAggregations("live_tail");
  } else if ("mode" in change) {
    // The off-hours setting switched: the cache keys move with it (`cacheKeyVariantSuffix`), so
    // nothing is dropped; tabs refetch what read it (`$mode`).
    noteLiveQuotesChanged(at, { mode: true });
    liveTier.maps.clear();
  } else if ("anchors" in change) {
    // A market's live day anchor rolled at its open: what read it goes, as it would for a tick.
    noteLiveQuotesChanged(at, { anchors: change.anchors });
    invalidateMarketDataAggregations("live_tail", {
      tickers: new Set(),
      fx: new Set(),
      anchors: new Set(change.anchors),
    });
  } else if ("dimming" in change) {
    noteLiveQuotesChanged(at, { dimming: true });
    invalidateMarketDataAggregations("live_tail", { tickers: new Set(), fx: new Set(), syncDimming: true });
  } else {
    const tickers = change.tickers.map((t) => t.toUpperCase());
    noteLiveQuotesChanged(at, { tickers, fx: change.fx });
    invalidateMarketDataAggregations("live_tail", { tickers: new Set(tickers), fx: new Set(change.fx) });
  }
}

/**
 * Entries whose key ends in `suffix` (a cache key variant no longer looked up: the off-hours
 * variant once the NYSE regular session opens) are dropped; returns how many.
 */
export function dropKeyVariant(suffix: string): number {
  if (suffix === "") throw new Error("dropKeyVariant: empty suffix");
  let n = 0;
  for (const key of [...cache.keys()]) {
    if (key.endsWith(suffix)) {
      cache.delete(key);
      n += 1;
    }
  }
  for (const name of [...liveTier.maps.keys()]) {
    if (name.endsWith(suffix)) liveTier.maps.delete(name);
  }
  return n;
}

/** @internal Test hook: whether `key` is cached (after applying what the log reports). */
export function aggregationCacheHasForTest(key: string): boolean {
  ensureCacheFresh();
  return cache.has(key);
}

/** @internal Test hook: every cached key (after applying what the log reports). */
/** Entries held across every history memo, or one memo by name (tests: what a trim kept). */
export function historyTierEntryCountForTest(memoName?: string): number {
  let n = 0;
  for (const [key, entry] of cache) {
    if (entry.family !== "history" || (memoName != null && key !== `${HISTORY_TIER_PREFIX}${memoName}`)) continue;
    n += (entry.value as Map<unknown, unknown>).size;
  }
  return n;
}

export function aggregationCacheKeysForTest(): string[] {
  ensureCacheFresh();
  return [...cache.keys()];
}

/** @internal Test hook: the family a key belongs to. */
export function cacheFamilyOfKeyForTest(key: string): CacheFamilyName {
  return familyOfKey(key)[0];
}
