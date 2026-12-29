/**
 * The valor cuota of every AFP fund an account holds, read from the Superintendencia de Pensiones
 * (`spAfpFundUnits.ts`, one file per fund with every manager in it) and written to the fund's
 * series (`afp_<afp>_cuota_<fund>`) in the display frame (`afpDisplayFrame.ts`): the official value
 * of business day D shows from the next Chile business day, the day it is published. The sync
 * source keeps the id it had when UNO's fund A was the only one, `afp_uno`.
 *
 * Measured 2026-10-03 → 06: the SP printed Friday 10-02's value on Monday 10-05 at ~18:48
 * (the row existed blank from ~16:07); uno.cl's homepage showed it at ~21:59. So the value of D
 * is due from the evening publish hour (`publisherSchedule.ts`) on the business day after D, and the sync polls
 * the SP from then until it lands. Every run re-reads the whole current year: the SP's trailing
 * days are «provisorios» and a restated value replaces the stored one (reported as a step note).
 */
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { listFollowedAfpFundAccounts } from "./afpAccounts.js";
import { afpDisplaySeriesKey, afpWholeHistorySeriesKey, type AfpFund } from "./afpUnoSeries.js";
import { copyToWholeHistory } from "./afpWholeHistorySeries.js";
import { afpDisplayDayForOfficialDay, buildAfpDisplaySeries, type DisplayFundUnit, type OfficialFundUnit } from "./afpDisplayFrame.js";
import { chileCalendarAddDays, type ChileWallClock } from "./chileDate.js";
import { fetchUnoFundAHistory, UNO_API_FIRST_DAY } from "./afpUnoApi.js";
import { deploymentProfile } from "./config.js";
import { db } from "./db.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { EVENING_PUBLISH_HOUR_CHILE, expectedPublishedDay, type PublisherSchedule } from "./publisherSchedule.js";
import {
  fetchSpAfpFundUnits,
  officialPensionFundUnits,
  SP_FIRST_YEAR,
  upsertSpAfpFundUnits,
  type SpAfpFundUnitRow,
  type SpAfpRestatement,
} from "./spAfpFundUnits.js";

/** Business days between an official day and the day it shows (the SP publishes D on D+1). */
export const AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS = 1;

/**
 * Where the official values come from: the Superintendencia (`sp`) on the personal instance,
 * AFP UNO's own API (`uno_api`, `afpUnoApi.ts`: UNO's fund A only) on the hosted demo, whose host the SP refuses.
 * The deployment profile makes the choice (`config.ts`); the sync runner and the stale rules both read it.
 */
export type AfpUnoOfficialSource = "sp" | "uno_api";

export function afpUnoOfficialSource(): AfpUnoOfficialSource {
  return deploymentProfile().afpUnoOfficialSource;
}

/** Business days a source publishes after the SP: UNO's API carries day D one business day later. */
export const AFP_UNO_SOURCE_EXTRA_LAG_BUSINESS_DAYS: Record<AfpUnoOfficialSource, number> = { sp: 0, uno_api: 1 };

/**
 * The official value of business day D is expected from the evening publish hour (18:00, as
 * Fintual's cuota, so both funds turn stale and dim together) of the business day it shows —
 * {@link AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS} after D, plus the source's own extra lag. The SP prints
 * ~18:30–18:50, so the source waits as publisher lag until it lands.
 */
export function afpUnoPublisher(source: AfpUnoOfficialSource = afpUnoOfficialSource()): PublisherSchedule {
  return {
    label: "afp_uno",
    publishHour: EVENING_PUBLISH_HOUR_CHILE,
    lagBusinessDays: AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS + AFP_UNO_SOURCE_EXTRA_LAG_BUSINESS_DAYS[source],
  };
}

/** Display days re-derived on every run (covers the SP's provisional tail and any restatement). */
const DISPLAY_REWRITE_DAYS = 60;
/** A fund the sync follows is never further behind than this: longest run of holidays plus the publisher's lag. */
const CURRENT_WITHIN_DAYS = 10;

const fundName = (f: AfpFund) => `${f.afp} fund ${f.fund}`;

/** Every followed fund, once (`listFollowedAfpFundAccounts`). */
export function followedAfpFunds(): AfpFund[] {
  const byKey = new Map(listFollowedAfpFundAccounts().map((a) => [a.seriesKey, { afp: a.afp, fund: a.fund }]));
  return [...byKey.values()];
}

const stmtLatestOfficial = db.prepare(`SELECT MAX(day) AS day FROM pension_fund_unit_official WHERE afp = ? AND fund = ?`);

