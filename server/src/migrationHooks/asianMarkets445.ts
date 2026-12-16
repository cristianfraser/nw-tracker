import type { Database as DatabaseType } from "better-sqlite3";
import { replaceMarketSessions, seedCalendar } from "../marketCalendars/marketSessionsWrite.js";

type NewMarket = {
  id: string;
  calendar: string;
  open: string;
  close: string;
  grace: number;
  eodDue: string;
  country: string;
};

/**
 * Migration 445: KRW, JPY and HKD (`on_demand`, each with its Yahoo USD pair), the `seoul`, `tokyo`
 * and `hong_kong` markets on their exchange_calendars sessions, and their Yahoo time zones.
 * - Each market labels a price by its own session day (`day_basis` `session`) and throws outside its
 *   sessions on file (`past_coverage` `throw`): a session that opens in the Chile evening is dated
 *   the next day (decision B1).
 * - The end-of-day run reads dividends with the closes, and settles a close from the chart meta
 *   while the day's bar has none (`eod_meta_close`: 000660.KS prints a null bar after the bell).
 * - Hong Kong's closing auction runs to 16:10, so its session counts as closed from 16:10.
 */
export function runAsianMarkets445(dbi: DatabaseType): void {
  const currency = dbi.prepare(
    `INSERT INTO currencies (code, symbol, minor_digits, tier, yahoo_pair_symbol, pair_base, pair_quote, symbol_after, display_digits)
     VALUES (?, ?, ?, 'on_demand', ?, 'usd', ?, 0, NULL)`
  );
  currency.run("krw", "₩", 0, "KRW=X", "krw");
  currency.run("jpy", "¥", 0, "JPY=X", "jpy");
  currency.run("hkd", "HK$", 2, "HKD=X", "hkd");

  const markets: NewMarket[] = [
    { id: "seoul", calendar: "XKRX", open: "09:00", close: "15:30", grace: 1, eodDue: "15:45", country: "KR" },
    { id: "tokyo", calendar: "XTKS", open: "09:00", close: "15:30", grace: 1, eodDue: "15:45", country: "JP" },
    { id: "hong_kong", calendar: "XHKG", open: "09:30", close: "16:00", grace: 10, eodDue: "16:20", country: "HK" },
  ];
  const insert = dbi.prepare(
    `INSERT INTO markets (id, time_zone, calendar_code, day_basis, session_source, holiday_calendar, open_local, close_local,
       close_grace_minutes, eod_due_local, off_hours_quotes, country, eod_dividends, eod_meta_close, eod_currency_check,
       past_coverage, covered_from, covered_through)
     VALUES (?, ?, ?, 'session', 'sessions', NULL, ?, ?, ?, ?, 0, ?, 1, 1, 0, 'throw', ?, ?)`
  );
  const zone = dbi.prepare(`INSERT INTO market_yahoo_zones (time_zone, market) VALUES (?, ?)`);
  for (const m of markets) {
    const cal = seedCalendar(m.calendar);
    insert.run(m.id, cal.time_zone, m.calendar, m.open, m.close, m.grace, m.eodDue, m.country, cal.from, cal.through);
    replaceMarketSessions(dbi, m.id, cal);
    zone.run(cal.time_zone, m.id);
  }
}
