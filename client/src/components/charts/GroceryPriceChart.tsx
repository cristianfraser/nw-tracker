import { CartesianGrid, Line, XAxis, YAxis } from "recharts";
import { AppLineChart } from "./AppLineChart";
import { CHART_TICK_TEXT_FILL, chartGridProps } from "../../chartTheme";

/** A product's price per purchase day (the groceries page), on the axis the page built. */
export function GroceryPriceChart({
  data,
  yScale,
  formatPrice,
}: {
  data: readonly { date: string; price: number | null }[];
  yScale: { domain: [number, number]; ticks: number[] };
  formatPrice: (v: number) => string;
}) {
  return (
    <AppLineChart
      data={[...data]}
      tooltip={{
        formatValue: (v) => formatPrice(Number(v)),
        formatLabel: (l) => String(l),
      }}
    >
      <CartesianGrid {...chartGridProps("var(--border)", 1)} />
      <XAxis dataKey="date" tick={{ fill: CHART_TICK_TEXT_FILL, fontSize: 10 }} minTickGap={24} />
      <YAxis
        tick={{ fill: CHART_TICK_TEXT_FILL, fontSize: 10 }}
        width={52}
        tickFormatter={(v: number) => formatPrice(v)}
        domain={yScale.domain}
        ticks={yScale.ticks}
      />
      <Line type="monotone" dataKey="price" stroke="var(--series-primary, var(--accent))" strokeWidth={2} dot />
    </AppLineChart>
  );
}
