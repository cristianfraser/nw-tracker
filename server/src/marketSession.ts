/**
 * The session engine: every market's clock, trading days and session edges, read from the
 * `markets` / `market_sessions` rows (migration 442, docs/market-data-model-plan.md). One code path
 * for every exchange; a new market is a row. Per market:
 * - `session_source` 'holidays': a weekday that is not a public holiday of `holiday_calendar`
 *   (`holidays`, the `calendar.holidays` ingest) trades `open_local`–`close_local`;
 *   'sessions': a day with a `market_sessions` row inside the coverage trades at that row's UTC
 *   times (lunch break included), a day outside it per `past_coverage` ('weekdays' at the default
 *   times, or a throw); 'always': never closes (crypto).
 * - The session counts as closed from `close + close_grace_minutes` (NYSE 16:05).
 * - `day_basis` says which day a price is labelled with ({@link marketPriceDayYmd}).
 * Inherently New York rules (off-hours trading, the forex day, the Risky Norris proxy) ask the
 * engine about {@link NYSE}; nothing else branches on a market id.
 */
import { db } from "./db.js";
import { dbWriteCount } from "./dbWriteCounter.js";
import { isPublicHolidayIn, isWeekendYmd } from "./marketHolidays.js";

/** A market of the `markets` table (`market_symbols.market_kind` references it). */
export type MarketId = string;

/** The New York Stock Exchange: the market the off-hours, forex-day and proxy rules are about. */
export const NYSE: MarketId = "nyse";

export type MarketDayBasis = "session" | "chile_calendar" | "utc";

export type MarketRow = {
  id: MarketId;
  time_zone: string;
  calendar_code: string | null;
  day_basis: MarketDayBasis;
  session_source: "holidays" | "sessions" | "always";
  holiday_calendar: string | null;
  open_local: string | null;
  close_local: string | null;
  close_grace_minutes: number;
  eod_due_local: string | null;
  off_hours_quotes: number;
  country: string | null;
  eod_dividends: number;
  eod_meta_close: number;
  eod_currency_check: number;
  past_coverage: "throw" | "weekdays";
  covered_from: string | null;
  covered_through: string | null;
};

/** A trading day's times in the market's local minutes (0–1439). */
export type SessionTimes = { open: number; close: number; breakStart: number | null; breakEnd: number | null };

type MarketIndex = { row: MarketRow; sessions: Map<string, SessionTimes> };

let indexWrites = -1;
let index: Map<MarketId, MarketIndex> | null = null;

/**
 * Rebuilt after any write this process made, like the holiday calendars (`marketHolidays.ts`):
 * the predicates run in tight loops (every grid day of a daily series) and the tables change only
 * through this process (migrations, the calendar ingest the server applies).
 */
function markets(): Map<MarketId, MarketIndex> {
  const writes = dbWriteCount();
  if (index != null && writes === indexWrites) return index;
  const next = new Map<MarketId, MarketIndex>();
  for (const row of db.prepare(`SELECT * FROM markets ORDER BY id`).all() as MarketRow[]) {
    next.set(row.id, { row, sessions: new Map() });
  }
  const sessions = db
    .prepare(`SELECT market, session_date, open_utc, close_utc, break_start_utc, break_end_utc FROM market_sessions`)
    .all() as { market: string; session_date: string; open_utc: string; close_utc: string; break_start_utc: string | null; break_end_utc: string | null }[];
  for (const s of sessions) {
    const m = next.get(s.market);
    if (m == null) throw new Error(`market_sessions: ${s.session_date} names the unknown market ${s.market}`);
    const tz = m.row.time_zone;
    const local = (iso: string): number => {
      const clock = wallClockIn(tz, new Date(iso));
      if (clock.ymd !== s.session_date) {
        throw new Error(`market_sessions: ${s.market} ${s.session_date} has an instant (${iso}) on ${clock.ymd} in ${tz}`);
      }
      return clock.hour * 60 + clock.minute;
    };
    m.sessions.set(s.session_date, {
      open: local(s.open_utc),
      close: local(s.close_utc),
      breakStart: s.break_start_utc == null ? null : local(s.break_start_utc),
      breakEnd: s.break_end_utc == null ? null : local(s.break_end_utc),
    });
  }
  index = next;
  indexWrites = writes;
  return next;
}

