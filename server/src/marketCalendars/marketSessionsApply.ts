/**
 * The exchanges' sessions (`calendar.sessions`, docs/history/market-data-model-plan.md phase 3): each
 * calendar's window replaces the sessions of every market whose `calendar_code` it is
 * (`replaceMarketSessions`), in the receiver's transaction. A calendar no market uses is listed,
 * never stored (Seoul, Tokyo and Hong Kong are read before their markets exist). The NYSE's closed
 * weekdays must be the NYSE holidays on file (`holidays`, the other library) inside both windows:
 * a disagreement is a conflict and nothing is written. Every session added, removed or retimed is
 * listed in one keyless notification. A session-sourced market whose sessions end within a year of
 * the read is a condition ({@link marketSessionsCoverageConditionKey}), resolved by a read that
 * carries them further.
 */
import type { MarketSessionsApplyDetails, MarketSessionsPayload } from "nw-tracker-contracts";
import { db } from "../db.js";
import { hasOpenAppMessage, insertAppMessage, openAppMessageKeys, resolveAppMessages } from "../appMessages.js";
import { chileCalendarAddDays, chileWallClockAt } from "../chileDate.js";
import { IngestConflict } from "../ingestReceiver.js";
import { expandMarketCalendar, replaceMarketSessions } from "./marketSessionsWrite.js";

export const MARKET_SESSIONS_COVERAGE_TITLE = "Market sessions end soon";
const COVERAGE_KEY_PREFIX = "market-sessions:";
/** A market's sessions must reach this many days past the read. */
const COVERAGE_AHEAD_DAYS = 365;

/** The condition of a market whose stored sessions end within a year. */
export function marketSessionsCoverageConditionKey(market: string): string {
  return `${COVERAGE_KEY_PREFIX}${market}`;
}

/** Calendars whose closed weekdays the stored holidays of another source must agree with. */
const HOLIDAY_CROSS_CHECK: Readonly<Record<string, string>> = { XNYS: "nyse" };

function crossCheckHolidays(c: MarketSessionsPayload["calendars"][number]): void {
  const calendar = HOLIDAY_CROSS_CHECK[c.calendar_code];
  if (calendar == null) return;
  const cover = db.prepare(`SELECT covered_from_year, covered_through_year FROM holiday_calendars WHERE code = ?`).get(calendar) as
    | { covered_from_year: number; covered_through_year: number }
    | undefined;
  if (cover == null) return;
  const from = [c.from, `${cover.covered_from_year}-01-01`].sort()[1]!;
  const through = [c.through, `${cover.covered_through_year}-12-31`].sort()[0]!;
  if (from > through) return;
  const sessions = new Set(expandMarketCalendar(c).map((s) => s.date));
  const holidays = new Set(
    (db.prepare(`SELECT date FROM holidays WHERE calendar = ? AND date BETWEEN ? AND ?`).all(calendar, from, through) as { date: string }[]).map((r) => r.date)
  );
  const closedOnly: string[] = [];
  const holidayTrades: string[] = [];
  for (let d = from; d <= through; d = chileCalendarAddDays(d, 1)) {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    if (!sessions.has(d) && !holidays.has(d)) closedOnly.push(d);
    if (sessions.has(d) && holidays.has(d)) holidayTrades.push(d);
  }
  if (closedOnly.length || holidayTrades.length) {
    const message = `${c.calendar_code} disagrees with the ${calendar} holidays: closed but no holiday ${closedOnly.join(" ") || "—"}; a holiday but trading ${holidayTrades.join(" ") || "—"}`;
    throw new IngestConflict(message, [{ at: `holidays:${calendar}`, fields: ["date"], message }]);
  }
}

export function applyMarketSessions(p: MarketSessionsPayload): MarketSessionsApplyDetails {
  const changes: MarketSessionsApplyDetails["changes"] = [];
  const unused: string[] = [];
  for (const c of p.calendars) {
    crossCheckHolidays(c);
    const markets = db.prepare(`SELECT id, session_source FROM markets WHERE calendar_code = ? ORDER BY id`).all(c.calendar_code) as {
      id: string;
      session_source: string;
    }[];
    if (markets.length === 0) unused.push(c.calendar_code);
    for (const m of markets) {
      if (m.session_source !== "sessions") throw new Error(`calendar.sessions: market ${m.id} (${c.calendar_code}) does not take its days from stored sessions`);
      const change = replaceMarketSessions(db, m.id, c);
      if (change.added.length || change.removed.length || change.retimed.length) changes.push({ market: m.id, ...change });
    }
  }
  if (changes.length) {
    const list = (label: string, days: string[]) => (days.length ? `${label} ${days.length > 12 ? `${days.slice(0, 12).join(" ")} … (${days.length})` : days.join(" ")}` : "");
    insertAppMessage(
      "notification",
      "Market sessions changed",
      changes.map((c) => `${c.market}: ${[list("added", c.added), list("removed", c.removed), list("retimed", c.retimed)].filter(Boolean).join("; ")}`).join("\n")
    );
  }

  const readDay = chileWallClockAt(new Date(p.read_at)).ymd;
  const needed = chileCalendarAddDays(readDay, COVERAGE_AHEAD_DAYS);
  const sessionMarkets = db.prepare(`SELECT id, covered_through FROM markets WHERE session_source = 'sessions' ORDER BY id`).all() as { id: string; covered_through: string }[];
  const keys = new Set<string>();
  for (const m of sessionMarkets) {
    const key = marketSessionsCoverageConditionKey(m.id);
    keys.add(key);
    if (m.covered_through >= needed) resolveAppMessages(key);
    else if (!hasOpenAppMessage(key)) {
      insertAppMessage(
        "notification",
        MARKET_SESSIONS_COVERAGE_TITLE,
        `${m.id}'s sessions are on file through ${m.covered_through}; past that day the app cannot tell when it trades. The calendar read of ${readDay} did not carry them past ${needed}.`,
        { conditionKey: key }
      );
    }
  }
  for (const key of openAppMessageKeys(COVERAGE_KEY_PREFIX)) if (!keys.has(key)) resolveAppMessages(key);
  return { changes, unused_calendars: unused };
}
