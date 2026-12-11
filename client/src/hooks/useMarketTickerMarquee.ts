import { useMemo } from "react";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { currencyFormatInfo, formatGroupedDecimal, formatGroupedDecimalTrimmed } from "../format";
import { useTranslation } from "../i18n";
import { useHeldMarketTicker } from "../queries/hooks";
import { useStructuralValue } from "../useStructuralValue";
import type { MarketDisplaySeriesRow, MarketTickerResponse } from "../types";
import { offHoursPriceOf, type OffHoursPrice } from "../components/offHours/OffHoursMark";

export type TickerMarqueeItem =
  | { kind: "uf"; label: string; value: string }
  | {
      kind: "usd_live";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
    }
  | {
      kind: "fx_pair";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
    }
  | {
      kind: "uno_a";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
    }
  | {
      kind: "risky_norris";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
    }
  | {
      kind: "risky_norris_proxy";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
    }
  | {
      kind: "equity";
      label: string;
      value: string;
      delta: number | null;
      fractionDigits: number;
      /** Priced by an off-hours trade: its session and time. */
      offHours: OffHoursPrice | null;
    };

function tickerLabel(ticker: string): string {
  if (ticker === "BTC-USD") return "BTC";
  if (ticker === "ETH-USD") return "ETH";
  return ticker;
}

/**
 * The server already expressed the value in the display unit; a currency without minor digits
 * (pesos) prints grouped with the decimals the value has (a cuota, a UF), any other with its
 * minor digits (dollars, euros: two). An index (`none`) reads as its level with two decimals.
 */
function formatMarqueeValue(value: number, currency: string): string {
  if (currency === "none") return formatGroupedDecimal(value, 2);
  const digits = currencyFormatInfo(currency).minorDigits;
  return digits === 0 ? formatGroupedDecimalTrimmed(value) : formatGroupedDecimal(value, digits);
}

/**
 * A rate in its quote currency: pesos grouped with the decimals the rate has (as the USD/CLP
 * chip), a cross rate near 1 (EUR/USD) with four decimals, as quoted.
 */
function formatRateValue(rate: number, quote: string): string {
  return currencyFormatInfo(quote).minorDigits === 0 ? formatGroupedDecimalTrimmed(rate) : formatGroupedDecimal(rate, 4);
}

type MarqueeLabels = {
  uf: string;
  usdLive: string;
  unoA: string;
  riskyNorris: string;
  riskyNorrisProxy: string;
};

function seriesLabel(row: MarketDisplaySeriesRow, fallback: MarqueeLabels): string {
  if (row.label_i18n_key === "marketTicker.uf") return fallback.uf;
  if (row.label_i18n_key === "marketTicker.usdLive") return fallback.usdLive;
  if (row.slug === "afp_uno_cuota_a") return fallback.unoA;
  if (row.slug === "fintual_risky_norris") return fallback.riskyNorris;
  if (row.slug === "fintual_risky_norris_proxy") return fallback.riskyNorrisProxy;
  return row.label;
}

