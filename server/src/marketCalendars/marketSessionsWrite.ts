/**
 * Writing a market's sessions from an exchange calendar (`MarketCalendar`, the compact reading of
 * `ingest/python/market_sessions.py`; docs/history/market-data-model-plan.md phase 3). One writer for the
 * seed of a new database (`sessionsSeed.json`) and the `calendar.sessions` ingest: the window's
 * days are expanded to sessions at the exchange's local times, turned into UTC instants, and the
 * market's rows inside the window are replaced; rows outside it stay.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import fs from "node:fs";
import type { Database as DatabaseType } from "better-sqlite3";
import { z } from "zod";
import { marketCalendarSchema, type MarketCalendar } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { dateAtTimeZoneWallClock } from "../chileDate.js";

/** A session on its local day, at local `HH:MM` times. */
export type LocalSession = { date: string; open: string; close: string; break_start: string | null; break_end: string | null };

function isWeekend(ymd: string): boolean {
  const wd = new Date(`${ymd}T12:00:00Z`).getUTCDay();
  return wd === 0 || wd === 6;
}

/** Every session of the calendar's window, in day order; throws on a listed day outside it or a weekday before the first era. */
export function expandMarketCalendar(c: MarketCalendar): LocalSession[] {
  const closed = new Set(c.closed);
  for (const d of [...c.closed, ...Object.keys(c.special), ...Object.keys(c.weekend)]) {
    if (d < c.from || d > c.through) throw new Error(`${c.calendar_code}: ${d} is outside ${c.from}..${c.through}`);
  }
  for (const d of Object.keys(c.special)) {
    if (closed.has(d) || isWeekend(d)) throw new Error(`${c.calendar_code}: special ${d} is closed or on a weekend`);
  }
  for (const d of Object.keys(c.weekend)) if (!isWeekend(d)) throw new Error(`${c.calendar_code}: weekend session ${d} is a weekday`);
  const eras = [...c.eras].sort((a, b) => a.from.localeCompare(b.from));
  const out: LocalSession[] = [];
  for (let d = c.from; d <= c.through; d = addDaysIso(d, 1)) {
    const listed = c.special[d] ?? c.weekend[d];
    if (listed != null) {
      out.push({ date: d, open: listed[0], close: listed[1], break_start: listed[2], break_end: listed[3] });
      continue;
    }
    if (isWeekend(d) || closed.has(d)) continue;
    const era = eras.filter((e) => e.from <= d).at(-1);
    if (era == null) throw new Error(`${c.calendar_code}: weekday ${d} is before the first era (${eras[0]?.from})`);
    out.push({ date: d, open: era.open, close: era.close, break_start: era.break_start, break_end: era.break_end });
  }
  return out;
}

/** A local `HH:MM` on `ymd` in `timeZone` as the stored UTC instant (`2026-12-16T14:30:00Z`). */
export function sessionInstantUtc(ymd: string, hhmm: string, timeZone: string): string {
  const at = dateAtTimeZoneWallClock(ymd, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)), timeZone);
  return `${at.toISOString().slice(0, 19)}Z`;
}

export type StoredSession = { session_date: string; open_utc: string; close_utc: string; break_start_utc: string | null; break_end_utc: string | null };

export function storedSessions(c: MarketCalendar, timeZone: string): StoredSession[] {
  return expandMarketCalendar(c).map((s) => ({
    session_date: s.date,
    open_utc: sessionInstantUtc(s.date, s.open, timeZone),
    close_utc: sessionInstantUtc(s.date, s.close, timeZone),
    break_start_utc: s.break_start == null ? null : sessionInstantUtc(s.date, s.break_start, timeZone),
    break_end_utc: s.break_end == null ? null : sessionInstantUtc(s.date, s.break_end, timeZone),
  }));
}

export type SessionWindowChange = { added: string[]; removed: string[]; retimed: string[] };

/**
 * Replaces `market`'s sessions inside the calendar's window with the calendar's (its time zone
 * must be the market's) and widens the market's coverage to include the window; a window that
 * would leave a gap in the coverage throws. Returns the days whose session appeared, went or
 * moved. The caller holds the transaction.
 */
