import { chileCalendarAddDays, chileWallClockAt, dateAtTimeZoneWallClock } from "./chileDate.js";
import { noteLiveFxRead } from "./cacheDependencies.js";
import { db } from "./db.js";
import { NoPriceForDayError } from "./noPriceForDayError.js";
import { LIVE_FX_SYMBOL } from "./liveMarketQuotesConfig.js";

/**
 * The dólar observado frame — the fx a Fintual cuota actually embeds.
 *
 * Fintual values Risky Norris for day D with day D's US closes and day D's CHILEAN INTERBANK
 * fx: the Banco Central «dólar observado» published on the next bank business day is the
 * weighted average of day D's interbank trades (the market closes 14:00 Chile). Yahoo's CLP=X
 * close is a single print at 17:05 New York, three to four hours after that market closed, so
 * valuing the proxy with it carried every late-afternoon peso move into today and out again
 * tomorrow. Measured 2026-09-11 over 66 sessions: US closes × observado(D+1)/observado(D)
 * reproduces the official cuota return with 18 bp rmse (corr 0,990), US closes × Yahoo close
 * 31 bp (err↔fx corr −0,41, lag-1 autocorr −0,28); every lag-1 price variant was uncorrelated.
 *
 * `fx_daily_bcentral` rows are keyed by PUBLICATION date, so day D's frame value is the first
 * row dated after D. Until it is published (D itself, or D-1 before the evening `sbif_usd` or `sii_observado`
 * sync) the best estimate is the running average of the live USD/CLP prints (`live_market_quotes`, the same rows
 * `pairRateOnOrBefore` reads) inside D's interbank window (2026-09-09: window average 925,55 vs the observado published next morning 925,97),
 * and with no prints yet the frame's most recent observation on an earlier day — yesterday's
 * window estimate while yesterday's publication is pending too, else the last published
 * observado — the same on-or-before convention every other series uses (carrying the last
 * PUBLISHED row instead would pair today's basket with the interbank fx of two sessions ago:
 * 2026-09-11 00:40 read −119 bp against the official 09-10 cuota that way). A row missing where
 * one was due is a data gap and throws; the caller must not guess a frame.
 */
const CHILE_TZ = "America/Santiago";
export const INTERBANK_WINDOW_START_CHILE = { hour: 9, minute: 0 } as const;
export const INTERBANK_WINDOW_END_CHILE = { hour: 14, minute: 0 } as const;
/** Prints needed before a running window average counts as an estimate (5-min poll ⇒ ~15 min). */
export const INTERBANK_WINDOW_MIN_PRINTS = 3;
/** A publication further than this after `ymd` is a series gap, never "the next one". */
export const OBSERVADO_PUBLICATION_MAX_LAG_DAYS = 7;
/** With nothing published after `ymd`, the last row must be at most this old or the sync is stale. */
export const OBSERVADO_PENDING_MAX_STALE_DAYS = 7;

export type ObservadoFrameFx = {
  clp_per_usd: number;
  /**
   * published: the observado printed after `ymd` (day `ymd`'s interbank average);
   * interbank_window: running average of live USD/CLP prints inside `ymd`'s interbank window
   * (publication pending); carry: the frame's most recent observation on an earlier day
   * (pending, no prints on `ymd` yet).
   */
  source: "published" | "interbank_window" | "carry";
  /** Publication date of the observado row used, or the day whose window average was used. */
  as_of: string;
};

const stmtFirstPublishedAfter = db.prepare(
  `SELECT date, clp_per_usd FROM fx_daily_bcentral WHERE date > ? ORDER BY date ASC LIMIT 1`
);
const stmtLatestPublishedOnOrBefore = db.prepare(
  `SELECT date, clp_per_usd FROM fx_daily_bcentral WHERE date <= ? ORDER BY date DESC LIMIT 1`
);
const stmtWindowPrints = db.prepare(
  `SELECT AVG(value) AS avg, COUNT(*) AS n FROM live_market_quotes
   WHERE symbol = ? AND kind = 'fx' AND fetched_at >= ? AND fetched_at <= ?`
);

type ObservadoRow = { date: string; clp_per_usd: number };