/** The latest stored official day of the funds, the one furthest behind deciding; null when one has none. */
export function latestOfficialAfpDay(funds: readonly AfpFund[] = followedAfpFunds()): string | null {
  const days = funds.map((f) => (stmtLatestOfficial.get(f.afp, f.fund) as { day: string | null }).day);
  return days.reduce<string | null>((m, d, i) => (i === 0 ? d : m == null || d == null ? null : minYmd(m, d)), null);
}

/** Stale = the expected official day is not in DB. */
export function isAfpUnoOfficialStale(
  cl: ChileWallClock,
  latestOfficialDay: string | null,
  source: AfpUnoOfficialSource = afpUnoOfficialSource()
): boolean {
  const expected = expectedPublishedDay(cl, afpUnoPublisher(source));
  return latestOfficialDay == null || latestOfficialDay < expected;
}

export type AfpUnoOfficialSyncResult = {
  years: number[];
  /** Latest day printed with a value of every followed fund at this fetch (the publication frontier). */
  published_ymd: string;
  funds: AfpFundSyncResult[];
};

export type AfpFundSyncResult = AfpFund & {
  official_restated: SpAfpRestatement[];
  /** Display days whose stored value changed (a new day, or one the SP restated). */
  display_written: number;
  display_restated: { day: string; previous: number; next: number }[];
};

const stmtDisplayRow = db.prepare(`SELECT unit_value FROM fund_unit_daily WHERE series_key = ? AND day = ?`);
const stmtUpsertDisplay = db.prepare(
  `INSERT INTO fund_unit_daily (series_key, day, unit_value, note) VALUES (?, ?, ?, ?)
   ON CONFLICT(series_key, day) DO UPDATE SET unit_value = excluded.unit_value, note = excluded.note, cert_scratch = 0`
);

/** Provenance of a display row: the official day it shows and the lag it was shifted by. */
export function afpDisplayNote(afp: string, r: DisplayFundUnit): string {
  return `sp:official|afp=${afp}|official=${r.official_day}|lag=${AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS}`;
}

/**
 * Write display rows of one fund's series; returns the rows that changed a stored value. The currency is checked
 * once per batch, in its transaction: every row written here is in pesos (the column's default), so a series in
 * pesos or empty before the first row is one after the last. Checked per row, each write made the check read the series again.
 */
export function upsertAfpDisplayRows(
  seriesKey: string,
  afp: string,
  rows: readonly DisplayFundUnit[],
  dryRun: boolean
): { written: number; restated: { day: string; previous: number; next: number }[] } {
  let written = 0;
  const restated: { day: string; previous: number; next: number }[] = [];
  const run = () => {
    if (rows.length > 0) assertFundSeriesClp(seriesKey, "afpUnoOfficialSync");
    for (const r of rows) {
      const prev = stmtDisplayRow.get(seriesKey, r.day) as { unit_value: number } | undefined;
      if (prev && Math.abs(prev.unit_value - r.unit_value) <= 0.005) continue;
      if (prev) restated.push({ day: r.day, previous: prev.unit_value, next: r.unit_value });
      written += 1;
      if (!dryRun) stmtUpsertDisplay.run(seriesKey, r.day, r.unit_value, afpDisplayNote(afp, r));
    }
  };
  if (dryRun) run();
  else db.transaction(run)();
  return { written, restated };
}

/**
 * A fund's display rows between `fromDay` and `throughDay` (inclusive), built from the stored
 * official series (`pension_fund_unit_official`) in the same frame the nightly sync writes
 * with — for a historical fund whose series is written once over the days an account held it.
 * Throws when the official series carries no business-day value through `throughDay`.
 */
export function buildAfpDisplayRowsForFund(
  afp: string,
  fund: string,
  fromDay: string,
  throughDay: string
): DisplayFundUnit[] {
  if (fromDay > throughDay) throw new Error(`afp display rows: ${fromDay} is after ${throughDay}`);
  const official = officialPensionFundUnits(afp, fund);
  if (official.length === 0) throw new Error(`afp display rows: no official ${afp} fund ${fund} values stored`);
  const rows = buildAfpDisplaySeries(official, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, throughDay).filter(
    (r) => r.day >= fromDay
  );
  if (rows.length === 0 || rows.at(-1)!.day !== throughDay) {
    throw new Error(`afp display rows: official ${afp} fund ${fund} does not reach ${throughDay} (${rows.at(-1)?.day ?? "no rows"})`);
  }
  return rows;
}

