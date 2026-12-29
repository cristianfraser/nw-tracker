import { db } from "./db.js";
import { listAfpFundAccounts } from "./afpAccounts.js";
import { afpDisplaySeriesKey, isAfpWholeHistorySeriesKey } from "./afpUnoSeries.js";
import { fintualGoals } from "./fintualGoals.js";
import { equityQuoteCurrency } from "./equityQuote.js";
import { buildFxCoverageWithConversionWarnings, type FxCoverage } from "./fxCoverage.js";
import { clearFxConversionWarnings } from "./fxConversionWarnings.js";
import { runFxConversionWarningScan } from "./fxConversionWarningScan.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { convertCurrency, type DisplayUnitCode } from "./rates.js";
import {
  buildRatesCoverageNotices,
  RATES_SERIES,
  ratesInstrumentSeriesId,
  ratesRecentEntries,
  type RatesCoverageNotice,
  type RatesRecentEntry,
} from "./ratesPage.js";

const MAX_POINTS = 25_000;

const EQUITY_TICKER_ORDER = ["SPY", "VEA", "BTC-USD", "ETH-USD"] as const;

function fundSeriesOrder(): string[] {
  return [...fintualGoals().map((g) => g.seriesKey), ...listAfpFundAccounts().map((a) => afpDisplaySeriesKey(a.afp, a.fund)), "afc_cic"];
}

