/**
 * `live-quote:<symbol>` (docs/everything-attention-plan.md §3.3, decision §8.10): a held or
 * watchlisted symbol — what the live sync fetches (`syncAllLiveMarketQuotes`) — or a live fx pair
 * whose live fetches all failed through one whole session of its market. Its value today then
 * stays on the stored close. Ends at the next fetch (or stream write) that works.
 *
 * - **The streak** is kept in memory per symbol: its first failure and the instants of its
 *   failures since, cleared by a success. A restart starts every streak afresh, so a symbol
 *   failing across a restart needs a whole session after it.
 * - **A whole session** of an equity's market is its trading day from open to close (the lunch
 *   break inside; a 24/7 market's day is the UTC day). For a pair it is the fx day: a Chile weekday
 *   from 01:00 Chile (after the DST shift at midnight) to 17:05 New York (`forexDay.ts`). It counts
 *   when the streak started before it opened (or within 15 minutes of the open: its first fetch),
 *   a failed fetch fell inside it, and it closed.
 * - Raised once while open; a symbol the sync no longer fetches has its open key resolved (nothing
 *   would ever end it).
 */
import { hasOpenAppMessage, insertAppMessage, openAppMessageKeys, resolveAppMessages } from "./appMessages.js";
import { chileCalendarAddDays, dateAtTimeZoneWallClock } from "./chileDate.js";
import { deploymentProfile } from "./config.js";
import { equityMarketKind } from "./equityQuote.js";
import { fxDayEndInstant } from "./forexDay.js";
import { isWeekendYmd } from "./marketHolidays.js";
import { marketLocalInstant, marketSessionTimes, requireMarket, wallClockIn } from "./marketSession.js";
import { guardRuntime } from "./runtimeErrors.js";

const KEY_PREFIX = "live-quote:";
/** Failure instants kept per streak (only one inside a session is needed). */
const FAILURES_KEPT = 200;
/** Sessions looked at after a streak's start. */
const DAYS_SCANNED = 31;

/** What fails: an equity or coin by its ticker, or a live fx pair by its key (`EUR_USD`). */
export type LiveQuoteSubject = { kind: "equity"; symbol: string } | { kind: "fx"; pair: string };

function subjectName(s: LiveQuoteSubject): string {
  return s.kind === "equity" ? s.symbol.toUpperCase() : s.pair;
}

export function liveQuoteConditionKey(symbolOrPair: string): string {
  return `${KEY_PREFIX}${symbolOrPair}`;
}

export function liveQuoteTitle(symbolOrPair: string): string {
  return `Live price failing: ${symbolOrPair}`;
}

export type SessionWindow = { label: string; openMs: number; closeMs: number };

/**
 * A streak whose first failure came this soon after a session opened still went through it: the
 * session's first fetch (the poll at the open, or the first one after a fetch just before it
 * worked) is the streak's start.
 */
export const SESSION_START_GRACE_MS = 15 * 60_000;

/**
 * The first whole session a failure streak went through: opened no more than
 * {@link SESSION_START_GRACE_MS} before the streak's first failure, closed by `nowMs`, with a
 * failed fetch inside it. Null when none.
 */
export function sessionFailedThrough(
  streak: { sinceMs: number; failuresMs: readonly number[] },
  sessions: readonly SessionWindow[],
  nowMs: number
): SessionWindow | null {
  for (const s of sessions) {
    if (s.openMs + SESSION_START_GRACE_MS < streak.sinceMs || s.closeMs > nowMs) continue;
    if (streak.failuresMs.some((t) => t >= s.openMs && t <= s.closeMs)) return s;
  }
  return null;
}

function ymdRange(fromYmd: string, toYmd: string): string[] {
  const out: string[] = [];
  for (let d = fromYmd; d <= toYmd && out.length < DAYS_SCANNED; d = chileCalendarAddDays(d, 1)) out.push(d);
  return out;
}

/** The equity's market sessions on the market's local days from `since` to `now`. */
function equitySessions(symbol: string, since: Date, now: Date): SessionWindow[] {
  const market = equityMarketKind(symbol);
  const zone = requireMarket(market).time_zone;
  const out: SessionWindow[] = [];
  for (const ymd of ymdRange(wallClockIn(zone, since).ymd, wallClockIn(zone, now).ymd)) {
    const times = marketSessionTimes(market, ymd);
    if (times == null) continue;
    const openMs = marketLocalInstant(market, ymd, times.open).getTime();
    // A 24/7 market's day closes at the next local midnight.
    const closeMs =
      times.close >= 24 * 60 ? marketLocalInstant(market, chileCalendarAddDays(ymd, 1), 0).getTime() : marketLocalInstant(market, ymd, times.close).getTime();
    out.push({ label: `${market} session of ${ymd}`, openMs, closeMs });
  }
  return out;
}