function market(id: MarketId): MarketIndex {
  const m = markets().get(id);
  if (m == null) throw new Error(`market ${id} is not in the markets table`);
  return m;
}

/** The market's row; throws on an id the table lacks. */
export function requireMarket(id: MarketId): MarketRow {
  return market(id).row;
}

/** Every market id, in id order. */
export function listMarketIds(): MarketId[] {
  return [...markets().keys()];
}

/** Every market that keeps a trading calendar (not the 24/7 ones), in id order. */
export function listSessionMarketIds(): MarketId[] {
  return [...markets().values()].filter((m) => m.row.session_source !== "always").map((m) => m.row.id);
}

/** Whether a market trades around the clock (coins: no sessions, priced on the UTC day). */
export function isAroundTheClockMarket(id: MarketId): boolean {
  return requireMarket(id).session_source === "always";
}

/** Whether a market keeps off-hours trades (pre, post, overnight) as a price (`markets.off_hours_quotes`). */
export function marketKeepsOffHoursQuotes(id: MarketId): boolean {
  return requireMarket(id).off_hours_quotes === 1;
}

/** The 24/7 market coins trade on (the one row whose `session_source` is 'always'). */
export function aroundTheClockMarketId(): MarketId {
  const ids = [...markets().values()].filter((m) => m.row.session_source === "always").map((m) => m.row.id);
  if (ids.length !== 1) throw new Error(`markets: expected one around-the-clock market, found ${ids.length}`);
  return ids[0] ?? "";
}

/** The market Yahoo's `exchangeTimezoneName` names, null when none is registered for it. */
export function marketForYahooTimeZone(timeZone: string): MarketId | null {
  const row = db.prepare(`SELECT market FROM market_yahoo_zones WHERE time_zone = ?`).get(timeZone) as { market: string } | undefined;
  return row?.market ?? null;
}

// --- Wall clocks -----------------------------------------------------------------------------

export type WallClock = {
  ymd: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
};

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f == null) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hour12: false,
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function wallClockUncached(timeZone: string, now: Date): WallClock {
  const parts = formatter(timeZone).formatToParts(now);
  const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value;
  const y = g("year");
  const m = g("month");
  const d = g("day");
  const h = g("hour");
  const min = g("minute");
  const wd = g("weekday");
  const weekday = wd == null ? undefined : WEEKDAYS[wd];
  if (!y || !m || !d || h == null || min == null || weekday == null) {
    throw new Error(`Could not read the ${timeZone} wall clock`);
  }
  return {
    ymd: `${y}-${m}-${d}`,
    year: parseInt(y, 10),
    month: parseInt(m, 10),
    day: parseInt(d, 10),
    // Intl prints "24" for midnight in some engines.
    hour: parseInt(h, 10) % 24,
    minute: parseInt(min, 10),
    weekday,
  };
}

/** Memoized per time zone and UTC minute (minute resolution; every zone the app reads has whole-minute offsets). */
const clocksByZone = new Map<string, Map<number, WallClock>>();

/** The wall clock in `timeZone` at `now`. */
export function wallClockIn(timeZone: string, now: Date = new Date()): WallClock {
  const minute = Math.floor(now.getTime() / 60_000);
  if (!Number.isFinite(minute)) return wallClockUncached(timeZone, now);
  let byMinute = clocksByZone.get(timeZone);
  if (byMinute == null) {
    byMinute = new Map();
    clocksByZone.set(timeZone, byMinute);
  }
  let clock = byMinute.get(minute);
  if (clock == null) {
    if (byMinute.size >= 4096) byMinute.clear();
    clock = wallClockUncached(timeZone, now);
    byMinute.set(minute, clock);
  }
  return { ...clock };
}