/**
 * Fetch each followed fund for the current year (plus the previous one while a manager's last day of it is
 * not stored); the returned function stores every AFP's official values, and re-derives the followed
 * funds' display rows of the last {@link DISPLAY_REWRITE_DAYS} days through today.
 */
export async function fetchAfpUnoFromSp(opts: {
  cl: ChileWallClock;
  dryRun: boolean;
  signal?: AbortSignal;
}): Promise<() => AfpUnoOfficialSyncResult> {
  const year = opts.cl.year;
  const followed = followedAfpFunds();
  const fetched: SpAfpFundUnitRow[] = [];
  let firstYear = year;
  for (const fund of new Set(followed.map((f) => f.fund))) {
    const latestBefore = latestOfficialAfpDay(followed.filter((f) => f.fund === fund));
    const fromYear = latestBefore != null && latestBefore >= `${year - 1}-12-31` ? year : year - 1;
    firstYear = Math.min(firstYear, fromYear);
    fetched.push(...(await fetchSpAfpFundUnits(fund, fromYear, year, opts.cl.ymd, { signal: opts.signal })));
  }
  return () => applyFetchedOfficialRows(followed, fetched, firstYear === year ? [year] : [firstYear, year], opts);
}

/**
 * The hosted demo's runner: UNO's own API from {@link DISPLAY_REWRITE_DAYS} days before the
 * latest stored day (its whole history when none is), then the same store and display rewrite.
 */
export async function fetchAfpUnoFromUnoApi(opts: {
  cl: ChileWallClock;
  dryRun: boolean;
  signal?: AbortSignal;
}): Promise<() => AfpUnoOfficialSyncResult> {
  const followed = followedAfpFunds();
  const latestBefore = latestOfficialAfpDay(followed);
  const fromDay = latestBefore == null ? UNO_API_FIRST_DAY : chileCalendarAddDays(latestBefore, -DISPLAY_REWRITE_DAYS);
  const fetched = await fetchUnoFundAHistory(fromDay, opts.cl.ymd, { signal: opts.signal });
  const years = [...new Set(fetched.map((r) => Number(r.day.slice(0, 4))))];
  return () => applyFetchedOfficialRows(followed, fetched, years, opts);
}

/** The `afp_uno` sync runner of {@link afpUnoOfficialSource}. */
export function afpUnoOfficialSyncRunner(
  source: AfpUnoOfficialSource = afpUnoOfficialSource()
): typeof fetchAfpUnoFromSp {
  return source === "uno_api" ? fetchAfpUnoFromUnoApi : fetchAfpUnoFromSp;
}

function applyFetchedOfficialRows(
  followed: readonly AfpFund[],
  fetched: readonly SpAfpFundUnitRow[],
  years: number[],
  opts: { cl: ChileWallClock; dryRun: boolean }
): AfpUnoOfficialSyncResult {
  if (followed.length === 0) throw new Error("afp_uno: no account holds an AFP fund");
  const own = followed.map((f) => {
    const rows = fetched.filter((r) => r.afp === f.afp && r.fund === f.fund);
    if (rows.length === 0) throw new Error(`afp_uno: the fetch for ${years.join("–")} carries no value of ${fundName(f)}`);
    return { f, rows, published: rows.reduce((m, r) => (r.day > m ? r.day : m), rows[0]!.day) };
  });
  const official = upsertSpAfpFundUnits(fetched, { dryRun: opts.dryRun });
  const fromDay = chileCalendarAddDays(opts.cl.ymd, -DISPLAY_REWRITE_DAYS);
  const funds = own.map(({ f, rows }): AfpFundSyncResult => {
    // In dry-run the stored series lacks this fetch's new days, so derive from the fetched rows.
    const series = opts.dryRun ? rows.map((r) => ({ day: r.day, unit_value: r.unit_value })) : officialPensionFundUnits(f.afp, f.fund);
    // Rows go only through the day the latest published value shows: while the next one is
    // pending, today has no row of its own (readers take the value on or before), so the
    // value's arrival is a new row, never a «restatement» of a carried one.
    const display = buildAfpDisplaySeries(series, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, afpDisplayThroughDay(series, opts.cl.ymd)).filter(
      (r) => r.day >= fromDay
    );
    const written = upsertAfpDisplayRows(afpDisplaySeriesKey(f.afp, f.fund), f.afp, display, opts.dryRun);
    if (!opts.dryRun) copyToWholeHistory(f);
    return {
      ...f,
      official_restated: official.restated.filter((r) => r.afp === f.afp && r.fund === f.fund),
      display_written: written.written,
      display_restated: written.restated,
    };
  });
  return { years, published_ymd: own.map((o) => o.published).reduce(minYmd), funds };
}