/** The fx days (Chile weekdays) from `since` to `now`. */
function fxSessions(since: Date, now: Date): SessionWindow[] {
  const zone = "America/Santiago";
  const out: SessionWindow[] = [];
  for (const ymd of ymdRange(wallClockIn(zone, since).ymd, wallClockIn(zone, now).ymd)) {
    if (isWeekendYmd(ymd)) continue;
    out.push({ label: `fx day of ${ymd}`, openMs: dateAtTimeZoneWallClock(ymd, 1, 0, zone).getTime(), closeMs: fxDayEndInstant(ymd).getTime() });
  }
  return out;
}

type Streak = { subject: LiveQuoteSubject; sinceMs: number; failuresMs: number[]; lastError: string };

const streaks = new Map<string, Streak>();
/** The open `live-quote:` keys, read once per process and kept in step with what this module writes. */
let openKeys: Set<string> | null = null;

function open(): Set<string> {
  openKeys ??= new Set(openAppMessageKeys(KEY_PREFIX));
  return openKeys;
}

/** One live fetch (or stream write) of the subject failed at `at`. */
export function noteLiveQuoteFailure(subject: LiveQuoteSubject, at: Date, error: string): void {
  const name = subjectName(subject);
  const streak = streaks.get(name) ?? { subject, sinceMs: at.getTime(), failuresMs: [], lastError: error };
  streak.failuresMs.push(at.getTime());
  if (streak.failuresMs.length > FAILURES_KEPT) streak.failuresMs.splice(0, streak.failuresMs.length - FAILURES_KEPT);
  streak.lastError = error.slice(0, 200);
  streaks.set(name, streak);
}

/** One live fetch (or stream write) of the subject worked: its streak ends, and its condition with it. */
export function noteLiveQuoteSuccess(subject: LiveQuoteSubject): void {
  const name = subjectName(subject);
  streaks.delete(name);
  const key = liveQuoteConditionKey(name);
  if (!open().has(key)) return;
  resolveAppMessages(key);
  open().delete(key);
}

function raiseIfThroughSession(name: string, streak: Streak, now: Date): void {
  const key = liveQuoteConditionKey(name);
  if (open().has(key)) return;
  const since = new Date(streak.sinceMs);
  const sessions = streak.subject.kind === "equity" ? equitySessions(streak.subject.symbol, since, now) : fxSessions(since, now);
  const through = sessionFailedThrough(streak, sessions, now.getTime());
  if (through == null) return;
  if (!hasOpenAppMessage(key)) {
    insertAppMessage(
      "notification",
      liveQuoteTitle(name),
      `Every live fetch of ${name} has failed since ${since.toISOString()}, through the whole ${through.label}, so its ` +
        `value today stays on its stored close. Last error: ${streak.lastError}. This closes at the next fetch that works.`,
      { conditionKey: key, jobId: null }
    );
  }
  open().add(key);
}

/**
 * Raises `live-quote:<symbol>` for each watched subject whose streak went through a whole session,
 * and resolves the open keys of subjects no longer watched. `watched` names what the live sync
 * fetches (tickers upper-case, pairs by key). Not on the demo, whose market is generated.
 */
export function settleLiveQuoteConditions(now: Date, watched: ReadonlySet<string>): void {
  if (deploymentProfile().demo) return;
  for (const [name, streak] of streaks) {
    if (!watched.has(name)) {
      streaks.delete(name);
      continue;
    }
    // One subject whose sessions cannot be read (a market calendar past its coverage) is a
    // recorded error; the others are still settled.
    guardRuntime("live-quote:settle", () => raiseIfThroughSession(name, streak, now));
  }
  for (const key of [...open()]) {
    if (watched.has(key.slice(KEY_PREFIX.length))) continue;
    resolveAppMessages(key);
    open().delete(key);
  }
}

/** Forgets the streaks and the open keys read (tests). */
export function resetLiveQuoteConditionMemory(): void {
  streaks.clear();
  openKeys = null;
}