function buildItemsFromSeriesConfig(
  payload: MarketTickerResponse,
  series: MarketDisplaySeriesRow[],
  labels: MarqueeLabels
): TickerMarqueeItem[] {
  const items: TickerMarqueeItem[] = [];
  const fxPairsByPair = new Map((payload.fx_pairs ?? []).map((p) => [p.pair, p]));
  const equitiesByTicker = new Map(payload.equities.map((e) => [e.ticker, e]));
  for (const row of series) {
    if (row.kind === "uf" && payload.uf != null && Number.isFinite(payload.uf.value)) {
      items.push({
        kind: "uf",
        label: seriesLabel(row, labels),
        value: formatMarqueeValue(payload.uf.value, payload.uf.currency),
      });
      continue;
    }
    if (row.kind === "fx_usd" && payload.usd != null && Number.isFinite(payload.usd.clp_per_usd)) {
      // The rate itself: CLP per USD whatever the display unit.
      items.push({
        kind: "usd_live",
        label: seriesLabel(row, labels),
        value: formatGroupedDecimalTrimmed(payload.usd.clp_per_usd),
        delta: payload.usd.delta_pct,
        fractionDigits: 2,
      });
      continue;
    }
    if (row.kind === "fx_pair") {
      // The rate itself (EUR/USD: dollars per euro) whatever the display unit.
      const pair = row.series_key == null ? undefined : fxPairsByPair.get(row.series_key);
      if (pair != null && Number.isFinite(pair.rate)) {
        items.push({
          kind: "fx_pair",
          label: seriesLabel(row, labels),
          value: formatRateValue(pair.rate, pair.quote),
          delta: pair.delta_pct,
          fractionDigits: 2,
        });
      }
      continue;
    }
    if (row.kind === "fund_unit" && row.series_key === "afp_uno_cuota_a" && payload.uno_a != null) {
      items.push({
        kind: "uno_a",
        label: seriesLabel(row, labels),
        value: formatMarqueeValue(payload.uno_a.value, payload.uno_a.currency),
        delta: payload.uno_a.delta_pct,
        fractionDigits: 2,
      });
      continue;
    }
    if (row.kind === "fund_unit" && row.slug === "fintual_risky_norris" && payload.risky_norris != null) {
      items.push({
        kind: "risky_norris",
        label: seriesLabel(row, labels),
        value: formatMarqueeValue(payload.risky_norris.value, payload.risky_norris.currency),
        delta: payload.risky_norris.delta_pct,
        fractionDigits: 2,
      });
      continue;
    }
    if (
      row.kind === "composite" &&
      row.series_key === "fintual_risky_norris_proxy" &&
      payload.risky_norris_proxy != null
    ) {
      items.push({
        kind: "risky_norris_proxy",
        label: seriesLabel(row, labels),
        value: formatMarqueeValue(payload.risky_norris_proxy.value, payload.risky_norris_proxy.currency),
        delta: payload.risky_norris_proxy.delta_pct,
        fractionDigits: 2,
      });
      continue;
    }
    if (row.kind === "equity" && row.series_key) {
      const eq = equitiesByTicker.get(row.series_key);
      if (eq != null && Number.isFinite(eq.value)) {
        items.push({
          kind: "equity",
          label: tickerLabel(row.series_key),
          value: formatMarqueeValue(eq.value, eq.currency),
          delta: eq.delta_pct,
          fractionDigits: 2,
          offHours: offHoursPriceOf(eq),
        });
      }
    }
  }
  return items;
}

function buildItems(payload: MarketTickerResponse, labels: MarqueeLabels): TickerMarqueeItem[] {
  const series = payload.marquee_series?.filter((s) => s.show_in_marquee === 1) ?? [];
  return buildItemsFromSeriesConfig(payload, series, labels);
}

export function useMarketTickerMarquee(): { items: TickerMarqueeItem[]; loading: boolean } {
  const { t } = useTranslation();
  // Items carry pre-formatted strings, so the memo must refresh on separator change; the
  // unit is part of the query key, so a toggle refetches the strip in the other currency.
  const { decimalSeparator, displayUnit } = useDisplayPreferences();
  const ticker = useHeldMarketTicker("ticker.marquee", displayUnit);
  const payload = ticker.data;

  const labels = useMemo(
    () => ({
      uf: t("marketTicker.uf"),
      usdLive: t("marketTicker.usdLive"),
      unoA: t("marketTicker.unoA"),
      riskyNorris: t("marketTicker.riskyNorris"),
      riskyNorrisProxy: t("watchlist.riskyNorrisProxy"),
    }),
    [t]
  );
  const built = useMemo(
    () => (payload ? buildItems(payload, labels) : []),
    [payload, labels, decimalSeparator]
  );
  // A refetch hands a new payload even when no figure moved: equal items keep their objects, so
  // the strip re-renders only what changed.
  const items = useStructuralValue(built);

  // Loading = nothing yet (first load) or the other unit's strip held while this unit's loads.
  return { items, loading: ticker.loading };
}