/**
 * Writes a fund's display rows a certificate dates its own by and the series lacks: the nightly sync writes
 * the last {@link DISPLAY_REWRITE_DAYS} days only, and a new account's certificates go back years. A day the
 * series already carries is never touched, and a fund the money has left (`held` false) gets none after its
 * last one, where its series ends. Returns the days it added, null for none.
 */
export function backfillAfpDisplay(f: AfpFund, held: boolean, todayYmd: string): { days: number; from: string; to: string } | null {
  const official = officialPensionFundUnits(f.afp, f.fund);
  if (official.length === 0) return null;
  const seriesKey = afpDisplaySeriesKey(f.afp, f.fund);
  const have = new Set(db.prepare(`SELECT day FROM fund_unit_daily WHERE series_key = ? ORDER BY day`).pluck().all(seriesKey) as string[]);
  const last = [...have].at(-1);
  const rows = buildAfpDisplaySeries(official, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, afpDisplayThroughDay(official, todayYmd));
  const missing = rows.filter((r) => !have.has(r.day) && (held || last === undefined || r.day < last));
  const [first, end] = [missing[0], missing.at(-1)];
  if (!first || !end) return null;
  upsertAfpDisplayRows(seriesKey, f.afp, missing, false);
  copyToWholeHistory(f);
  return { days: missing.length, from: first.day, to: end.day };
}

/** Ends a fund's display series on the day its last units were sold: what is in transit keeps the pesos that left. */
export function endAfpDisplay(f: AfpFund, soldOn: string): void {
  db.prepare(`DELETE FROM fund_unit_daily WHERE series_key IN (?, ?) AND day > ?`).run(afpDisplaySeriesKey(f.afp, f.fund), afpWholeHistorySeriesKey(f.afp, f.fund), soldOn);
}

/**
 * A fund's official values, every manager's, for the years from `fromYear` not stored whole: the sync
 * reads a fund only while an account holds it. One read per run of missing years; the current one is read
 * unless `f` has a value of the last days. `throughYear` ends it sooner. Writes nothing. Throws
 * `UnpublishedFundError` for a fund the source does not know.
 */
export async function fetchMissingAfpYears(
  f: AfpFund,
  fromYear: number,
  today: string,
  fetchYears: (fund: string, from: number, to: number) => Promise<SpAfpFundUnitRow[]> = (fund, from, to) => fetchSpAfpFundUnits(fund, from, to, today),
  throughYear = Infinity
): Promise<SpAfpFundUnitRow[]> {
  const thisYear = Number(today.slice(0, 4));
  const lastYear = Math.min(thisYear, throughYear);
  // Every calendar day is printed, so a year read whole carries its last one.
  const lastDayOf = db.prepare(`SELECT 1 FROM pension_fund_unit_official WHERE fund = ? AND day = ? LIMIT 1`);
  const ownLatest = latestOfficialAfpDay([f]);
  const isStored = (year: number) =>
    year === thisYear ? ownLatest !== null && ownLatest >= chileCalendarAddDays(today, -CURRENT_WITHIN_DAYS) : lastDayOf.get(f.fund, `${year}-12-31`) !== undefined;
  const rows: SpAfpFundUnitRow[] = [];
  let runStart: number | null = null;
  for (let year = Math.max(fromYear, SP_FIRST_YEAR); year <= lastYear + 1; year += 1) {
    const missing = year <= lastYear && !isStored(year);
    if (missing) runStart ??= year;
    else if (runStart !== null) {
      rows.push(...(await fetchYears(f.fund, runStart, year - 1)));
      runStart = null;
    }
  }
  return rows;
}

/**
 * The last day a fund's display series gets a row: the day its latest published business-day
 * value shows, never after today. While the next value is pending today has no row of its own
 * (readers take the value on or before), so the value's arrival is a new row.
 */
export function afpDisplayThroughDay(series: readonly OfficialFundUnit[], todayYmd: string): string {
  const lastValued = [...series].reverse().find((r) => isChileBusinessDay(r.day));
  if (!lastValued) throw new Error("afp display: the official series has no business-day value");
  return minYmd(todayYmd, afpDisplayDayForOfficialDay(lastValued.day, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS));
}

function minYmd(a: string, b: string): string {
  return a < b ? a : b;
}