export function replaceMarketSessions(dbi: DatabaseType, market: string, c: MarketCalendar): SessionWindowChange {
  const row = dbi.prepare(`SELECT time_zone, covered_from, covered_through FROM markets WHERE id = ?`).get(market) as
    | { time_zone: string; covered_from: string | null; covered_through: string | null }
    | undefined;
  if (row == null) throw new Error(`market ${market} is not in the markets table`);
  if (row.time_zone !== c.time_zone) throw new Error(`${c.calendar_code}: the calendar's time zone ${c.time_zone} is not ${market}'s ${row.time_zone}`);
  if (row.covered_from != null && row.covered_through != null && (c.through < addDaysIso(row.covered_from, -1) || c.from > addDaysIso(row.covered_through, 1))) {
    throw new Error(`${c.calendar_code}: ${c.from}..${c.through} leaves a gap beside ${market}'s sessions ${row.covered_from}..${row.covered_through}`);
  }
  const next = storedSessions(c, c.time_zone);
  const before = new Map(
    (
      dbi
        .prepare(`SELECT session_date, open_utc, close_utc, break_start_utc, break_end_utc FROM market_sessions WHERE market = ? AND session_date BETWEEN ? AND ?`)
        .all(market, c.from, c.through) as StoredSession[]
    ).map((s) => [s.session_date, s])
  );
  const nextDays = new Set(next.map((s) => s.session_date));
  const added: string[] = [];
  const retimed: string[] = [];
  const removed = [...before.keys()].filter((d) => !nextDays.has(d)).sort();
  const del = dbi.prepare(`DELETE FROM market_sessions WHERE market = ? AND session_date = ?`);
  for (const d of removed) del.run(market, d);
  const upsert = dbi.prepare(
    `INSERT INTO market_sessions (market, session_date, open_utc, close_utc, break_start_utc, break_end_utc) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (market, session_date) DO UPDATE SET open_utc = excluded.open_utc, close_utc = excluded.close_utc,
       break_start_utc = excluded.break_start_utc, break_end_utc = excluded.break_end_utc`
  );
  for (const s of next) {
    const b = before.get(s.session_date);
    if (b == null) added.push(s.session_date);
    else if (b.open_utc === s.open_utc && b.close_utc === s.close_utc && b.break_start_utc === s.break_start_utc && b.break_end_utc === s.break_end_utc) continue;
    else retimed.push(s.session_date);
    upsert.run(market, s.session_date, s.open_utc, s.close_utc, s.break_start_utc, s.break_end_utc);
  }
  const from = row.covered_from == null || c.from < row.covered_from ? c.from : row.covered_from;
  const through = row.covered_through == null || c.through > row.covered_through ? c.through : row.covered_through;
  if (from !== row.covered_from || through !== row.covered_through) {
    dbi.prepare(`UPDATE markets SET covered_from = ?, covered_through = ? WHERE id = ?`).run(from, through, market);
  }
  return { added, removed, retimed };
}

const seedSchema = z.object({ library_version: z.string(), calendars: z.array(marketCalendarSchema).min(1) }).strict();

/** The committed reading (`sessionsSeed.json`) a fresh database, the tests and the demo start from. */
export function readSessionsSeed(): z.output<typeof seedSchema> {
  const file = new URL("./sessionsSeed.json", import.meta.url);
  return parseJsonWith(seedSchema, fs.readFileSync(file, "utf-8"), "marketCalendars/sessionsSeed.json");
}

/** The seed's calendar of a code; throws when the seed lacks it. */
export function seedCalendar(code: string): MarketCalendar {
  const c = readSessionsSeed().calendars.find((x) => x.calendar_code === code);
  if (c == null) throw new Error(`sessionsSeed.json has no ${code} calendar`);
  return c;
}

/**
 * Writes the sessions a new database starts with: every session-sourced market of `markets`, from
 * the seed's calendar of its code. `initSchema` (db.ts) runs it after the schema baseline's
 * reference rows and before its triggers, so the change log stays empty.
 */
export function seedMarketSessions(dbi: DatabaseType): void {
  const markets = dbi.prepare(`SELECT id, calendar_code FROM markets WHERE session_source = 'sessions' ORDER BY rowid`).all() as {
    id: string;
    calendar_code: string | null;
  }[];
  for (const m of markets) {
    if (m.calendar_code == null) throw new Error(`market ${m.id} trades on sessions but names no calendar`);
    replaceMarketSessions(dbi, m.id, seedCalendar(m.calendar_code));
  }
}