function validRow(row: ObservadoRow | undefined): ObservadoRow | null {
  if (row == null || !Number.isFinite(row.clp_per_usd) || row.clp_per_usd <= 0) return null;
  return row;
}

/**
 * Instants bounding day `ymd`'s interbank window (Chile wall clock), the end capped at `now`, and
 * whether the window had closed at `now`.
 */
export function interbankWindowBounds(ymd: string, now: Date): { start: Date; end: Date; closed: boolean } {
  const start = dateAtTimeZoneWallClock(
    ymd,
    INTERBANK_WINDOW_START_CHILE.hour,
    INTERBANK_WINDOW_START_CHILE.minute,
    CHILE_TZ
  );
  const close = dateAtTimeZoneWallClock(
    ymd,
    INTERBANK_WINDOW_END_CHILE.hour,
    INTERBANK_WINDOW_END_CHILE.minute,
    CHILE_TZ
  );
  const closed = now.getTime() >= close.getTime();
  return { start, end: closed ? close : now, closed };
}

/**
 * A live CLP=X print written at `at` enters that Chile day's interbank-window average
 * ({@link interbankWindowAverageClpPerUsd} averages every row, a re-stamp at an unchanged price
 * included), so the write moves what the observado frame reads even when the price did not
 * move. The writer reports such a print as a change of the live dollar, or figures cached
 * before it keep the old average while ones built after read the new one (2026-11-26: the APV
 * rows and the retirement card a few dozen pesos apart, the value map refused).
 */
export function printEntersInterbankWindow(at: Date): boolean {
  const { start, end } = interbankWindowBounds(chileWallClockAt(at).ymd, at);
  return at.getTime() >= start.getTime() && end.getTime() === at.getTime();
}

const stmtLatestPublicationDate = db.prepare(`SELECT MAX(date) AS date FROM fx_daily_bcentral`);

/**
 * The interbank windows (whole, 09:00–14:00 Chile) whose live prints the frame may still
 * average: every day from the newest publication on (a day with no observado published after
 * it is pending, {@link observadoFrameFxForDay}), at most {@link OBSERVADO_PENDING_MAX_STALE_DAYS}
 * + 1 days before `now`'s Chile day (beyond that the frame throws). The live-quotes prune keeps
 * these prints whatever their age: a pending day's frame is their average, so deleting them
 * moves it with nothing announced (2026-12-09: 12-07's observado was published only after the
 * 12-08 holiday, the prune took 12-07's prints from 09:00 to 14:00, the APV rows and the
 * retirement card drifted apart and the value map refused). Empty with nothing published.
 */
export function pendingInterbankWindows(now: Date): { start: Date; end: Date }[] {
  const latest = (stmtLatestPublicationDate.get() as { date: string | null } | undefined)?.date ?? null;
  if (latest == null) return [];
  const today = chileWallClockAt(now).ymd;
  const floor = chileCalendarAddDays(today, -(OBSERVADO_PENDING_MAX_STALE_DAYS + 1));
  const windows: { start: Date; end: Date }[] = [];
  for (let day = latest > floor ? latest : floor; day <= today; day = chileCalendarAddDays(day, 1)) {
    windows.push({
      start: dateAtTimeZoneWallClock(day, INTERBANK_WINDOW_START_CHILE.hour, INTERBANK_WINDOW_START_CHILE.minute, CHILE_TZ),
      end: dateAtTimeZoneWallClock(day, INTERBANK_WINDOW_END_CHILE.hour, INTERBANK_WINDOW_END_CHILE.minute, CHILE_TZ),
    });
  }
  return windows;
}

/**
 * Running average of the live CLP=X prints inside day `ymd`'s interbank window, up to `now`.
 *
 * A live input only while the window has not closed at `now`: until then a print can still enter
 * it. A closed window's average is evidence on file — every print is its own inserted row, never
 * rewritten, and the prune keeps a pending day's prints (`pendingInterbankWindows`) — so a past
 * day's figure built on it (a Friday read over the weekend, whose observado lands on Monday) may
 * sit in the history tier; the observado's arrival is a logged write that drops it.
 */
