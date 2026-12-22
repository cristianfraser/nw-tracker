import type { ReactNode } from "react";
import { CartesianGrid, Legend, Line, XAxis, YAxis } from "recharts";
import { AppLineChart } from "./AppLineChart";
import { CHART_TICK_TEXT_FILL, chartGridProps } from "../../chartTheme";

export type RatesLineSeries = {
  dataKey: string;
  /** Tooltip row label; defaults to the dataKey. */
  name?: string;
  stroke: string;
  strokeWidth?: number;
  strokeDasharray?: string;
  dot?: boolean | { r: number };
  /**
   * A series observed on few days (the buy / sell rates): its points are not joined across the
   * days without one. Default: joined, since rows are calendar days and a daily series has no
   * weekend or holiday observation.
   */
  sparse?: boolean;
};

const RATES_TICK_STYLE = { fill: CHART_TICK_TEXT_FILL, fontSize: 10 } as const;

/** Daily-rate line chart of the rates page's tiles (one line, or the four of USD/CLP). */
export function RatesLineChart({
  data,
  series,
  yAxisWidth,
  yBand,
  formatValue,
  legend,
}: {
  data: Record<string, string | number | null>[];
  series: readonly RatesLineSeries[];
  yAxisWidth: number;
  yBand: { domain: [number, number]; ticks: number[] } | null;
  /** Y-axis ticks and tooltip values. */
  formatValue: (n: number) => string;
  /** The lines' names, where the theme places a chart's legend over the plot; the tile names them otherwise. */
  legend?: ReactNode;
}) {
  return (
    <AppLineChart
      data={data}
      tooltip={{ formatValue: (v) => formatValue(v) }}
    >
      <CartesianGrid {...chartGridProps("var(--border)", 1)} />
      {legend ? <Legend content={() => legend} /> : null}
      <XAxis dataKey="date" tick={RATES_TICK_STYLE} tickMargin={4} minTickGap={32} />
      <YAxis
        tick={RATES_TICK_STYLE}
        tickFormatter={(v) => formatValue(Number(v))}
        width={yAxisWidth}
        domain={yBand ? yBand.domain : ["auto", "auto"]}
        ticks={yBand ? yBand.ticks : undefined}
      />
      {series.map((s) => (
        <Line
          key={s.dataKey}
          type="monotone"
          dataKey={s.dataKey}
          name={s.name ?? s.dataKey}
          stroke={s.stroke}
          dot={s.dot ?? false}
          strokeWidth={s.strokeWidth ?? 2}
          strokeDasharray={s.strokeDasharray}
          connectNulls={!s.sparse}
        />
      ))}
    </AppLineChart>
  );
}
