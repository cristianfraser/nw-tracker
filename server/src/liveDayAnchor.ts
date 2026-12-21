import { accountProfileOptional } from "./accountProfile.js";
import { noteDayAnchorRead } from "./cacheDependencies.js";
import { chileCalendarAddDays, chileWallClockAt } from "./chileDate.js";
import { equityMarketKind } from "./equityQuote.js";
import { priorCalendarDayYmd } from "./periodAnchorDates.js";
import { isRiskyNorrisProxyMtmSeries } from "./riskyNorrisProxyMtm.js";
import { heldProxyValuationDayYmd } from "./rnProxyValuationDay.js";
import { NYSE, marketDisplaySessionYmd, requireMarket, type MarketId } from "./marketSession.js";

/**
 * The live «Día» (docs/history/live-day-anchor-plan.md): the change of the market's regular session,
 * rolling at the market's open. One seam for every reader of a live day (the dashboard rows and
 * bucket totals, the 1D cells, the proxy basket's day tile).
 *
 * - An account holding a stock (or an option on one) follows its exchange: its live day is its
 *   display session — today's from the open, before it (and on a closed day) the last session —
 *   and it starts at the close of the calendar day before that session, so before the open
 *   «Día» is the last session's change, exactly the daily series' P/L of that session.
 * - A fund valued through the Risky Norris proxy (its declared series, whether or not the proxy
 *   is in force right now) follows the proxy's valuation day (`heldProxyValuationDayYmd`: an NYSE
 *   session from its open, an fx-only day — a US holiday Chile works — from its first interbank
 *   prints, else the valuation day before), the day its today value and the watchlist chip show.
 * - Everything else (cash, cards, the mortgage, book marks, other fund cuotas, coins) follows the
 *   Chile day: it starts at Chile yesterday.
 *
 * A group's day is the sum of its members' own windows. History (the daily series, months,
 * years) is untouched: this only says where today's live figure starts.
 */

/**
 * The market whose session sets an account's live day: a `markets` id with a calendar, the Risky
 * Norris proxy, or `chile_day` = the Chile calendar day.
 */
export type DayMarket = MarketId | "rn_proxy" | "chile_day";

/**
 * The account's day market: a stock's (or an option's underlying's) exchange; every other
 * holding follows the Chile day.
 */
export function dayMarketOf(accountId: number): DayMarket {
  const profile = accountProfileOptional(accountId);
  if (profile == null) return "chile_day";
  const q = profile.quantity;
  if (q.kind === "fintual_goal") return isRiskyNorrisProxyMtmSeries(q.seriesKey) ? "rn_proxy" : "chile_day";
  const holding = profile.holding;
  const ticker = holding.kind === "stock" ? holding.ticker : holding.kind === "option" ? holding.underlying : null;
  if (ticker == null) return "chile_day";
  const market = equityMarketKind(ticker);
  return requireMarket(market).session_source === "always" ? "chile_day" : market;
}

/** The session `market`'s live day reads at `now` (Chile today for the Chile day). */
export function liveDaySessionYmd(market: DayMarket, now: Date = new Date()): string {
  // A market's live day rolls at its open: what read it is dropped then (`marketSessionEdges.ts`).
  // The proxy's rolls at the NYSE open, or on an fx-only day with the first interbank prints,
  // which its reader reports as a live dollar read. The Chile day rolls at midnight, with every cache.
  if (market === "rn_proxy") noteDayAnchorRead(NYSE);
  else if (market !== "chile_day") noteDayAnchorRead(market);
  const today = chileWallClockAt(now).ymd;
  const session = sessionOf(market, now, today);
  // A market east of Chile opens tomorrow's session in the Chile evening (Seoul at 21:00): its live
  // day is then dated the next calendar day (decision B1), never further.
  if (session > chileCalendarAddDays(today, 1)) throw new Error(`live day: ${market} session ${session} is more than a day after Chile today ${today}`);
  return session;
}

function sessionOf(market: DayMarket, now: Date, today: string): string {
  switch (market) {
    case "chile_day":
      return today;
    case "rn_proxy": {
      const day = heldProxyValuationDayYmd(now);
      if (day == null) throw new Error(`live day: no Risky Norris proxy valuation day at ${now.toISOString()}`);
      return day;
    }
    default:
      return marketDisplaySessionYmd(market, now);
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
  const session = liveDaySessionYmd(dayMarketOf(accountId), now);
  const today = chileWallClockAt(now).ymd;
  // A session dated after Chile today (one that opened in the Chile evening) converts today.
  return session > today ? today : session;
}