/** The market's local wall clock at `now`. */
export function marketWallClock(id: MarketId, now: Date = new Date()): WallClock {
  return wallClockIn(market(id).row.time_zone, now);
}

/** Unix seconds → `YYYY-MM-DD` in `timeZone`. */
export function ymdInZoneFromUnix(timeZone: string, sec: number): string {
  return wallClockIn(timeZone, new Date(sec * 1000)).ymd;
}

/** Unix seconds → the market's local `YYYY-MM-DD` (the day a Yahoo bar stamped at that instant belongs to). */
export function marketYmdFromUnix(id: MarketId, sec: number): string {
  return ymdInZoneFromUnix(market(id).row.time_zone, sec);
}

/** The UTC calendar day at `now` (crypto's day). */
export function utcTodayYmd(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// --- Trading days ----------------------------------------------------------------------------

function hhmm(text: string | null, what: string): number {
  if (text == null) throw new Error(`markets: ${what} has no time`);
  return Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
}

function defaultTimes(row: MarketRow): SessionTimes {
  return { open: hhmm(row.open_local, `${row.id}.open_local`), close: hhmm(row.close_local, `${row.id}.close_local`), breakStart: null, breakEnd: null };
}

/**
 * The market's session on its local day `ymd`, null when it does not trade that day. A 24/7 market
 * trades all day. A 'sessions' market outside its coverage reads a weekday at its default times,
 * or throws (`past_coverage`).
 */
export function marketSessionTimes(id: MarketId, ymd: string): SessionTimes | null {
  const m = market(id);
  const row = m.row;
  switch (row.session_source) {
    case "always":
      return { open: 0, close: 24 * 60, breakStart: null, breakEnd: null };
    case "holidays":
      if (row.holiday_calendar == null) throw new Error(`market ${id}: holiday-sourced with no holiday_calendar`);
      if (isWeekendYmd(ymd) || isPublicHolidayIn(row.holiday_calendar, ymd)) return null;
      return defaultTimes(row);
    case "sessions":
      if (row.covered_from == null || row.covered_through == null) throw new Error(`market ${id}: session-sourced with no coverage`);
      if (ymd >= row.covered_from && ymd <= row.covered_through) return m.sessions.get(ymd) ?? null;
      if (row.past_coverage === "throw") {
        throw new Error(`market ${id}: sessions are on file ${row.covered_from}..${row.covered_through}; ${ymd} is outside (run the market calendar ingest)`);
      }
      return isWeekendYmd(ymd) ? null : defaultTimes(row);
  }
}

/** The market trades on its local day `ymd`. */
export function isMarketTradingDay(id: MarketId, ymd: string): boolean {
  return marketSessionTimes(id, ymd) != null;
}

function stepDays(ymd: string, n: number): string {
  return new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)) + n)).toISOString().slice(0, 10);
}

/** The market's trading day strictly before `ymd`, null when none within `maxSteps` days. */
export function priorMarketSessionYmd(id: MarketId, ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    cur = stepDays(cur, -1);
    if (isMarketTradingDay(id, cur)) return cur;
  }
  return null;
}

/** The market's trading day strictly after `ymd`, null when none within `maxSteps` days. */
export function nextMarketSessionYmd(id: MarketId, ymd: string, maxSteps = 14): string | null {
  let cur = ymd;
  for (let i = 0; i < maxSteps; i++) {
    cur = stepDays(cur, 1);
    if (isMarketTradingDay(id, cur)) return cur;
  }
  return null;
}

/** `sessions` trading days strictly before `fromYmd` (5 ≈ one week), null when the calendar runs out. */
export function marketSessionsBack(id: MarketId, fromYmd: string, sessions: number): string | null {
  let cur = fromYmd;
  for (let i = 0; i < sessions; i++) {
    const prior = priorMarketSessionYmd(id, cur);
    if (prior == null) return null;
    cur = prior;
  }
  return cur;
}

