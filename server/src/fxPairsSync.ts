/**
 * The currency pairs loaded through `currencies` (migration 312): each core currency with a Yahoo
 * pair symbol (EUR: `EURUSD=X`, EUR/USD) gets its daily history in `fx_rates` from the portfolio's
 * start, and its close each fx day. Write-once, like `fx_daily`: a stored day is never revised (a
 * Yahoo daily bar's close disagrees with its intraday feed; the first observation stands). Weekend
 * bars are dropped (Yahoo labels its week-open bar by the New York date it starts on, a Sunday).
 * Yahoo stamps these bars at 00:00 London, so a bar is the London day's: due — and stored — only
 * once that London day has ended (the bar of a day still trading is an unfinished close, and rows
 * are write-once). The sync wakes ten minutes after London midnight.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { db } from "./db.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { fetchYahooDailyCloses, type EodCloseSeries } from "./equityYahooEod.js";
import { isWeekendYmd } from "./marketHolidays.js";
import { portfolioStartYmd } from "./portfolioStart.js";
import { wallClockIn } from "./marketSession.js";

export type LoadedPair = { code: string; base: string; quote: string; yahoo_symbol: string };

/**
 * The pairs `currencies` says to load: every core currency's, and every other currency's once an
 * instrument quotes in it (`market_symbols`: a Korean stock brings USD/KRW).
 */
export function loadedFxPairs(): LoadedPair[] {
  return (
    db
      .prepare(
        `SELECT code, pair_base AS base, pair_quote AS quote, yahoo_pair_symbol AS yahoo_symbol
           FROM currencies
          WHERE yahoo_pair_symbol IS NOT NULL
            AND (tier = 'core' OR code IN (SELECT quote_currency FROM market_symbols WHERE quote_currency IS NOT NULL))
          ORDER BY code`
      )
      .all() as LoadedPair[]
  );
}

const selLatest = db.prepare(`SELECT MAX(date) AS d FROM fx_rates WHERE base = ? AND quote = ?`);
const selFirst = db.prepare(`SELECT MIN(date) AS d FROM fx_rates WHERE base = ? AND quote = ?`);
const insRate = db.prepare(
  `INSERT OR IGNORE INTO fx_rates (base, quote, date, mid, source) VALUES (?, ?, ?, ?, ?)`
);

export function latestFxPairDate(p: Pick<LoadedPair, "base" | "quote">): string | null {
  return (selLatest.get(p.base, p.quote) as { d: string | null }).d;
}

/** The newest London weekday that has ended: the last bar a pair can have. */
export function fxPairDueYmd(now: Date = new Date()): string {
  let d = chileCalendarAddDays(wallClockIn("Europe/London", now).ymd, -1);
  while (isWeekendYmd(d)) d = chileCalendarAddDays(d, -1);
  return d;
}

/** Ten minutes after the next London midnight. */
export function fxPairsNextSync(now: Date = new Date()): { ymd: string; hour: number; minute: number; timeZone: "Europe/London" } {
  return { ymd: chileCalendarAddDays(wallClockIn("Europe/London", now).ymd, 1), hour: 0, minute: 10, timeZone: "Europe/London" };
}

/** Every loaded pair has its due day (and its history from the portfolio start). */
export function fxPairsCaughtUp(now: Date = new Date()): boolean {
  const due = fxPairDueYmd(now);
  const start = portfolioStartYmd();
  return loadedFxPairs().every((p) => {
    const first = (selFirst.get(p.base, p.quote) as { d: string | null }).d;
    const latest = latestFxPairDate(p);
    return first != null && first <= nextWeekdayOnOrAfter(start) && latest != null && latest >= due;
  });
}

export function isFxPairsStale(opts?: { force?: boolean; now?: Date }): boolean {
  if (opts?.force) return true;
  return !fxPairsCaughtUp(opts?.now ?? new Date());
}

function nextWeekdayOnOrAfter(ymd: string): string {
  let d = ymd;
  while (isWeekendYmd(d)) d = addDaysIso(d, 1);
  return d;
}

export type FxPairsSyncResult = { pairs: { code: string; inserted: number; latest: string | null }[] };

type FxPairsSyncOptions = {
  now?: Date;
  dryRun?: boolean;
  /** The first day to load (default the portfolio start; the demo loader passes its own). */
  fromYmd?: string;
  /** The last day to store (default the newest ended London weekday). */
  throughYmd?: string;
};

/**
 * Fetch and store what each loaded pair is missing: the whole history from the portfolio start
 * when the pair has none, else the days after its latest row, capped at the due fx day (a forced
 * run before the day end never stores the in-progress bar). A close that is not a positive number
 * throws (a source change must surface), after the other pairs are stored.
 */
export async function syncFxPairsFromYahoo(opts?: FxPairsSyncOptions): Promise<FxPairsSyncResult> {
  const { pairs, failure } = (await fetchFxPairsSync(opts))();
  if (failure) throw failure;
  return { pairs };
}

/**
 * The fetches of {@link syncFxPairsFromYahoo}; the returned function writes the rows. A pair that
 * fails, in its fetch or its rows, stores nothing and is the result's `failure`; the others are kept.
 */
export async function fetchFxPairsSync(
  opts?: FxPairsSyncOptions
): Promise<() => FxPairsSyncResult & { failure: Error | null }> {
  const now = opts?.now ?? new Date();
  const start = opts?.fromYmd ?? portfolioStartYmd();
  const dueByLondon = fxPairDueYmd(now);
  const due = opts?.throughYmd && opts.throughYmd < dueByLondon ? opts.throughYmd : dueByLondon;
  const failures: Error[] = [];
  const failed = (e: unknown) => failures.push(e instanceof Error ? e : new Error(String(e)));
  const fetched: { pair: LoadedPair; series: EodCloseSeries }[] = [];
  for (const p of loadedFxPairs()) {
    const latest = latestFxPairDate(p);
    const first = (selFirst.get(p.base, p.quote) as { d: string | null }).d;
    const fromYmd = first == null || first > start ? start : latest!;
    const period1 = Math.floor(new Date(`${fromYmd}T00:00:00Z`).getTime() / 1000) - 3 * 86400;
    const period2 = Math.floor(now.getTime() / 1000) + 86400;
    try {
      fetched.push({ pair: p, series: await fetchYahooDailyCloses(p.yahoo_symbol, period1, period2) });
    } catch (e) {
      failed(e);
    }
  }
  return () => {
    const pairs: FxPairsSyncResult["pairs"] = [];
    for (const { pair: p, series } of fetched) {
      const rows: { date: string; mid: number }[] = [];
      try {
        series.dates.forEach((d, i) => {
          if (isWeekendYmd(d) || d > due || d < start) return;
          const v = series.closes[i];
          if (v == null || !Number.isFinite(v) || !(v > 0)) {
            throw new Error(`fx pair ${p.yahoo_symbol}: close on ${d} is not a positive number (${v})`);
          }
          rows.push({ date: d, mid: v });
        });
      } catch (e) {
        failed(e);
        continue;
      }
      let inserted = 0;
      if (!opts?.dryRun) {
        db.transaction(() => {
          for (const r of rows) inserted += insRate.run(p.base, p.quote, r.date, r.mid, `yahoo:${p.yahoo_symbol}`).changes;
        })();
      }
      pairs.push({ code: p.code, inserted, latest: latestFxPairDate(p) });
    }
    const failure = failures.length > 1 ? new Error(failures.map((f) => f.message).join("; ")) : (failures[0] ?? null);
    return { pairs, failure };
  };
}
