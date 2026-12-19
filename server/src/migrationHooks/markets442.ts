import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";

/**
 * Migration 442: markets as data (docs/history/market-data-model-plan.md, phase 1). Seeds the four markets
 * with exactly the behaviour the code gave them before (`nyseSession.ts`, `londonSession.ts`,
 * Santiago's helpers in `equityQuote.ts`, `marketHolidays.ts`):
 * - nyse: NYSE holidays, 09:30–16:00 New York, closed from 16:05 (grace 5), EOD due 16:05, off-hours trades.
 * - santiago: Chile public holidays (a bank-only day trades), 09:30–17:05 Chile, closed from 17:06,
 *   labelled with the Chile calendar day, EOD due 17:10.
 * - london: the sessions of 2023–2027 from the static LSE list the code held (24 / 31 December half
 *   days as full sessions), 08:00–16:30 London, closed from 16:31, EOD due 16:40; a day outside
 *   2023–2027 is a weekday session, as before.
 * - crypto24: always open, labelled with the UTC day.
 * Then registers Yahoo's time zones, rebuilds `market_symbols` so `market_kind` references
 * `markets` (its triggers re-created in their order), and installs the write-log triggers.
 * The data below is frozen: later changes arrive as migrations or through the calendar ingest.
 */

/** The LSE closures 2023–2027 `marketHolidays.ts` listed (gov.uk England and Wales bank holidays, read 2026-11-10). */
const LSE_CLOSED: ReadonlySet<string> = new Set([
  "2023-01-02", "2023-04-07", "2023-04-10", "2023-05-01", "2023-05-08", "2023-05-29", "2023-08-28", "2023-12-25", "2023-12-26",
  "2024-01-01", "2024-03-29", "2024-04-01", "2024-05-06", "2024-05-27", "2024-08-26", "2024-12-25", "2024-12-26",
  "2025-01-01", "2025-04-18", "2025-04-21", "2025-05-05", "2025-05-26", "2025-08-25", "2025-12-25", "2025-12-26",
  "2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-05-25", "2026-08-31", "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28",
]);

/** The instant a wall clock in `timeZone` reads `ymd hh:mm` (copied from `chileDate.ts` at migration 442). */
function wallClockInstant(ymd: string, hh: number, mm: number, timeZone: string): Date {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const [y, m, d] = ymd.split("-").map((x) => parseInt(x, 10));
  let ms = Date.UTC(y!, m! - 1, d!, hh, mm);
  for (let i = 0; i < 10; i++) {
    const parts = fmt.formatToParts(new Date(ms));
    const g = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
    const wallYmd = `${g("year")}-${g("month")}-${g("day")}`;
    const wallMins = (parseInt(g("hour"), 10) % 24) * 60 + parseInt(g("minute"), 10);
    if (wallYmd === ymd && wallMins === hh * 60 + mm) return new Date(ms);
    const dayDiff = wallYmd < ymd ? 1 : wallYmd > ymd ? -1 : 0;
    ms += (hh * 60 + mm - wallMins + dayDiff * 1440) * 60_000;
  }
  throw new Error(`migration 442: no instant reads ${ymd} ${hh}:${mm} in ${timeZone}`);
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** `ISO` without milliseconds, the shape `market_sessions` stores (`2026-12-16T08:00:00Z`). */
function isoSeconds(d: Date): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}

