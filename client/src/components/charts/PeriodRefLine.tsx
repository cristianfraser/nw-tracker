import { ReferenceLine } from "recharts";
import { UNDER_SERIES_Z_INDEX } from "./chartZIndex";
import { CHART_LABEL_FILL, CHART_REF_LINE_STROKE, chartFontSize } from "../../chartTheme";

/**
 * The dotted vertical "current period" marker shared by the CC historial chart and the expenses
 * chart. Drawn under the series.
 */
export function renderPeriodRefLine({ x, label }: { x: string; label?: string }) {
  return (
    <ReferenceLine
      key={`period-ref-${x}`}
      x={x}
      stroke={CHART_REF_LINE_STROKE}
      strokeDasharray="4 4"
      strokeWidth={1.5}
      zIndex={UNDER_SERIES_Z_INDEX}
      label={
        label
          ? {
              value: label,
              position: "insideTopRight",
              fill: CHART_LABEL_FILL,
              fontSize: chartFontSize(10),
            }
          : undefined
      }
    />
  );
}
