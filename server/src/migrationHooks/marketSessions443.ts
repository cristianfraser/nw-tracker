import type { Database as DatabaseType } from "better-sqlite3";
import { replaceMarketSessions, seedCalendar } from "../marketCalendars/marketSessionsWrite.js";

/**
 * Migration 443: the NYSE and London trade on the sessions the exchange_calendars library lists
 * (`sessionsSeed.json`, 2015–2030). The NYSE was holiday-sourced at fixed 09:30–16:00; it becomes
 * session-sourced (early closes at 13:00); outside its sessions a weekday trades at 09:30–16:00, as
 * outside its holiday list before. London's 2023–2027 list grows to 2015–2030 and its
 * 24 / 31 December sessions close at 12:30.
 */
export function runMarketSessions443(dbi: DatabaseType): void {
  const nyse = seedCalendar("XNYS");
  dbi
    .prepare(
      `UPDATE markets SET session_source = 'sessions', holiday_calendar = NULL, covered_from = ?, covered_through = ? WHERE id = 'nyse'`
    )
    .run(nyse.from, nyse.through);
  replaceMarketSessions(dbi, "nyse", nyse);
  replaceMarketSessions(dbi, "london", seedCalendar("XLON"));
}
