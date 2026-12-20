import { memo } from "react";
import { cn } from "../../cn";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import type { ShortAmountForm } from "../../changeDisplayPreference";
import { plainNumberFlowParts, plainPercentNumberFlowParts, shortChangeNumberFlowParts } from "../../format";
import { AnimatedNumberFlow } from "./AnimatedNumberFlow";
import { DIGIT_ROLL_TIMING } from "../../motion";
import styles from "./CardGroupMetrics.module.css";
import type { DisplayUnit } from "../../queries/keys";

const METRIC_TIMING = { transformTiming: DIGIT_ROLL_TIMING, spinTiming: DIGIT_ROLL_TIMING };

type Props = {
  delta: number | null;
  animated?: boolean;
  className?: string;
  fractionDigits?: number;
} & (
  | {
      deltaFormat?: "absolute";
      /** The unit of the payload the delta comes from (a held payload keeps its own), not the
       * display unit: the number flow rolls, never flashes, when it changes. */
      unit: DisplayUnit;
      /** Write a large amount short («1,22M», `shortChangeNumberFlowParts`); omitted: in full. */
      shortForm?: ShortAmountForm;
    }
  | { deltaFormat: "percent"; unit?: undefined; shortForm?: undefined }
);

/**
 * Memoized (every prop is a primitive): its card re-renders on every price move, this figure only
 * when it changes. It follows the number format through its own subscription.
 */
export const DeltaMetricFlow = memo(function DeltaMetricFlow({
  delta,
  animated = true,
  className = "",
  fractionDigits = 0,
  deltaFormat = "absolute",
  unit,
  shortForm,
}: Props) {
  useDisplayPreferences();
  if (delta == null) {
    return (
      <span className={cn(styles.delta, className)}>
        <span className={cn(styles.deltaIcon, styles.deltaIconReserve)} aria-hidden>
          <span className={styles.deltaGlyph}>▲</span>
        </span>
        <span className={cn(styles.amount, styles.amountEmpty, "mono")}>—</span>
      </span>
    );
  }
  const sign = delta > 0 ? 1 : delta < 0 ? -1 : 0;
  const tone =
    sign > 0 ? styles.deltaUp : sign < 0 ? styles.deltaDown : "";
  // A short amount's letter («M») is drawn dimmer than its digits, so it reads as a unit.
  const shortNow =
    deltaFormat !== "percent" && shortForm != null && unit != null && shortChangeNumberFlowParts(delta, unit, shortForm) != null;
  return (
    <span className={cn(styles.delta, tone, className)}>
      <span className={styles.deltaIcon} aria-hidden>
        <span className={styles.deltaGlyph}>{sign > 0 ? "▲" : sign < 0 ? "▼" : "◆"}</span>
      </span>
      {/* Keyed by the form: going whole ↔ short (a row that stops fitting) is a redraw, not a roll, so
          the whole figure is never shown rolling into the short one. */}
      <AnimatedNumberFlow
        key={shortNow ? "short" : "whole"}
        value={delta}
        animated={animated}
        unit={unit ?? null}
        mapDisplayValue={(n) =>
          deltaFormat === "percent"
            ? plainPercentNumberFlowParts(n, fractionDigits)
            : ((shortForm != null && unit != null ? shortChangeNumberFlowParts(n, unit, shortForm) : null) ??
              plainNumberFlowParts(n, fractionDigits))
        }
        className={cn(styles.amount, shortNow && styles.amountShort, "mono")}
        transformTiming={METRIC_TIMING.transformTiming}
        spinTiming={METRIC_TIMING.spinTiming}
      />
    </span>
  );
});
