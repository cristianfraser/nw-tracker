/**
 * The AFP account's UNO Fondo A valor cuota, read from the Superintendencia de Pensiones
 * (`spAfpFundUnits.ts`) and written to `afp_uno_cuota_a` in the display frame
 * (`afpDisplayFrame.ts`): the official value of business day D shows from the next Chile
 * business day, the day it is published.
 *
 * Measured 2026-10-03 → 06: the SP printed Friday 10-02's value on Monday 10-05 at ~18:48
 * (the row existed blank from ~16:07); uno.cl's homepage showed it at ~21:59. So the value of D
 * is due from the evening publish hour (`publisherSchedule.ts`) on the business day after D, and the sync polls
 * the SP from then until it lands. Every run re-reads the whole current year: the SP's trailing
 * days are «provisorios» and a restated value replaces the stored one (reported as a step note).
 */
import { assertFundSeriesClp } from "./fundUnitDaily.js";
import { AFP_UNO_CUOTA_SERIES_KEY, AFP_UNO_FUND } from "./afpUnoSeries.js";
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
  upsertSpAfpFundUnits,
  type PensionFund,
  type SpAfpFundUnitRow,
  type SpAfpRestatement,
} from "./spAfpFundUnits.js";

/** Business days between an official day and the day it shows (the SP publishes D on D+1). */
export const AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS = 1;

/**
 * Where UNO's official values come from: the Superintendencia (`sp`) on the personal instance,
 * AFP UNO's own API (`uno_api`, `afpUnoApi.ts`) on the hosted demo, whose host the SP refuses.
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

const UNO = "uno";
const FUND = AFP_UNO_FUND;
/** Display days re-derived on every run (covers the SP's provisional tail and any restatement). */
const DISPLAY_REWRITE_DAYS = 60;

