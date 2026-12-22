import type { ReactNode } from "react";
import { desaturateStroke } from "../../chartColors";
import { seriesColor } from "../../chartTheme";
import { expenseKindLabel, useTranslation } from "../../i18n";
import type { FlowExpenseChartPoint, RealEstateChartSeriesDto } from "../../types";
import { StackedExpensesChart } from "./StackedExpensesChart";

/**
 * One hue per bill kind, the token the property page's cost chart gives it (`DeptoCharts.tsx`); the alternate scheme is the same hue, slightly desaturated. Order comes
 * from the server's series (stacking order), never from this map.
 */
const KIND_COLORS: Record<RealEstateChartSeriesDto["kind"], string> = {
  mortgage_carrying: seriesColor("cat-9", "#a5b4fc"),
  mortgage_amortization: seriesColor("cat-10", "#3730a3"),
  mortgage_extra_amortization: seriesColor("cat-1", "#6366f1"),
  rent: seriesColor("cat-3", "#8b5cf6"),
  gastos_comunes: seriesColor("cat-5", "#ec4899"),
  electricidad: seriesColor("cat-4", "#eab308"),
  water: seriesColor("cat-7", "#06b6d4"),
  internet: seriesColor("cat-2", "#22c55e"),
  gas: seriesColor("cat-8", "#ef4444"),
  contribuciones: seriesColor("cat-6", "#f97316"),
  management_fee: seriesColor("cat-11", "#14b8a6"),
};

const ALTERNATE_SATURATION = 0.7;

function billColor(s: RealEstateChartSeriesDto): string {
  const base = KIND_COLORS[s.kind];
  return s.scheme === "base" ? base : desaturateStroke(base, ALTERNATE_SATURATION);
}

/**
 * Gastos › Inmuebles: bills stacked by kind, places alternating between two schemes. One legend
 * entry per kind hides that kind for every place.
 */
export function RealEstateExpensesChart({
  title,
  controls,
  points,
  series,
  kinds,
  placeLabels,
  xAxisGranularity = "month",
  loading,
}: {
  title: string;
  /** Per-surface Período/Rango controls, rendered next to the title. */
  controls?: ReactNode;
  points: FlowExpenseChartPoint[];
  /** The scope's series in stacking order (from the payload). */
  series: readonly RealEstateChartSeriesDto[];
  /** The kinds drawn, in stacking order (from the payload): the legend's order. */
  kinds: readonly RealEstateChartSeriesDto["kind"][];
  placeLabels: ReadonlyMap<string, string>;
  xAxisGranularity?: "month" | "year";
  loading?: boolean;
}) {
  const { t } = useTranslation();
  // Labels translated at render (a language change re-renders the tree).
  const stacked = series.map((s) => ({
    dataKey: s.data_key,
    label: `${placeLabels.get(s.place_slug) ?? s.place_slug} · ${expenseKindLabel(s.kind)}`,
    color: billColor(s),
    legendKey: s.kind,
  }));
  const legend = kinds.map((k) => ({
    key: k,
    label: expenseKindLabel(k),
    color: KIND_COLORS[k],
  }));
  return (
    <StackedExpensesChart
      title={title}
      titleAs="h2"
      controls={controls}
      points={points}
      series={stacked}
      legend={legend}
      emptyMessage={t("charts.noExpensesInPeriod")}
      // A place's bills are pesos (their native currency), whatever the display unit.
      displayUnit="clp"
      xAxisGranularity={xAxisGranularity}
      showTotalLine={false}
      loading={loading}
    />
  );
}