export function runMarkets442(dbi: DatabaseType): void {
  const market = dbi.prepare(
    `INSERT INTO markets (id, time_zone, calendar_code, day_basis, session_source, holiday_calendar, open_local, close_local,
       close_grace_minutes, eod_due_local, off_hours_quotes, country, eod_dividends, eod_meta_close, eod_currency_check,
       past_coverage, covered_from, covered_through)
     VALUES (@id, @time_zone, @calendar_code, @day_basis, @session_source, @holiday_calendar, @open_local, @close_local,
       @close_grace_minutes, @eod_due_local, @off_hours_quotes, @country, @eod_dividends, @eod_meta_close, @eod_currency_check,
       @past_coverage, @covered_from, @covered_through)`
  );
  market.run({
    id: "nyse", time_zone: "America/New_York", calendar_code: "XNYS", day_basis: "session", session_source: "holidays",
    holiday_calendar: "nyse", open_local: "09:30", close_local: "16:00", close_grace_minutes: 5, eod_due_local: "16:05",
    off_hours_quotes: 1, country: "US", eod_dividends: 1, eod_meta_close: 1, eod_currency_check: 0,
    past_coverage: "weekdays", covered_from: null, covered_through: null,
  });
  market.run({
    id: "santiago", time_zone: "America/Santiago", calendar_code: null, day_basis: "chile_calendar", session_source: "holidays",
    holiday_calendar: "chile", open_local: "09:30", close_local: "17:05", close_grace_minutes: 1, eod_due_local: "17:10",
    off_hours_quotes: 0, country: "CL", eod_dividends: 0, eod_meta_close: 0, eod_currency_check: 0, past_coverage: "weekdays", covered_from: null, covered_through: null,
  });
  market.run({
    id: "london", time_zone: "Europe/London", calendar_code: "XLON", day_basis: "session", session_source: "sessions",
    holiday_calendar: null, open_local: "08:00", close_local: "16:30", close_grace_minutes: 1, eod_due_local: "16:40",
    off_hours_quotes: 0, country: "GB", eod_dividends: 1, eod_meta_close: 0, eod_currency_check: 1, past_coverage: "weekdays", covered_from: "2023-01-01", covered_through: "2027-12-31",
  });
  market.run({
    id: "crypto24", time_zone: "UTC", calendar_code: null, day_basis: "utc", session_source: "always",
    holiday_calendar: null, open_local: null, close_local: null, close_grace_minutes: 0, eod_due_local: null,
    off_hours_quotes: 0, country: null, eod_dividends: 0, eod_meta_close: 0, eod_currency_check: 0, past_coverage: "weekdays", covered_from: null, covered_through: null,
  });

  const session = dbi.prepare(`INSERT INTO market_sessions (market, session_date, open_utc, close_utc) VALUES ('london', ?, ?, ?)`);
  for (let day = "2023-01-01"; day <= "2027-12-31"; day = addDays(day, 1)) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6 || LSE_CLOSED.has(day)) continue;
    session.run(day, isoSeconds(wallClockInstant(day, 8, 0, "Europe/London")), isoSeconds(wallClockInstant(day, 16, 30, "Europe/London")));
  }

  const zone = dbi.prepare(`INSERT INTO market_yahoo_zones (time_zone, market) VALUES (?, ?)`);
  zone.run("America/New_York", "nyse");
  zone.run("America/Santiago", "santiago");
  zone.run("Europe/London", "london");

  rebuildMarketSymbols(dbi);

  for (const table of ["markets", "market_sessions", "market_yahoo_zones"]) {
    const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name);
    if (columns.length === 0) throw new Error(`migration 442: ${table} does not exist`);
    for (const sql of writeLogTriggerSql(table, columns, null)) dbi.exec(sql);
  }
}

/** `market_symbols.market_kind` references `markets` instead of a CHECK list; the triggers keep their text and order. */
function rebuildMarketSymbols(dbi: DatabaseType): void {
  const triggers = dbi
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'market_symbols' ORDER BY rowid`)
    .all() as { sql: string }[];
  const before = (dbi.prepare(`SELECT COUNT(*) AS n FROM market_symbols`).get() as { n: number }).n;
  dbi.exec(`CREATE TABLE market_symbols__new (
  ticker TEXT PRIMARY KEY,
  quote_currency TEXT REFERENCES currencies(code),
  market_kind TEXT NOT NULL REFERENCES markets (id),
  name TEXT,
  exchange TEXT,
  instrument_type TEXT,
  verified_at TEXT NOT NULL,
  isin TEXT,
  display_symbol TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'yahoo' CHECK (source IN ('yahoo', 'coingecko', 'bolsa_santiago', 'declared'))
)`);
  dbi.exec(`INSERT INTO market_symbols__new (ticker, quote_currency, market_kind, name, exchange, instrument_type, verified_at, isin, display_symbol, source)
    SELECT ticker, quote_currency, market_kind, name, exchange, instrument_type, verified_at, isin, display_symbol, source FROM market_symbols`);
  dbi.exec(`DROP TABLE market_symbols`);
  dbi.exec(`ALTER TABLE market_symbols__new RENAME TO market_symbols`);
  for (const t of triggers) dbi.exec(t.sql);
  const after = (dbi.prepare(`SELECT COUNT(*) AS n FROM market_symbols`).get() as { n: number }).n;
  if (after !== before) throw new Error(`migration 442: market_symbols had ${before} rows, the rebuild has ${after}`);
}
