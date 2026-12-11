import { accountProfileOptional } from "./accountProfile.js";
import { chileWallClockAt } from "./chileDate.js";
import { equityMarketKind } from "./equityQuote.js";
import { priorCalendarDayYmd } from "./periodAnchorDates.js";

/**
 * The live «Día» anchor (docs/live-day-anchor-plan.md): the day whose close a live day figure
 * starts from. One seam for every reader of a live day (the dashboard rows and bucket totals,
 * the 1D cells, the proxy basket's day tile), so the rule changes in one place.
 *
 * Every account reads its own anchor; a group's day is the sum of its members' own windows.
 */

/** The market whose session sets an account's live day; `chile_day` = the Chile calendar day. */
export type DayMarket = "nyse" | "santiago" | "london" | "chile_day";

/**
 * The account's day market: a stock's (or an option's underlying's) exchange; every other
 * holding — cash, cards, the mortgage, book marks, fund cuotas, coins — follows the Chile day.
 */
export function dayMarketOf(accountId: number): DayMarket {
  const holding = accountProfileOptional(accountId)?.holding;
  if (holding == null) return "chile_day";
  const ticker = holding.kind === "stock" ? holding.ticker : holding.kind === "option" ? holding.underlying : null;
  if (ticker == null) return "chile_day";
  const kind = equityMarketKind(ticker);
  return kind === "crypto24" ? "chile_day" : kind;
}

/** The anchor of `market` at `now`. */
export function liveDayAnchorYmdForMarket(_market: DayMarket, now: Date = new Date()): string {
  return priorCalendarDayYmd(chileWallClockAt(now).ymd);
}

/** The account's live day anchor at `now`. */
export function liveDayAnchorYmd(accountId: number, now: Date = new Date()): string {
  return liveDayAnchorYmdForMarket(dayMarketOf(accountId), now);
}