/** Some market the app holds prices on trades on `ymd` (a daily row's `market_day`). */
export function isAnySessionMarketTradingDay(ymd: string): boolean {
  return listSessionMarketIds().some((id) => isMarketTradingDay(id, ymd));
}

// --- The session at an instant ---------------------------------------------------------------

export type MarketPhase = "closed_day" | "before_open" | "open" | "break" | "after_close";

/** Where the market's local day stands at `now`. A 24/7 market is always open. */
export function marketPhase(id: MarketId, now: Date = new Date()): MarketPhase {
  const row = market(id).row;
  if (row.session_source === "always") return "open";
  const clock = wallClockIn(row.time_zone, now);
  const times = marketSessionTimes(id, clock.ymd);
  if (times == null) return "closed_day";
  const mins = clock.hour * 60 + clock.minute;
  if (mins < times.open) return "before_open";
  if (mins >= times.close + row.close_grace_minutes) return "after_close";
  if (times.breakStart != null && times.breakEnd != null && mins >= times.breakStart && mins < times.breakEnd) return "break";
  return "open";
}

/** The regular session is trading at `now` (open, not in its lunch break). */
export function isMarketSessionOpen(id: MarketId, now: Date = new Date()): boolean {
  return marketPhase(id, now) === "open";
}

/** A trading day whose session has not started yet at `now`. */
export function isBeforeMarketOpen(id: MarketId, now: Date = new Date()): boolean {
  return marketPhase(id, now) === "before_open";
}

/** A trading day whose session has closed for the day at `now` (from close + grace). */
export function isAfterMarketClose(id: MarketId, now: Date = new Date()): boolean {
  return marketPhase(id, now) === "after_close";
}

/** The market's session label at `now`: its last trading day on or before its local today. */
export function marketSessionYmd(id: MarketId, now: Date = new Date()): string {
  const row = market(id).row;
  const today = wallClockIn(row.time_zone, now).ymd;
  if (isMarketTradingDay(id, today)) return today;
  return priorMarketSessionYmd(id, today) ?? today;
}

/**
 * The session a reader shows at `now`: today's from its open on, before the open the previous
 * session's, on a closed day the last one.
 */
export function marketDisplaySessionYmd(id: MarketId, now: Date = new Date()): string {
  const row = market(id).row;
  const today = wallClockIn(row.time_zone, now).ymd;
  const phase = marketPhase(id, now);
  if (phase === "closed_day") return marketSessionYmd(id, now);
  if (phase === "before_open") {
    const prior = priorMarketSessionYmd(id, today);
    if (prior == null) throw new Error(`market ${id}: no session before ${today}`);
    return prior;
  }
  return today;
}

/**
 * The day a price of the market is labelled with at `now` (`day_basis`): the session label, the
 * Chile calendar day (the Bolsa de Santiago, whose bars a Chile-calendar reader dates), or the UTC
 * day (crypto).
 */
export function marketPriceDayYmd(id: MarketId, now: Date = new Date()): string {
  const row = market(id).row;
  switch (row.day_basis) {
    case "session":
      return marketSessionYmd(id, now);
    case "chile_calendar":
      return wallClockIn("America/Santiago", now).ymd;
    case "utc":
      return utcTodayYmd(now);
  }
}

/** The instant the market's local wall clock reads `ymd` at `minutes` past midnight. */
export function marketLocalInstant(id: MarketId, ymd: string, minutes: number): Date {
  const tz = market(id).row.time_zone;
  let ms = Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)), Math.floor(minutes / 60), minutes % 60);
  for (let i = 0; i < 10; i++) {
    const c = wallClockIn(tz, new Date(ms));
    const wallMins = c.hour * 60 + c.minute;
    const dayDiff = c.ymd < ymd ? 1 : c.ymd > ymd ? -1 : 0;
    if (dayDiff === 0 && wallMins === minutes) return new Date(ms);
    ms += (minutes - wallMins + dayDiff * 1440) * 60_000;
  }
  throw new Error(`market ${id}: no instant reads ${ymd} ${minutes} min in ${tz}`);
}
