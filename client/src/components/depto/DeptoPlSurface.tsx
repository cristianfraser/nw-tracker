import { useState } from "react";
import { monthEndUtcYmd } from "../../calendarMonth";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { dailyPayloadPending } from "../../queries/pageShapeReady";
import { useHeldDailySeries, type DailySeriesScope } from "../../queries/hooks";
import { useSurfacePrefs } from "../../surfaceDisplayPrefs";
import { clipMonthsThenRollup, timeRangeToDays } from "../../timeRange";
import type { DailySeriesResponse, DeptoPropertyPlBandDto } from "../../types";
import { SurfaceControls } from "../ui/SurfaceControls";
import { loadableClass } from "../ui/Loadable";
import { ChartBox, PlChart, type PlBand, type PlGrain, type PlMode, type PlPoint } from "./DeptoCharts";
import styles from "./Depto.module.css";

type MonthRow = PlPoint & { as_of_date: string };

/** The served months as chart points, dated by their month-end (the Rango's clip rule for months). */
function monthRows(pl: DeptoPropertyPlBandDto): MonthRow[] {
  return pl.months.map((m) => ({
    key: m.month,
    as_of_date: monthEndUtcYmd(m.month),
    pl: m.pl,
    value_change: m.value_change,
    pl_cumulative: m.pl_cumulative,
    closing: m.closing,
  }));
}

/** Months inside the Rango → calendar years: flows summed, the running P/L and the value sampled at the year's last month. */
function rollupYears(months: readonly MonthRow[]): PlPoint[] {
  const out: PlPoint[] = [];
  for (const m of months) {
    const year = m.key.slice(0, 4);
    const last = out[out.length - 1];
    if (last?.key === year) {
      last.pl += m.pl;
      last.value_change = m.value_change == null ? last.value_change : (last.value_change ?? 0) + m.value_change;
      last.pl_cumulative = m.pl_cumulative;
      last.closing = m.closing;
    } else {
      out.push({ key: year, pl: m.pl, value_change: m.value_change, pl_cumulative: m.pl_cumulative, closing: m.closing });
    }
  }
  return out;
}

/**
 * Calendar-year bands over the bars. A year's total is the server's (`pl.years`) and is shown only
 * when all of that year's months are in view; a year the Rango cuts (or a day grain) is labelled only.
 */
function yearBands(keys: readonly string[], pl: DeptoPropertyPlBandDto | null): PlBand[] {
  const bands: PlBand[] = [];
  keys.forEach((k, i) => {
    const year = k.slice(0, 4);
    const last = bands[bands.length - 1];
    if (last?.label === year) last.last = i;
    else bands.push({ label: year, first: i, last: i, pl: null, value_change: null });
  });
  if (pl) {
    for (const b of bands) {
      const served = pl.years.find((y) => y.year === b.label);
      if (served && keys[b.first] === served.first_month && keys[b.last] === served.last_month) {
        b.pl = served.pl;
        b.value_change = served.value_change;
      }
    }
  }
  return bands;
}

/**
 * The day grain from the daily series: the day's P/L and change of value, the all-time P/L level and
 * the value. Days before the scope holds anything (no value yet) are left out; a gap after that throws.
 */
function dayPoints(series: DailySeriesResponse): PlPoint[] {
  const accumulated = series.perf_levels?.accumulated;
  if (!accumulated || accumulated.length !== series.points.length) {
    throw new Error("depto P/L: the daily series came without its perf levels");
  }
  const out: PlPoint[] = [];
  series.points.forEach((p, i) => {
    if (p.value == null || p.pl == null) {
      if (out.length === 0) return;
      throw new Error(`depto P/L: the daily series has no value or P/L on ${p.as_of_date}`);
    }
    out.push({ key: p.as_of_date, pl: p.pl, value_change: p.delta, pl_cumulative: accumulated[i]!, closing: p.value });
  });
  return out;
}

/**
 * The property P/L band's chart with its controls: «P/L | Δ valor» and its own Período (D/M/A) +
 * Rango. Months come from the glance (`pl`), years are its months inside the Rango rolled up, days
 * the daily series of `scope` (the property account, or the real-estate group) with its perf levels.
 * `pl` undefined while the glance is pending; `scope` null while the page does not know it yet.
 */
export function DeptoPlSurface({
  pl,
  unit,
  scope,
  surfaceId,
  loading,
}: {
  pl: DeptoPropertyPlBandDto | undefined;
  unit: string;
  scope: DailySeriesScope | null;
  surfaceId: string | null;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  const [mode, setMode] = useState<PlMode>("pl");
  const prefs = useSurfacePrefs(surfaceId, "month", "3y");
  const isDaily = prefs.period === "day";
  const daily = useHeldDailySeries("depto.plDaily", scope ?? {}, displayUnit, timeRangeToDays(prefs.range), isDaily && scope != null, {
    perfLevels: true,
  });
  const dailyPending = dailyPayloadPending(isDaily, daily);

  const grain: PlGrain = prefs.period;
  let points: PlPoint[] = [];
  let bands: PlBand[] = [];
  let shownUnit = unit;
  if (isDaily) {
    if (!dailyPending && daily.data) {
      points = dayPoints(daily.data);
      bands = yearBands(
        points.map((p) => p.key),
        null
      );
      shownUnit = daily.data.unit;
    }
  } else if (pl) {
    const period = prefs.period === "year" ? "year" : "month";
    const rows = clipMonthsThenRollup(monthRows(pl), period, prefs.range, rollupYears);
    points = rows;
    bands = period === "month" ? yearBands(rows.map((r) => r.key), pl) : [];
  }

  return (
    <div className={loadableClass(loading || (isDaily && daily.loading), styles.bandChart)}>
      <div className={styles.plControls}>
        <SurfaceControls period={prefs.period} onPeriodChange={prefs.setPeriod} range={prefs.range} onRangeChange={prefs.setRange} />
        <span className={styles.plMode} data-toolbar="">
          <button type="button" className={mode === "pl" ? styles.on : undefined} aria-pressed={mode === "pl"} onClick={() => setMode("pl")}>
            {t("accountDetail.depto.plMode")}
          </button>
          <button type="button" className={mode === "value" ? styles.on : undefined} aria-pressed={mode === "value"} onClick={() => setMode("value")}>
            {t("accountDetail.depto.valueChangeMode")}
          </button>
        </span>
      </div>
      <ChartBox ariaLabel={t("accountDetail.depto.plChart")}>
        {(cw, ch) => <PlChart points={points} bands={bands} grain={grain} mode={mode} unit={shownUnit} w={cw} h={ch} />}
      </ChartBox>
    </div>
  );
}