function sortEquityTickers(tickers: string[]): string[] {
  const uniq = [...new Set(tickers)];
  return uniq.sort((a, b) => {
    const ia = (EQUITY_TICKER_ORDER as readonly string[]).indexOf(a);
    const ib = (EQUITY_TICKER_ORDER as readonly string[]).indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
}

function sortFundSeriesKeys(keys: string[]): string[] {
  const uniq = [...new Set(keys)];
  const order = fundSeriesOrder();
  return uniq.sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
}

type Bar = { date: string; v: number };

/**
 * Converts a stored value from `quote` into `unit` on its day: the `rates.ts` walk at the mid,
 * read as of the day after `ymd` so today's point takes the stored close, never the live rate
 * (this payload reads stored history only and must not refetch on a live fx tick). Null when a
 * rate the walk needs is not on file on or before the day. The rate is memoized per (quote,
 * day) and applied as the walk would apply it: times a rate of one or more, else divided by the
 * reverse rate — so CLP/USD values are exactly close × CLP per USD and close ÷ CLP per USD.
 */
function storedValueConverter(unit: DisplayUnitCode): (v: number, quote: string, ymd: string) => number | null {
  const memo = new Map<string, { op: "mul" | "div"; rate: number } | null>();
  const rate = (from: string, to: string, ymd: string): number | null => {
    const asOfNextDay = new Date(`${chileCalendarAddDays(ymd, 1)}T16:00:00Z`);
    const r = convertCurrency(1, from, to, ymd, { side: "mid", now: asOfNextDay });
    return r != null && Number.isFinite(r) && r > 0 ? r : null;
  };
  return (v, quote, ymd) => {
    if (quote === unit) return v;
    const key = `${quote}|${ymd}`;
    let m = memo.get(key);
    if (m === undefined) {
      const fwd = rate(quote, unit, ymd);
      if (fwd == null) m = null;
      else if (fwd >= 1) m = { op: "mul", rate: fwd };
      else {
        const back = rate(unit, quote, ymd);
        m = back == null ? null : { op: "div", rate: back };
      }
      memo.set(key, m);
    }
    if (m == null) return null;
    return m.op === "mul" ? v * m.rate : v / m.rate;
  };
}

type MarketSeriesPointOut = {
  as_of_date: string;
  clp_per_usd: number | null;
  clp_per_uf: number | null;
  clp_per_eur: number | null;
  ipc_index: number | null;
  utm_clp: number | null;
  /** Each equity's close on the day in `unit` (its own quote converted at the day's stored rate). */
  equity: Record<string, number | null>;
  /** Each peso fund series' valor cuota on the day in `unit`. */
  fund_unit: Record<string, number | null>;
};

/**
 * `GET /api/market-series?unit=`: the rates page's history. Rate series (USD/CLP, UF, EUR/CLP,
 * EUR/USD, IPC, UTM) are facts in their own quote; equity closes and fund cuotas are expressed in `unit`
 * at the stored rate on or before each observation day.
 */
export function getMarketSeriesPayload(unit: DisplayUnitCode = "clp"): {
  unit: DisplayUnitCode;
  points: MarketSeriesPointOut[];
  equity_tickers: string[];
  fund_series_keys: string[];
  /** Yahoo CLP=X EOD (`fx_daily`) for Rates FX charts and conversions. */
  fx_usd_clp: { date: string; value: number }[];
  /** BCentral dólar observado (`fx_daily_bcentral`) — reference line on Rates FX chart. */
  fx_usd_clp_bcentral: { date: string; value: number }[];
  /** Buy / sell reference from `fx_daily_bid_ask`. */
  fx_usd_clp_buy: { date: string; value: number }[];
  fx_usd_clp_sell: { date: string; value: number }[];
  eur_clp: { date: string; value: number }[];
  /** EUR/USD (`fx_rates`, Yahoo EURUSD=X): dollars per euro, a rate in its own quote. */
  eur_usd: { date: string; value: number }[];
  fx_coverage: FxCoverage;
  /**
   * The latest stored entries on or before today of every series, newest first, keyed by series id (`usd_clp`,
   * `uf_clp`, `eur_clp`, `eur_usd`, `ipc`, `equity:<ticker>`, `fund_unit:<key>`): what the page
   * lists under each chart. Instrument entries are in `unit`.
   */
  recent: Record<string, RatesRecentEntry[]>;
  /** The coverage problems as the page lists them. */
  coverage_notices: RatesCoverageNotice[];
} {
  clearFxConversionWarnings();
  type FxR = { date: string; clp_per_usd: number };
  type UfR = { date: string; clp_per_uf: number };
  type EurR = { date: string; clp_per_eur: number };
  type IpcR = { date: string; ipc_index: number };
  type UtmR = { date: string; utm_clp: number };
  type EqR = { ticker: string; date: string; close: number };
  type FuR = { series_key: string; day: string; unit_value: number };

  const fxRows = db.prepare(`SELECT date, clp_per_usd FROM fx_daily ORDER BY date ASC`).all() as FxR[];
  const fxBcentralRows = db
    .prepare(`SELECT date, clp_per_usd FROM fx_daily_bcentral ORDER BY date ASC`)
    .all() as FxR[];
  const fxBidAskRows = db
    .prepare(
      `SELECT date, buy_clp_per_usd, sell_clp_per_usd FROM fx_daily_bid_ask ORDER BY date ASC`
    )
    .all() as { date: string; buy_clp_per_usd: number; sell_clp_per_usd: number }[];
  const ufRows = db.prepare(`SELECT date, clp_per_uf FROM uf_daily ORDER BY date ASC`).all() as UfR[];
  const eurRows = db.prepare(`SELECT date, clp_per_eur FROM eur_daily ORDER BY date ASC`).all() as EurR[];
  const eurUsdRows = db
    .prepare(`SELECT date, mid FROM fx_rates WHERE base = 'eur' AND quote = 'usd' ORDER BY date ASC`)
    .all() as { date: string; mid: number }[];
  const ipcRows = db.prepare(`SELECT date, ipc_index FROM ipc_daily ORDER BY date ASC`).all() as IpcR[];
  const utmRows = db.prepare(`SELECT date, utm_clp FROM utm_daily ORDER BY date ASC`).all() as UtmR[];
  // Index levels (a NULL currency) are points, not prices to convert into the unit.
  const eqRows = db
    .prepare(
      `SELECT ticker, trade_date AS date, close FROM equity_daily WHERE currency IS NOT NULL ORDER BY ticker, trade_date ASC`
    )
    .all() as EqR[];
  // The rates page shows peso fund series: a series quoted in another currency (a 401(k)'s dollar
  // fund) is not one of its series yet, as an index level is not an equity price above.
  // Nor is the price of one account through several pension managers, which nobody publishes.
  const fuRows = (
    db.prepare(`SELECT series_key, day, unit_value FROM fund_unit_daily WHERE currency = 'clp' ORDER BY series_key, day ASC`).all() as FuR[]
  ).filter((r) => !isAfpWholeHistorySeriesKey(r.series_key));

  const equityTickers = sortEquityTickers(eqRows.map((r) => r.ticker));
  const fundKeys = sortFundSeriesKeys(fuRows.map((r) => r.series_key));

  const eqBars = new Map<string, Bar[]>();
  for (const t of equityTickers) eqBars.set(t, []);
  for (const r of eqRows) {
    const arr = eqBars.get(r.ticker);
    if (arr) arr.push({ date: r.date, v: r.close });
  }

  const fuBars = new Map<string, Bar[]>();
  for (const k of fundKeys) fuBars.set(k, []);
  for (const r of fuRows) {
    const arr = fuBars.get(r.series_key);
    if (arr) arr.push({ date: r.day, v: r.unit_value });
  }

  const dateSet = new Set<string>();
  for (const r of fxRows) dateSet.add(r.date);
  for (const r of ufRows) dateSet.add(r.date);
  for (const r of eurRows) dateSet.add(r.date);
  for (const r of ipcRows) dateSet.add(r.date);
  for (const r of utmRows) dateSet.add(r.date);
  for (const r of eqRows) dateSet.add(r.date);
  for (const r of fuRows) dateSet.add(r.day);

  const sorted = [...dateSet].sort();
  const slice =
    sorted.length > MAX_POINTS ? sorted.slice(sorted.length - MAX_POINTS) : sorted;

  let fxPtr = -1;
  let lastFx: number | null = null;
  let ufPtr = -1;
  let lastUf: number | null = null;
  let eurPtr = -1;
  let lastEur: number | null = null;
  let ipcPtr = -1;
  let lastIpc: number | null = null;
  let utmPtr = -1;
  let lastUtm: number | null = null;

  const eqPtr = new Map<string, number>();
  const lastEqClose = new Map<string, number | null>();
  for (const t of equityTickers) {
    eqPtr.set(t, -1);
    lastEqClose.set(t, null);
  }

  const fuPtr = new Map<string, number>();
  const lastFuClp = new Map<string, number | null>();
  for (const k of fundKeys) {
    fuPtr.set(k, -1);
    lastFuClp.set(k, null);
  }

  const points: MarketSeriesPointOut[] = [];
  const convert = storedValueConverter(unit);
  const quoteOf = new Map(equityTickers.map((t) => [t, equityQuoteCurrency(t)] as const));
  const inUnit = (v: number | null, quote: string, d: string): number | null =>
    v == null || !Number.isFinite(v) ? null : convert(v, quote, d);

  for (const d of slice) {
    while (fxPtr + 1 < fxRows.length && fxRows[fxPtr + 1]!.date <= d) {
      fxPtr++;
      lastFx = fxRows[fxPtr]!.clp_per_usd;
    }
    while (ufPtr + 1 < ufRows.length && ufRows[ufPtr + 1]!.date <= d) {
      ufPtr++;
      lastUf = ufRows[ufPtr]!.clp_per_uf;
    }
    while (eurPtr + 1 < eurRows.length && eurRows[eurPtr + 1]!.date <= d) {
      eurPtr++;
      lastEur = eurRows[eurPtr]!.clp_per_eur;
    }
    while (ipcPtr + 1 < ipcRows.length && ipcRows[ipcPtr + 1]!.date <= d) {
      ipcPtr++;
      lastIpc = ipcRows[ipcPtr]!.ipc_index;
    }
    while (utmPtr + 1 < utmRows.length && utmRows[utmPtr + 1]!.date <= d) {
      utmPtr++;
      lastUtm = utmRows[utmPtr]!.utm_clp;
    }

    for (const t of equityTickers) {
      const bars = eqBars.get(t);
      if (!bars?.length) {
        lastEqClose.set(t, null);
        continue;
      }
      let i = eqPtr.get(t) ?? -1;
      while (i + 1 < bars.length && bars[i + 1]!.date <= d) i++;
      eqPtr.set(t, i);
      lastEqClose.set(t, i >= 0 ? bars[i]!.v : null);
    }

    for (const k of fundKeys) {
      const bars = fuBars.get(k);
      if (!bars?.length) {
        lastFuClp.set(k, null);
        continue;
      }
      let i = fuPtr.get(k) ?? -1;
      while (i + 1 < bars.length && bars[i + 1]!.date <= d) i++;
      fuPtr.set(k, i);
      lastFuClp.set(k, i >= 0 ? bars[i]!.v : null);
    }

    const fxOnD = fxPtr >= 0 && fxRows[fxPtr]!.date === d ? lastFx : null;
    const ufOnD = ufPtr >= 0 && ufRows[ufPtr]!.date === d ? lastUf : null;
    const eurOnD = eurPtr >= 0 && eurRows[eurPtr]!.date === d ? lastEur : null;
    const ipcOnD = ipcPtr >= 0 && ipcRows[ipcPtr]!.date === d ? lastIpc : null;
    const utmOnD = utmPtr >= 0 && utmRows[utmPtr]!.date === d ? lastUtm : null;

    const equity: Record<string, number | null> = {};
    let hasEquity = false;
    for (const t of equityTickers) {
      const bars = eqBars.get(t);
      const i = eqPtr.get(t) ?? -1;
      const onD = bars != null && i >= 0 && bars[i]!.date === d;
      const close = onD ? (lastEqClose.get(t) ?? null) : null;
      if (close != null) hasEquity = true;
      equity[t] = inUnit(close, quoteOf.get(t)!, d);
    }

    const fund_unit: Record<string, number | null> = {};
    let hasFund = false;
    for (const k of fundKeys) {
      const bars = fuBars.get(k);
      const i = fuPtr.get(k) ?? -1;
      const onD = bars != null && i >= 0 && bars[i]!.date === d;
      const c = onD ? (lastFuClp.get(k) ?? null) : null;
      if (c != null) hasFund = true;
      fund_unit[k] = inUnit(c, "clp", d);
    }

    if (fxOnD == null && ufOnD == null && eurOnD == null && ipcOnD == null && utmOnD == null && !hasEquity && !hasFund) {
      continue;
    }

    points.push({
      as_of_date: d,
      clp_per_usd: fxOnD,
      clp_per_uf: ufOnD,
      clp_per_eur: eurOnD,
      ipc_index: ipcOnD,
      utm_clp: utmOnD,
      equity,
      fund_unit,
    });
  }

  const fx_usd_clp = fxRows.map((r) => ({ date: r.date, value: r.clp_per_usd }));
  const eur_clp = eurRows.map((r) => ({ date: r.date, value: r.clp_per_eur }));
  const eur_usd = eurUsdRows.map((r) => ({ date: r.date, value: r.mid }));

  // The entries listed are the stored ones on or before today, so the first one is the value the
  // glance shows (the UF is published about a month ahead; the charts keep those days).
  const today = chileCalendarTodayYmd();
  const stored = (rows: readonly { date: string; value: number }[]) =>
    ratesRecentEntries(rows.filter((r) => r.date <= today));
  const observadoByDate = new Map(fxBcentralRows.map((r) => [r.date, r.clp_per_usd]));
  const bidAskByDate = new Map(fxBidAskRows.map((r) => [r.date, r]));
  const recent: Record<string, RatesRecentEntry[]> = {
    [RATES_SERIES.usdClp]: stored(fx_usd_clp).map((e) => ({
      ...e,
      observado: observadoByDate.get(e.date) ?? null,
      buy: bidAskByDate.get(e.date)?.buy_clp_per_usd ?? null,
      sell: bidAskByDate.get(e.date)?.sell_clp_per_usd ?? null,
    })),
    [RATES_SERIES.ufClp]: stored(ufRows.map((r) => ({ date: r.date, value: r.clp_per_uf }))),
    [RATES_SERIES.eurClp]: stored(eur_clp),
    [RATES_SERIES.eurUsd]: stored(eur_usd),
    [RATES_SERIES.ipc]: stored(ipcRows.map((r) => ({ date: r.date, value: r.ipc_index }))),
  };
  const observedInUnit = (pick: (p: MarketSeriesPointOut) => number | null | undefined) => {
    const rows: { date: string; value: number }[] = [];
    for (const p of points) {
      const v = pick(p);
      if (v != null) rows.push({ date: p.as_of_date, value: v });
    }
    return stored(rows);
  };
  for (const t of equityTickers) recent[ratesInstrumentSeriesId("equity", t)] = observedInUnit((p) => p.equity[t]);
  for (const k of fundKeys) recent[ratesInstrumentSeriesId("fund_unit", k)] = observedInUnit((p) => p.fund_unit[k]);

  runFxConversionWarningScan();
  const fx_coverage = buildFxCoverageWithConversionWarnings(unit);

  return {
    unit,
    points,
    equity_tickers: equityTickers,
    fund_series_keys: fundKeys,
    fx_usd_clp,
    fx_usd_clp_bcentral: fxBcentralRows.map((r) => ({ date: r.date, value: r.clp_per_usd })),
    fx_usd_clp_buy: fxBidAskRows.map((r) => ({ date: r.date, value: r.buy_clp_per_usd })),
    fx_usd_clp_sell: fxBidAskRows.map((r) => ({ date: r.date, value: r.sell_clp_per_usd })),
    eur_clp,
    eur_usd,
    fx_coverage,
    recent,
    coverage_notices: buildRatesCoverageNotices(fx_coverage),
  };
}
