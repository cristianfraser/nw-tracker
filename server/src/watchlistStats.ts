import { parseAfpDisplaySeriesKey } from "./afpUnoSeries.js";
import { rnBasketOffHoursLegs, rnOffHoursLegPrice } from "./rnProxyOffHours.js";
import {
  latestAfpUnoFundUnitRowOnOrBeforeForDisplay,
  latestFundUnitRowOnOrBefore,
} from "./afpUnoValuation.js";
import { chileCalendarAddDays, chileCalendarTodayYmd, chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import type { OffHoursSession } from "./offHoursPrices.js";
import {
  equityCloseEod,
  equityMarketKind,
  marketQuoteCurrency,
  equitySessionYmdForTicker,
  resolveEquityQuote,
  type EquityMarketKind,
} from "./equityQuote.js";
import { convertCurrency, pairRateOnOrBefore, type DisplayUnitCode, storedPairRate } from "./rates.js";
import type { MarketDisplaySeriesRow } from "./marketDisplaySeriesTypes.js";
import {
  WATCHLIST_ANCHOR_KEYS,
  watchlistAnchorYmds,
  yoyAnchorYmd,
  type WatchlistAnchorKey,
  type WatchlistAnchorYmds,
} from "./watchlistAnchors.js";
import {
  compositeLiveStats,
  compositeValuesAtYmds,
  loadCompositeHoldings,
  loadCompositeMeta,
  RISKY_NORRIS_PROXY_BUCKET,
} from "./watchlistComposite.js";
import { NYSE, marketSessionsBack, marketWallClock, requireMarket } from "./marketSession.js";

/**
 * The unit the watchlist and the marquee are asked to express values in — the app's display
 * unit, any core currency (2026-09-21 for CLP/USD, 2026-11-11 any code). A series quoted in
 * another currency is converted LEG BY LEG through `rates.ts` at the mid: the current value at
 * the rate of its observation day (live CLP=X while that fx day is open, the stored close
 * after), each change anchor at the rate on or before the anchor's own date, and the day anchor
 * at the rate of the calendar day before the observation — the same frame the money surfaces'
 * day P/L uses, so in CLP mode a USD ticker's chip moves with price × fx and agrees with the
 * account row (VEA read +1,32% on the marquee against +0,05% in the table on 2026-09-21: the
 * peso had rallied 1,26% that day). A series already quoted in the requested unit is returned
 * untouched. The USD/CLP rate row is never converted — it IS the rate, CLP per USD in every
 * unit. A day change is the last session's change, on a closed day too (the session before it),
 * as a holding's live «Día» reads before its market opens (`liveDayAnchor.ts`).
 */
export type WatchlistDisplayUnit = DisplayUnitCode;

export type WatchlistChanges = {
  day_pct: number | null;
  week_pct: number | null;
  mtd_pct: number | null;
  mom_pct: number | null;
  ytd_pct: number | null;
  yoy_pct: number | null;
  y3_pct: number | null;
  y5_pct: number | null;
  y10_pct: number | null;
};

export type WatchlistRowStats = {
  value: number | null;
  /**
   * Currency `value` is expressed in — the requested display unit, except the fx rate row
   * (always CLP per USD) and an index (`none`: its level is points in both units).
   */
  value_currency: string;
  /** The price as quoted, before any conversion (`none`: an index's points); null when there is none. */
  quoted: { value: number; currency: string } | null;
  as_of_date: string | null;
  changes: WatchlistChanges | null;
  /** Set when `value` is an off-hours trade (the off-hours setting, a NYSE stock); absent otherwise. */
  price_session?: OffHoursSession;
  /** The off-hours trade's time (ISO), with `price_session`. */
  price_traded_at?: string;
};

/** A series value and the calendar day whose fx converts it. */
type DatedValue = { value: number | null; ymd: string };

/** A series' stats in its own quote currency, before display-unit conversion. */
type NativeRowStats = {
  /** The series' quote currency; null for an index level (points, `market_symbols` NULL). */
  quote_currency: string | null;
  value: number;
  as_of_date: string;
  /** Day anchor: the prior value and the calendar day its fx leg is read at. */
  day_prior: DatedValue;
  /** The day whose rate converts `value`, when not `as_of_date` (an off-hours trade: its official session's). */
  value_rate_ymd?: string;
  anchors: Record<WatchlistAnchorKey, DatedValue>;
  /** An off-hours trade: its session and time. */
  off_hours?: { session: OffHoursSession; traded_at: string };
};

function percentChange(live: number, prior: number | null | undefined): number | null {
  if (prior == null || !Number.isFinite(prior) || prior === 0 || !Number.isFinite(live)) return null;
  return ((live - prior) / prior) * 100;
}

function nullStats(unit: WatchlistDisplayUnit): WatchlistRowStats {
  return { value: null, value_currency: unit, quoted: null, as_of_date: null, changes: null };
}

function datedAnchors(
  ymds: WatchlistAnchorYmds,
  valueAt: (ymd: string) => number | null
): Record<WatchlistAnchorKey, DatedValue> {
  const out = {} as Record<WatchlistAnchorKey, DatedValue>;
  for (const key of WATCHLIST_ANCHOR_KEYS) {
    const ymd = ymds[key];
    out[key] = { value: ymd != null ? valueAt(ymd) : null, ymd: ymd ?? "" };
  }
  return out;
}

const stmtUfOnOrBefore = db.prepare(
  `SELECT date, clp_per_uf FROM uf_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`
);
const stmtUfValueOnOrBefore = db.prepare(
  `SELECT clp_per_uf FROM uf_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`
);
const stmtFxValueOnOrBefore = db.prepare(
  `SELECT clp_per_usd FROM fx_daily WHERE date <= ? ORDER BY date DESC LIMIT 1`
);

function ufValueOnOrBefore(ymd: string): number | null {
  const row = stmtUfValueOnOrBefore.get(ymd) as { clp_per_uf: number } | undefined;
  if (row == null || !Number.isFinite(row.clp_per_uf)) return null;
  return row.clp_per_uf;
}

/** CLP per USD on or before `ymd`: the live CLP=X for today while the fx day is open, else the stored close. */
function fxValueOnOrBefore(ymd: string, today: string, now: Date): number | null {
  if (ymd >= today) {
    const live = pairRateOnOrBefore("usd", "clp", today, now);
    if (live != null && live.date <= ymd && Number.isFinite(live.mid)) {
      return live.mid;
    }
  }
  const row = stmtFxValueOnOrBefore.get(ymd) as { clp_per_usd: number } | undefined;
  if (row == null || !Number.isFinite(row.clp_per_usd)) return null;
  return row.clp_per_usd;
}

/** Latest fund-unit row on or before `ymd`; the AFP series prefers quoted rows over cert scratch rows. */
function fundUnitRowOnOrBefore(seriesKey: string, ymd: string): { day: string; unit_value: number } | null {
  const row =
    parseAfpDisplaySeriesKey(seriesKey) !== null
      ? latestAfpUnoFundUnitRowOnOrBeforeForDisplay(seriesKey, ymd)
      : latestFundUnitRowOnOrBefore(seriesKey, ymd);
  return row != null && Number.isFinite(row.unit_value) ? row : null;
}

function fundUnitValueOnOrBefore(seriesKey: string, ymd: string): number | null {
  return fundUnitRowOnOrBefore(seriesKey, ymd)?.unit_value ?? null;
}

/** Converts every leg of `native` into `unit` (identity when the series is quoted in it) and takes the ratios. */
function toDisplayUnit(
  native: NativeRowStats,
  unit: WatchlistDisplayUnit,
  today: string,
  now: Date
): WatchlistRowStats {
  // An index level has no currency: the same points in every unit. Stored as a NULL currency, it
  // reaches the client as `value_currency: "none"`.
  const quote = native.quote_currency;
  const valueCurrency = quote == null ? "none" : unit;
  const quoted = { value: native.value, currency: quote ?? "none" };
  const convert = (dv: DatedValue): number | null => {
    if (dv.value == null || !Number.isFinite(dv.value)) return null;
    if (quote == null || unit === quote) return dv.value;
    if (dv.ymd === "") return null;
    return convertCurrency(dv.value, quote, unit, dv.ymd, { side: "mid", now });
  };

  const value = convert({ value: native.value, ymd: native.value_rate_ymd ?? native.as_of_date });
  if (value == null || value <= 0) return { ...nullStats(unit), quoted };

  const dayPct = percentChange(value, convert(native.day_prior));
  const pctVs = (key: WatchlistAnchorKey): number | null => percentChange(value, convert(native.anchors[key]));

  return {
    value,
    value_currency: valueCurrency,
    quoted,
    as_of_date: native.as_of_date,
    ...(native.off_hours != null
      ? { price_session: native.off_hours.session, price_traded_at: native.off_hours.traded_at }
      : {}),
    changes: {
      day_pct: dayPct,
      week_pct: pctVs("week"),
      mtd_pct: pctVs("mtd"),
      mom_pct: pctVs("mom"),
      ytd_pct: pctVs("ytd"),
      yoy_pct: pctVs("yoy"),
      y3_pct: pctVs("y3"),
      y5_pct: pctVs("y5"),
      y10_pct: pctVs("y10"),
    },
  };
}

/**
 * The 1W anchor: five sessions back on a market whose prices are labelled by session (NYSE,
 * London), seven calendar days back where the series moves on calendar days (Santiago, crypto).
 */
function weekAnchorYmd(kind: EquityMarketKind, asOf: string): string | null {
  if (requireMarket(kind).day_basis === "session") return marketSessionsBack(kind, asOf, 5);
  return chileCalendarAddDays(asOf, -7);
}

function nativeForEquity(row: MarketDisplaySeriesRow, today: string, now: Date): NativeRowStats | null {
  const ticker = row.series_key!.trim().toUpperCase();
  const q = resolveEquityQuote(ticker, equitySessionYmdForTicker(ticker, now), {
    preferLive: true,
    now,
    offHours: true,
  });
  if (q == null || !Number.isFinite(q.price) || q.price <= 0) return null;

  // An off-hours trade is dated the New York day it was made (an overnight trade's session is the
  // next trading day, which may not have started on the Chile calendar).
  const asOf = q.session != null && q.traded_at != null ? marketWallClock(NYSE, new Date(q.traded_at)).ymd : q.trade_date;
  const weekYmd = weekAnchorYmd(equityMarketKind(ticker), asOf);
  // An off-hours trade's day change is its move off the latest official close, both legs at
  // that session's rate: the off-hours line beside the regular session's «Día».
  const official = q.official_session_ymd;
  // A session dated after Chile today (Asia's evening session, decision B1) converts at Chile
  // today's rate, as the account holding it does (`liveDayConversionYmd`): its own day has no rate.
  const rateYmd = official ?? (asOf > today ? today : null);
  return {
    quote_currency: marketQuoteCurrency(ticker),
    value: q.price,
    as_of_date: asOf,
    ...(rateYmd != null ? { value_rate_ymd: rateYmd } : {}),
    day_prior: { value: q.previous_close, ymd: official ?? chileCalendarAddDays(asOf, -1) },
    anchors: datedAnchors(watchlistAnchorYmds(today, asOf, weekYmd), (ymd) => equityCloseEod(ticker, ymd)),
    ...(q.session != null && q.traded_at != null ? { off_hours: { session: q.session, traded_at: q.traded_at } } : {}),
  };
}

function nativeForUf(today: string): NativeRowStats | null {
  const row = stmtUfOnOrBefore.get(today) as { date: string; clp_per_uf: number } | undefined;
  if (row == null || !Number.isFinite(row.clp_per_uf) || row.clp_per_uf <= 0) return null;
  const asOf = row.date;
  const priorDay = chileCalendarAddDays(asOf, -1);
  return {
    quote_currency: "clp",
    value: row.clp_per_uf,
    as_of_date: asOf,
    day_prior: { value: ufValueOnOrBefore(priorDay), ymd: priorDay },
    anchors: datedAnchors(watchlistAnchorYmds(today, asOf, chileCalendarAddDays(asOf, -7)), ufValueOnOrBefore),
  };
}

/** The USD/CLP rate row: CLP per USD in every display unit (it is the rate, not a value). */
function statsForFx(today: string, now: Date): WatchlistRowStats {
  const fxRow = pairRateOnOrBefore("usd", "clp", today, now) ?? storedPairRate("usd", "clp", today);
  if (fxRow == null || !Number.isFinite(fxRow.mid) || fxRow.mid <= 0) {
    return nullStats("clp");
  }
  const asOf = fxRow.date;
  const priorDay = chileCalendarAddDays(asOf, -1);
  const fxAt = (ymd: string) => fxValueOnOrBefore(ymd, today, now);
  const anchors = datedAnchors(watchlistAnchorYmds(today, asOf, chileCalendarAddDays(asOf, -7)), fxAt);
  const pctVs = (key: WatchlistAnchorKey) => percentChange(fxRow.mid, anchors[key].value);

  return {
    value: fxRow.mid,
    value_currency: "clp",
    quoted: { value: fxRow.mid, currency: "clp" },
    as_of_date: asOf,
    changes: {
      day_pct: percentChange(fxRow.mid, fxAt(priorDay)),
      week_pct: pctVs("week"),
      mtd_pct: pctVs("mtd"),
      mom_pct: pctVs("mom"),
      ytd_pct: pctVs("ytd"),
      yoy_pct: pctVs("yoy"),
      y3_pct: pctVs("y3"),
      y5_pct: pctVs("y5"),
      y10_pct: pctVs("y10"),
    },
  };
}

/** `eur_usd` → base `eur`, quote `usd`; anything else is a broken row. */
export function fxPairCodes(seriesKey: string | null): { base: string; quote: string } {
  const m = /^([a-z]{3})_([a-z]{3})$/.exec(seriesKey ?? "");
  if (!m) throw new Error(`market_display_series: fx_pair series_key must be <base>_<quote>, got ${seriesKey}`);
  return { base: m[1]!, quote: m[2]! };
}

/**
 * A rate pair's row (EUR/USD, EUR/CLP): quote units per one base unit in every display unit, as
 * the USD/CLP row (it is the rate, not a value). Read through `rates.ts` on the pair's own rows.
 */
function statsForFxPair(row: MarketDisplaySeriesRow, today: string, now: Date): WatchlistRowStats {
  const { base, quote } = fxPairCodes(row.series_key);
  const latest = pairRateOnOrBefore(base, quote, today, now);
  if (latest == null) return nullStats(quote);
  const asOf = latest.date;
  const rateAt = (ymd: string): number | null => pairRateOnOrBefore(base, quote, ymd, now)?.mid ?? null;
  const priorDay = chileCalendarAddDays(asOf, -1);
  const anchors = datedAnchors(watchlistAnchorYmds(today, asOf, chileCalendarAddDays(asOf, -7)), rateAt);
  const pctVs = (key: WatchlistAnchorKey) => percentChange(latest.mid, anchors[key].value);
  return {
    value: latest.mid,
    value_currency: quote,
    quoted: { value: latest.mid, currency: quote },
    as_of_date: asOf,
    changes: {
      day_pct: percentChange(latest.mid, rateAt(priorDay)),
      week_pct: pctVs("week"),
      mtd_pct: pctVs("mtd"),
      mom_pct: pctVs("mom"),
      ytd_pct: pctVs("ytd"),
      yoy_pct: pctVs("yoy"),
      y3_pct: pctVs("y3"),
      y5_pct: pctVs("y5"),
      y10_pct: pctVs("y10"),
    },
  };
}

function nativeForFundUnit(row: MarketDisplaySeriesRow, today: string): NativeRowStats | null {
  const seriesKey = row.series_key!;
  const fuRow = fundUnitRowOnOrBefore(seriesKey, today);
  if (fuRow == null || fuRow.unit_value <= 0) return null;
  const asOf = fuRow.day;
  const priorDay = chileCalendarAddDays(asOf, -1);
  return {
    quote_currency: "clp",
    value: fuRow.unit_value,
    as_of_date: asOf,
    day_prior: { value: fundUnitValueOnOrBefore(seriesKey, priorDay), ymd: priorDay },
    anchors: datedAnchors(watchlistAnchorYmds(today, asOf, chileCalendarAddDays(asOf, -7)), (ymd) =>
      fundUnitValueOnOrBefore(seriesKey, ymd)
    ),
  };
}

function nativeForComposite(row: MarketDisplaySeriesRow, today: string, now: Date): NativeRowStats | null {
  const bucket = row.series_key ?? RISKY_NORRIS_PROXY_BUCKET;
  const meta = loadCompositeMeta(bucket);
  const holdings = loadCompositeHoldings(bucket);
  if (meta == null || holdings.length === 0) return null;
  // The Risky Norris basket's off-hours trades, by the rule its accounts use (`rnProxyOffHours.ts`).
  const offHours = bucket === RISKY_NORRIS_PROXY_BUCKET ? rnBasketOffHoursLegs(now) : null;
  const live = compositeLiveStats(bucket, now, offHours != null ? rnOffHoursLegPrice(offHours) : undefined);
  if (live.value == null || live.as_of_date == null) return null;

  const asOf = live.as_of_date;
  const ymds = watchlistAnchorYmds(today, asOf, marketSessionsBack(NYSE, asOf, 5) ?? chileCalendarAddDays(asOf, -7));
  const values = compositeValuesAtYmds(meta, holdings, ymds, now);
  const anchors = {} as Record<WatchlistAnchorKey, DatedValue>;
  for (const key of WATCHLIST_ANCHOR_KEYS) anchors[key] = { value: values[key], ymd: ymds[key] ?? "" };
  // The proxy's own day change is live-vs-prior in CLP; carry the implied prior so it converts like every other leg.
  const dayPrior = live.day_pct != null ? live.value / (1 + live.day_pct / 100) : null;
  return {
    quote_currency: "clp",
    value: live.value,
    as_of_date: asOf,
    day_prior: { value: dayPrior, ymd: chileCalendarAddDays(asOf, -1) },
    anchors,
    ...(offHours != null ? { off_hours: { session: offHours.session, traded_at: offHours.traded_at } } : {}),
  };
}

/**
 * UF year-over-year growth as a decimal fraction (e.g. 0.047 = 4.7%).
 * Returns null if UF data is insufficient.
 */
export function ufYoyAnnualRate(today = chileCalendarTodayYmd()): number | null {
  const current = ufValueOnOrBefore(today);
  const prior = ufValueOnOrBefore(yoyAnchorYmd(today));
  if (current == null || prior == null || prior === 0) return null;
  return (current - prior) / prior;
}

/** Value, as-of date and change columns for one watchlist/marquee row, expressed in `unit`. */
export function watchlistStatsForRow(
  row: MarketDisplaySeriesRow,
  now = new Date(),
  unit: WatchlistDisplayUnit = "clp"
): WatchlistRowStats {
  const today = chileWallClockAt(now).ymd;
  if (row.kind === "fx_usd") return statsForFx(today, now);
  if (row.kind === "fx_pair") return statsForFxPair(row, today, now);

  let native: NativeRowStats | null = null;
  if (row.kind === "uf") native = nativeForUf(today);
  else if (row.kind === "fund_unit" && row.series_key) native = nativeForFundUnit(row, today);
  else if (row.kind === "equity" && row.series_key?.trim()) native = nativeForEquity(row, today, now);
  else if (row.kind === "composite" && row.series_key) native = nativeForComposite(row, today, now);

  return native != null ? toDisplayUnit(native, unit, today, now) : nullStats(unit);
}
