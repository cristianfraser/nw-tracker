import { memo } from "react";
import { cn } from "../../cn";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { pctChangeNumberFlowParts } from "../../format";
import type { DisplayUnit } from "../../queries/keys";
import { AnimatedNumberFlow } from "./AnimatedNumberFlow";
import { DeltaMetricFlow } from "./DeltaMetricFlow";
import { DIGIT_ROLL_TIMING } from "../../motion";
import styles from "./CardGroupMetrics.module.css";

type Props = {
  /** The change in `unit` (null: none on file). */
  delta: number | null;
  /**
   * The server's % for the same period, a FRACTION (`navCardPct`); null prints «—». Undefined:
   * this figure has no % (a liability: its P/L is a cost), so it is the amount in every mode.
   */
  pct: number | null | undefined;
  /** The payload's unit. */
  unit: DisplayUnit;
  /** The card's shared decimals for amounts (`cardDeltaFractionDigits`). */
  fractionDigits?: number;
  animated?: boolean;
  /** In «both», write an amount of a thousand or more short (the cards); the sheet has room. */
  short?: boolean;
  /** In «both», leave out a % that prints as zero («0,0%»), the amount alone (a card's day). */
  hideZeroPct?: boolean;
  /** Where «both» has no room (a phone sheet's breakdown rows): the % alone instead. */
  bothAsPct?: boolean;
};

/** -1 / 0 / 1 for the shown change: the amount's sign, else the %'s; 0 when the % rounds to zero alone. */
function changeSign(delta: number | null, pct: number | null | undefined): -1 | 0 | 1 {
  const v = delta ?? pct ?? 0;
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/** Whether `fraction` prints as zero at `decimals` (a «0,0%» chip reads flat, whatever the amount). */
function pctRoundsToZero(fraction: number, decimals: number): boolean {
  return Math.round(Math.abs(fraction) * 100 * 10 ** decimals) === 0;
}

/**
 * The % as a tinted chip (B2): unsigned, colour by direction; with `arrow` (the «%» mode, where it
 * stands alone) a small ▲▼ inside it, so the direction never rests on colour alone.
 */
function PctChip({
  pct,
  sign,
  decimals,
  arrow,
  animated,
  enter = false,
}: {
  pct: number | null;
  sign: -1 | 0 | 1;
  decimals: number;
  arrow: boolean;
  animated: boolean;
  /** Fade in when it appears (a day chip back from «0,0%»). */
  enter?: boolean;
}) {
  if (pct == null) {
    return <span className={cn(styles.chip, styles.chipFlat, "mono")}>—</span>;
  }
  const shownSign = pctRoundsToZero(pct, decimals) ? 0 : sign;
  const tone = shownSign > 0 ? styles.chipUp : shownSign < 0 ? styles.chipDown : styles.chipFlat;
  return (
    <span className={cn(styles.chip, tone, enter && styles.chipEnter, "mono")}>
      {arrow ? (
        <span className={styles.chipArrow} aria-hidden>
          {shownSign > 0 ? "▲" : shownSign < 0 ? "▼" : "◆"}
        </span>
      ) : null}
      {/* The figure is unsigned; a screen reader still hears the direction. */}
      {shownSign < 0 ? <span className="visually-hidden">−</span> : null}
      <AnimatedNumberFlow
        value={pct}
        animated={animated}
        unit={null}
        mapDisplayValue={(n) => pctChangeNumberFlowParts(n, decimals)}
        transformTiming={DIGIT_ROLL_TIMING}
        spinTiming={DIGIT_ROLL_TIMING}
      />
    </span>
  );
}

/**
 * One change on a card or in its sheet, as the «Changes shown as» setting says: the amount
 * (▲▼ + figure), the % chip, or both — in «both» a large peso amount short (`short`). Memoized
 * (primitive props); it follows the preferences through its own subscription.
 */
export const ChangeFigure = memo(function ChangeFigure({
  delta,
  pct,
  unit,
  fractionDigits = 0,
  animated = true,
  short = true,
  hideZeroPct = false,
  bothAsPct = false,
}: Props) {
  const { changeDisplay, shortAmounts, pctDecimals } = useDisplayPreferences();
  const mode = pct === undefined ? "abs" : bothAsPct && changeDisplay === "both" ? "pct" : changeDisplay;
  if (mode === "abs" || pct === undefined) {
    return <DeltaMetricFlow delta={delta} animated={animated} unit={unit} fractionDigits={fractionDigits} />;
  }
  const sign = changeSign(delta, pct);
  if (mode === "pct") {
    return <PctChip pct={pct} sign={sign} decimals={pctDecimals} arrow animated={animated} />;
  }
  return (
    <span className={styles.both}>
      <DeltaMetricFlow
        delta={delta}
        animated={animated}
        unit={unit}
        fractionDigits={fractionDigits}
        shortForm={short ? shortAmounts : undefined}
      />
      {/* One tree with or without the chip, so the amount keeps rolling when a «0,0%» day chip
          comes or goes; the chip fades in (`.chipEnter`). */}
      {hideZeroPct && pct != null && pctRoundsToZero(pct, pctDecimals) ? null : (
        <PctChip
          pct={pct}
          sign={sign}
          decimals={pctDecimals}
          arrow={false}
          animated={animated}
          enter={animated && hideZeroPct}
        />
      )}
    </span>
  );
});