export function latestOfficialUnoDay(): string | null {
  const row = db
    .prepare(`SELECT MAX(day) AS day FROM pension_fund_unit_official WHERE afp = ? AND fund = ?`)
    .get(UNO, FUND) as { day: string | null };
  return row.day;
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
  /** Latest day the SP printed a UNO value at this fetch (its publication frontier). */
  published_ymd: string | null;
  official_restated: SpAfpRestatement[];
  /** Display days whose stored value changed (a new day, or one the SP restated). */
  display_written: number;
  display_restated: { day: string; previous: number; next: number }[];
  /** The last display row written: the value shown today (readers carry it forward). */
  latest_display: DisplayFundUnit | null;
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

/** Write display rows of one fund's series; returns the rows that changed a stored value. */
export function upsertAfpDisplayRows(
  seriesKey: string,
  afp: string,
  rows: readonly DisplayFundUnit[],
  dryRun: boolean
): { written: number; restated: { day: string; previous: number; next: number }[] } {
  let written = 0;
  const restated: { day: string; previous: number; next: number }[] = [];
  const run = () => {
    for (const r of rows) {
      assertFundSeriesClp(seriesKey, "afpUnoOfficialSync");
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
  fund: PensionFund,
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
 * Fetch fund A for the current year (plus the previous one while its last day is not stored);
 * the returned function stores every AFP's official values, and re-derives UNO's display rows of the last
 * {@link DISPLAY_REWRITE_DAYS} days through today.
 */
export async function fetchAfpUnoFromSp(opts: {
  cl: ChileWallClock;
  dryRun: boolean;
  signal?: AbortSignal;
}): Promise<() => AfpUnoOfficialSyncResult> {
  const year = opts.cl.year;
  const latestBefore = latestOfficialUnoDay();
  const fromYear = latestBefore != null && latestBefore >= `${year - 1}-12-31` ? year : year - 1;
  const fetched = await fetchSpAfpFundUnits(FUND, fromYear, year, opts.cl.ymd, { signal: opts.signal });
  return () => applyFetchedOfficialRows(fetched, fromYear === year ? [year] : [fromYear, year], opts);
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
  const latestBefore = latestOfficialUnoDay();
  const fromDay = latestBefore == null ? UNO_API_FIRST_DAY : chileCalendarAddDays(latestBefore, -DISPLAY_REWRITE_DAYS);
  const fetched = await fetchUnoFundAHistory(fromDay, opts.cl.ymd, { signal: opts.signal });
  const years = [...new Set(fetched.map((r) => Number(r.day.slice(0, 4))))];
  return () => applyFetchedOfficialRows(fetched, years, opts);
}

/** The `afp_uno` sync runner of {@link afpUnoOfficialSource}. */
export function afpUnoOfficialSyncRunner(
  source: AfpUnoOfficialSource = afpUnoOfficialSource()
): typeof fetchAfpUnoFromSp {
  return source === "uno_api" ? fetchAfpUnoFromUnoApi : fetchAfpUnoFromSp;
}

function applyFetchedOfficialRows(
  fetched: readonly SpAfpFundUnitRow[],
  years: number[],
  opts: { cl: ChileWallClock; dryRun: boolean }
): AfpUnoOfficialSyncResult {
  const unoFetched = fetched.filter((r) => r.afp === UNO && r.fund === FUND);
  if (unoFetched.length === 0) throw new Error(`afp_uno: the fetch for ${years.join("–")} carries no UNO fund A value`);
  const official = upsertSpAfpFundUnits(fetched, { dryRun: opts.dryRun });
  const published_ymd = unoFetched.reduce((m, r) => (r.day > m ? r.day : m), unoFetched[0]!.day);

  // In dry-run the stored series lacks this fetch's new days, so derive from the fetched rows.
  const series = opts.dryRun
    ? unoFetched.map((r) => ({ day: r.day, unit_value: r.unit_value }))
    : officialPensionFundUnits(UNO, FUND);
  // Rows go only through the day the latest published value shows: while the next one is
  // pending, today has no row of its own (readers take the value on or before), so the
  // value's arrival is a new row, never a «restatement» of a carried one.
  const throughDay = afpDisplayThroughDay(series, opts.cl.ymd);
  const fromDay = chileCalendarAddDays(opts.cl.ymd, -DISPLAY_REWRITE_DAYS);
  const display = buildAfpDisplaySeries(series, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, throughDay).filter(
    (r) => r.day >= fromDay
  );
  const written = upsertAfpDisplayRows(AFP_UNO_CUOTA_SERIES_KEY, UNO, display, opts.dryRun);
  return {
    years,
    published_ymd,
    official_restated: official.restated.filter((r) => r.afp === UNO),
    display_written: written.written,
    display_restated: written.restated,
    latest_display: display.at(-1) ?? null,
  };
}

/**
 * Stores official values read for a certificate and writes UNO's display rows for every day before the
 * series' first one: the nightly sync writes the last {@link DISPLAY_REWRITE_DAYS} days only, and a new
 * account's certificates date rows a year back. A day the series already carries is never touched.
 */
export function backfillAfpUnoDisplay(fetched: readonly SpAfpFundUnitRow[], todayYmd: string): number {
  upsertSpAfpFundUnits(fetched, { dryRun: false });
  const official = officialPensionFundUnits(UNO, FUND);
  if (official.length === 0) return 0;
  const first = db.prepare(`SELECT MIN(day) AS day FROM fund_unit_daily WHERE series_key = ?`).get(AFP_UNO_CUOTA_SERIES_KEY) as { day: string | null };
  const rows = buildAfpDisplaySeries(official, AFP_UNO_DISPLAY_LAG_BUSINESS_DAYS, afpDisplayThroughDay(official, todayYmd));
  return upsertAfpDisplayRows(AFP_UNO_CUOTA_SERIES_KEY, UNO, rows.filter((r) => first.day == null || r.day < first.day), false).written;
}

/**
 * The official values a certificate's window needs and the install lacks, one read per year with no stored
 * value: the sync reads the fund only once an account holds it. Writes nothing.
 */
export async function fetchMissingAfpUnoYears(
  fromYear: number,
  today: string,
  fetchYear: (year: number) => Promise<SpAfpFundUnitRow[]> = (year) => fetchSpAfpFundUnits(FUND, year, year, today)
): Promise<SpAfpFundUnitRow[]> {
  const stored = db.prepare(`SELECT 1 FROM pension_fund_unit_official WHERE afp = ? AND fund = ? AND day BETWEEN ? AND ? LIMIT 1`);
  const rows: SpAfpFundUnitRow[] = [];
  for (let year = fromYear; year <= Number(today.slice(0, 4)); year += 1) {
    if (stored.get(UNO, FUND, `${year}-01-01`, `${year}-12-31`) === undefined) rows.push(...(await fetchYear(year)));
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
