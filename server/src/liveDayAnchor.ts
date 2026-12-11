import { accountProfileOptional } from "./accountProfile.js";
import { noteDayAnchorRead } from "./cacheDependencies.js";
import { chileWallClockAt } from "./chileDate.js";
import { equityMarketKind, santiagoDisplaySessionYmd } from "./equityQuote.js";
import { londonDisplaySessionYmd } from "./londonSession.js";
import { nyseDisplaySessionYmd } from "./nyseSession.js";
import { priorCalendarDayYmd } from "./periodAnchorDates.js";

/**
 * The live «Día» (docs/live-day-anchor-plan.md): the change of the market's regular session,
 * rolling at the market's open. One seam for every reader of a live day (the dashboard rows and
 * bucket totals, the 1D cells, the proxy basket's day tile).
 *
 * - An account holding a stock (or an option on one) follows its exchange: its live day is its
 *   display session — today's from the open, before it (and on a closed day) the last session —
 *   and it starts at the close of the calendar day before that session, so before the open
 *   «Día» is the last session's change, exactly the daily series' P/L of that session.
 * - Everything else (cash, cards, the mortgage, book marks, fund cuotas, coins) follows the
 *   Chile day: it starts at Chile yesterday.
 *
 * A group's day is the sum of its members' own windows. History (the daily series, months,
 * years) is untouched: this only says where today's live figure starts.
 */

/** The market whose session sets an account's live day; `chile_day` = the Chile calendar day. */
export type DayMarket = "nyse" | "santiago" | "london" | "chile_day";

/**
 * The account's day market: a stock's (or an option's underlying's) exchange; every other
 * holding follows the Chile day.
 */
export function dayMarketOf(accountId: number): DayMarket {
  const holding = accountProfileOptional(accountId)?.holding;
  if (holding == null) return "chile_day";
  const ticker = holding.kind === "stock" ? holding.ticker : holding.kind === "option" ? holding.underlying : null;
  if (ticker == null) return "chile_day";
  const kind = equityMarketKind(ticker);
  return kind === "crypto24" ? "chile_day" : kind;
}

/** The session `market`'s live day reads at `now` (Chile today for the Chile day). */
export function liveDaySessionYmd(market: DayMarket, now: Date = new Date()): string {
  // A market's live day rolls at its open: what read it is dropped then (`marketSessionEdges.ts`).
  // The Chile day rolls at midnight, with every cache.
  if (market !== "chile_day") noteDayAnchorRead(market);
  const today = chileWallClockAt(now).ymd;
  const session = sessionOf(market, now, today);
  if (session > today) throw new Error(`live day: ${market} session ${session} is after Chile today ${today}`);
  return session;
}

function sessionOf(market: DayMarket, now: Date, today: string): string {
  switch (market) {
    case "chile_day":
      return today;
    case "nyse":
      return nyseDisplaySessionYmd(now);
    case "london":
      return londonDisplaySessionYmd(now);
    case "santiago":
      return santiagoDisplaySessionYmd(now);
  }
}

/** The anchor of `market` at `now`: the calendar day before its live day's session. */
export function liveDayAnchorYmdForMarket(market: DayMarket, now: Date = new Date()): string {
  return priorCalendarDayYmd(liveDaySessionYmd(market, now));
}

/** The account's live day anchor at `now`. */
export function liveDayAnchorYmd(accountId: number, now: Date = new Date()): string {
  return liveDayAnchorYmdForMarket(dayMarketOf(accountId), now);
}

/**
 * The day whose rate converts the account's today value: until its market opens (its live day's
 * session is before Chile today) the session's stored rate, so before the open the account shows
 * its last session's value in every unit and «Día» equals that session's P/L; from the open on,
 * Chile today (the live rate while the fx day is open). A Chile-day account always converts today.
 */
export function liveDayConversionYmd(accountId: number, now: Date = new Date()): string {
  return liveDaySessionYmd(dayMarketOf(accountId), now);
}
