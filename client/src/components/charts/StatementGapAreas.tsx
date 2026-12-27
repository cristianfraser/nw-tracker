import { useId, type ReactNode } from "react";
import { ReferenceArea } from "recharts";
import type { StatementGapSpanDto } from "nw-tracker-contracts/dto/creditCard";
import { CHART_LABEL_FILL, chartFontSize } from "../../chartTheme";
import { useTranslation } from "../../i18n";
import { UNDER_SERIES_Z_INDEX } from "./chartZIndex";
import { statementGapRuns, type ChartGrain } from "./statementGapRuns";

/** A run shorter than this share of the axis has no room for its label. */
const LABEL_MIN_SHARE = 0.12;

/**
 * The hatched mark over the stretch of a card's chart no statement answers for: the checking page's gap marker
 * (`CheckingStatement.module.css` `.gap`) on a Recharts axis. `areas` goes inside the chart, under its series. With
 * `label` "cardDebt" it marks a total that leaves a card's debt out for that time.
 */
export function useStatementGapAreas(
  spans: readonly StatementGapSpanDto[] | undefined,
  label: "statements" | "cardDebt" = "statements"
): {
  any: boolean;
  areas: (keys: readonly string[], grain: ChartGrain, between?: boolean) => ReactNode;
} {
  const { t } = useTranslation();
  const pattern = `statement-gap${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  if (spans == null || spans.length === 0) return { any: false, areas: () => null };
  return {
    any: true,
    areas: (keys, grain, between) => {
      const runs = statementGapRuns(keys, spans, grain, between);
      if (runs.length === 0) return null;
      return [
        <defs key="statement-gap-pattern">
          <pattern id={pattern} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1={0} x2={0} y1={0} y2={6} style={{ stroke: "var(--muted, #94a3b8)" }} strokeOpacity={0.45} strokeWidth={1.5} />
          </pattern>
        </defs>,
        ...runs.map(({ x1, x2 }) => (
          <ReferenceArea
            key={`statement-gap-${x1}`}
            x1={x1}
            x2={x2}
            fill={`url(#${pattern})`}
            fillOpacity={1}
            stroke="var(--muted, #94a3b8)"
            strokeOpacity={0.5}
            strokeDasharray="3 3"
            zIndex={UNDER_SERIES_Z_INDEX}
            label={
              keys.indexOf(x2) - keys.indexOf(x1) + 1 >= keys.length * LABEL_MIN_SHARE
                ? { value: t(label === "cardDebt" ? "charts.cardDebtGap" : "charts.statementGap"), position: "insideBottom", fill: CHART_LABEL_FILL, fontSize: chartFontSize(10) }
                : undefined
            }
          />
        )),
      ];
    },
  };
}