export function interbankWindowAverageClpPerUsd(
  ymd: string,
  now: Date
): { clp_per_usd: number; prints: number } | null {
  const { start, end, closed } = interbankWindowBounds(ymd, now);
  // Reported before the window check: a figure built before the window opened must go with the
  // first tick that moves the rate inside it (`cacheDependencies.ts`).
  if (!closed) noteLiveFxRead(LIVE_FX_SYMBOL);
  if (end.getTime() <= start.getTime()) return null;
  const row = stmtWindowPrints.get(LIVE_FX_SYMBOL, start.toISOString(), end.toISOString()) as
    | { avg: number | null; n: number }
    | undefined;
  if (row == null || row.n < INTERBANK_WINDOW_MIN_PRINTS || row.avg == null) return null;
  if (!Number.isFinite(row.avg) || row.avg <= 0) return null;
  return { clp_per_usd: row.avg, prints: row.n };
}

/** The dólar observado frame fx for day `ymd` — see the module doc for the three sources. */
export function observadoFrameFxForDay(ymd: string, now: Date = new Date()): ObservadoFrameFx {
  const published = publishedFrameFx(ymd);
  if (published != null) return published;

  // Nothing published after ymd yet: today, or a recent day whose publication the evening
  // dólar observado sync (sbif_usd or sii_observado) has not landed. The last published row bounds how recent "pending" may be.
  const head = validRow(stmtLatestPublishedOnOrBefore.get(ymd) as ObservadoRow | undefined);
  if (head == null) {
    throw new NoPriceForDayError(ymd, `observado frame ${ymd}: no fx_daily_bcentral row on or before ${ymd}`);
  }
  if (head.date < chileCalendarAddDays(ymd, -OBSERVADO_PENDING_MAX_STALE_DAYS)) {
    throw new Error(
      `observado frame ${ymd}: dólar observado series ends ${head.date} — the dólar observado sync is stale (sbif_usd, or sii_observado without a Banco Central account)`
    );
  }
  return pendingFrameFx(ymd, now, head);
}

/** Route 1: the observado published after `ymd`, when it exists (a wide gap throws). */
function publishedFrameFx(ymd: string): ObservadoFrameFx | null {
  const next = validRow(stmtFirstPublishedAfter.get(ymd) as ObservadoRow | undefined);
  if (next == null) return null;
  if (next.date > chileCalendarAddDays(ymd, OBSERVADO_PUBLICATION_MAX_LAG_DAYS)) {
    throw new Error(
      `observado frame ${ymd}: no dólar observado published within ${OBSERVADO_PUBLICATION_MAX_LAG_DAYS} days after it (next row ${next.date}) — fx_daily_bcentral gap: run the sbif_usd backfill, or sync sii_observado without a Banco Central account`
    );
  }
  return { clp_per_usd: next.clp_per_usd, source: "published", as_of: next.date };
}

/**
 * Routes 2 and 3 for a day whose publication is pending: this day's window average, else the
 * most recent observation on an earlier day — walking back one day at a time, each earlier day
 * either publishes (route 1, always true once the walk passes `head.date`) or contributes its
 * own window average. `head` is the last published row on or before the original day, so the
 * walk is bounded by the staleness guard already applied to it.
 */
function pendingFrameFx(ymd: string, now: Date, head: ObservadoRow): ObservadoFrameFx {
  const window = interbankWindowAverageClpPerUsd(ymd, now);
  if (window != null) {
    return { clp_per_usd: window.clp_per_usd, source: "interbank_window", as_of: ymd };
  }
  let day = ymd;
  for (let i = 0; i <= OBSERVADO_PENDING_MAX_STALE_DAYS + 1; i++) {
    day = chileCalendarAddDays(day, -1);
    const published = publishedFrameFx(day);
    if (published != null) {
      return { clp_per_usd: published.clp_per_usd, source: "carry", as_of: published.as_of };
    }
    const earlier = interbankWindowAverageClpPerUsd(day, now);
    if (earlier != null) {
      return { clp_per_usd: earlier.clp_per_usd, source: "carry", as_of: day };
    }
  }
  // Unreachable while the staleness guard holds (the walk passes head.date within the bound).
  return { clp_per_usd: head.clp_per_usd, source: "carry", as_of: head.date };
}
