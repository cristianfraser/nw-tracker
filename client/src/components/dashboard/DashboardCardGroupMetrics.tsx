import { memo, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { cn } from "../../cn";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import {
  roundedMetricDelta,
  roundedMetricDeposits,
  type CardGroupMetrics,
  type CardGroupMetricsByPeriod,
} from "../../dashboardCardBreakdown";
import {
  accountingCurrencyNumberFlowParts,
  shortChangeNumberFlowParts,
  currencyHasAdaptiveCardDecimals,
  minAdaptiveUsdFractionDigits,
} from "../../format";
import type { DisplayUnit } from "../../queries/keys";
import { useTranslation } from "../../i18n";
import { cardPeriodPct as periodPct } from "../../navCardPct";
import type { NavPctByPeriod } from "../../types";
import { useIsNarrowViewport } from "../../useIsNarrowViewport";
import { ChangeFigure } from "./ChangeFigure";
import { AnimatedNumberFlow } from "./AnimatedNumberFlow";
import { DashboardCardsValueGroup } from "./DashboardCardValue";
import { formatSignedMoney } from "../account/positionGlanceLayout";
import { Tooltip } from "../ui/Tooltip";
import { ValuationIncompleteNote } from "./ValuationIncompleteNote";
import type { ValuationIncompleteBlockDto } from "nw-tracker-contracts/dto/valuationIncomplete";
import styles from "./CardGroupMetrics.module.css";
import { DIGIT_ROLL_TIMING } from "../../motion";
const METRIC_TIMING = {
  transformTiming: DIGIT_ROLL_TIMING,
  spinTiming: DIGIT_ROLL_TIMING,
};

type Props = {
  /** All three period slices; rows carry no visible labels (tooltip + a11y text only). */
  metricsByPeriod: CardGroupMetricsByPeriod;
  /**
   * The server's % per period that goes with `metricsByPeriod` (`navCardPct`: `child` ↔
   * `row_pct`, `parent` ↔ `parent_pct`). Undefined: the card shows no % (a liability).
   */
  pct?: NavPctByPeriod;
  /** The unit the card shows (its metrics are in it). */
  unit: DisplayUnit;
  animated?: boolean;
  /** The accounts the figures leave out (`valuation_incomplete` of the node's card metrics). */
  incomplete?: ValuationIncompleteBlockDto;
};


/** Shared decimal alignment for every Δ on the card (the balance-row day Δ included). */
export function cardDeltaFractionDigits(
  metricsByPeriod: CardGroupMetricsByPeriod,
  unit: DisplayUnit
): number {
  if (!currencyHasAdaptiveCardDecimals(unit)) return 0;
  return minAdaptiveUsdFractionDigits([
    roundedMetricDelta(metricsByPeriod.month, unit, "total"),
    roundedMetricDelta(metricsByPeriod.day, unit, "period"),
    roundedMetricDelta(metricsByPeriod.month, unit, "period"),
    roundedMetricDelta(metricsByPeriod.year, unit, "period"),
  ]);
}

/**
 * The day P/L's tooltip: its name, and when off-hours trades priced part of the card, the one day
 * figure's two parts — the regular session's change and what off-hours trades add.
 */
function DayPlTooltip({ day, unit, label }: { day: CardGroupMetrics; unit: DisplayUnit; label: string }) {
  const { t } = useTranslation();
  if (day.off_hours_delta === undefined) return <>{label}</>;
  const part = (v: number | null | undefined) => (v == null ? "—" : formatSignedMoney({ value: v, currency: unit }));
  return (
    <span className={styles.dayPlTip}>
      <span className={styles.dayPlTipTitle}>{label}</span>
      <span>{t("dashboard.cardBreakdown.dayRegularSession")}</span>
      <span className="mono">{part(day.regular_session_delta)}</span>
      <span>{t("dashboard.cardBreakdown.dayOffHours")}</span>
      <span className="mono">{part(day.off_hours_delta)}</span>
    </span>
  );
}

/**
 * Day P/L rendered on the card's balance row (`valueDelta` slot of the card components) —
 * the day period has no deposits row of its own, only this Δ: one figure, off-hours trades
 * included, its parts in the tooltip. Label lives in the tooltip and a11y text, not the layout.
 */
export function CardValueDayPl({
  metricsByPeriod,
  pct,
  unit,
  animated = true,
}: Props) {
  const { t } = useTranslation();
  // On a phone the day is a line of its own under the balance (`DashboardCardGroupMetrics`).
  const narrow = useIsNarrowViewport();
  if (narrow) return null;
  const label = t("dashboard.cardBreakdown.periodDeltaDay");
  const fractionDigits = cardDeltaFractionDigits(metricsByPeriod, unit);
  return (
    <Tooltip content={<DayPlTooltip day={metricsByPeriod.day} unit={unit} label={label} />}>
      <span className={styles.valueDayPl}>
        <span className="visually-hidden">{label}</span>
        <ChangeFigure
          delta={roundedMetricDelta(metricsByPeriod.day, unit, "period")}
          pct={periodPct(pct, "day")}
          animated={animated}
          unit={unit}
          fractionDigits={fractionDigits}
          hideZeroPct
        />
      </span>
    </Tooltip>
  );
}

/** Bare deposits/amount cell (also used by the leaf-bucket accounts summary table). Memoized like `DeltaMetricFlow`. */
export const DepositedMetricFlow = memo(function DepositedMetricFlow({
  value,
  unit,
  animated,
  short = false,
}: {
  value: number | null;
  unit: DisplayUnit;
  animated: boolean;
  /** Write a million or more short («$50,12M», `shortChangeNumberFlowParts`), negatives in parentheses. */
  short?: boolean;
}) {
  const { shortAmounts } = useDisplayPreferences();
  if (value == null) {
    return <span className={cn(styles.amount, styles.amountEmpty, "mono")}>—</span>;
  }
  // A short amount's letter («M») is drawn dimmer than its digits (`.amountShort`), so it reads as a
  // unit, not a digit; a negative's closing parenthesis then sits outside the figure, at full tone.
  const shortNow = short && shortChangeNumberFlowParts(value, unit, shortAmounts) != null;
  const closeParen = shortNow && accountingCurrencyNumberFlowParts(value, unit, "bare").suffix;
  return (
    <>
      <AnimatedNumberFlow
        value={value}
        animated={animated}
        unit={unit}
        mapDisplayValue={(n) => {
          const full = accountingCurrencyNumberFlowParts(n, unit, "bare");
          const parts = short ? shortChangeNumberFlowParts(n, unit, shortAmounts) : null;
          if (!parts) return full;
          return { ...parts, prefix: full.prefix };
        }}
        className={cn(styles.amount, shortNow && styles.amountShort, "mono")}
        transformTiming={METRIC_TIMING.transformTiming}
        spinTiming={METRIC_TIMING.spinTiming}
      />
      {closeParen ? <span className={cn(styles.amount, "mono")}>{closeParen}</span> : null}
    </>
  );
});

/** When the width or a display setting changes, start again whole: `reset` is called. */
function useFitReset(ref: RefObject<HTMLElement | null>, reset: () => void) {
  const prefs = useDisplayPreferences();
  const prefsKey = `${prefs.changeDisplay}|${prefs.shortAmounts}|${prefs.pctDecimals}|${prefs.decimalSeparator}`;
  const resetRef = useRef(reset);
  resetRef.current = reset;
  // Only on a change: on mount a row may already have asked to go short in this same pass.
  const shownKey = useRef(prefsKey);
  useLayoutEffect(() => {
    if (shownKey.current === prefsKey) return;
    shownKey.current = prefsKey;
    resetRef.current();
  }, [prefsKey]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        resetRef.current();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
}

/** The room a row keeps between its two figures, in its own font's ems: closer than this they do not fit. */
const ROW_FIGURES_GAP_EM = 0.8;

/** Whether a row's two figures overlap or come closer than `ROW_FIGURES_GAP_EM`: the row box keeps its
 * width, so compare their drawn edges (zero-width pieces, like the screen-reader text, left out). */
function rowFiguresOverlap(row: HTMLElement): boolean {
  const [left, right] = [...row.children] as HTMLElement[];
  if (!left || !right) return false;
  const rects = (el: HTMLElement) =>
    [el, ...el.querySelectorAll("*")].map((n) => n.getBoundingClientRect()).filter((r) => r.width > 1);
  const gap = parseFloat(getComputedStyle(row).fontSize) * ROW_FIGURES_GAP_EM;
  return Math.max(...rects(left).map((r) => r.right)) > Math.min(...rects(right).map((r) => r.left)) - gap;
}

/**
 * A card row's figures stay whole while they fit. When they overlap, the card's deposits go short
 * — every row's, so the column reads in one unit (`onDepositsOverflow`) — and if the row still
 * overlaps, its own P/L goes short too.
 */
function useRowFit(shortDeposits: boolean, onDepositsOverflow: () => void) {
  const [shortDelta, setShortDelta] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useFitReset(ref, () => setShortDelta(false));
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row || shortDelta || !rowFiguresOverlap(row)) return;
    if (!shortDeposits) onDepositsOverflow();
    else setShortDelta(true);
  });
  return { ref, shortDelta };
}

/** One `deposits | Δ` row; labels are tooltips + visually-hidden text only. */
function MetricsRow({
  deposited,
  depositedLabel,
  delta,
  pct,
  deltaLabel,
  deltaFractionDigits,
  unit,
  animated,
  dim = false,
  shortDeposits,
  onDepositsOverflow,
}: {
  /** The card's deposits are written short (one of its rows did not fit them whole). */
  shortDeposits: boolean;
  onDepositsOverflow: () => void;
  deposited: number | null;
  depositedLabel: string;
  delta: number | null;
  /** The period's % (a fraction or null); undefined: the card shows none. */
  pct: number | null | undefined;
  deltaLabel: string;
  deltaFractionDigits: number;
  unit: DisplayUnit;
  animated: boolean;
  dim?: boolean;
}) {
  const fit = useRowFit(shortDeposits, onDepositsOverflow);
  const shortDelta = fit.shortDelta;
  return (
    <div ref={fit.ref} className={cn(styles.row, dim && styles.rowDim)}>
      <Tooltip content={depositedLabel}>
        <span className={styles.deposited}>
          <span className="visually-hidden">{depositedLabel}</span>
          {/* Only the P/L figures animate (and the card's balance); the deposits stay still. */}
          <DepositedMetricFlow value={deposited} unit={unit} animated={false} short={shortDeposits} />
        </span>
      </Tooltip>
      <Tooltip content={deltaLabel}>
        <span className={styles.deltaWrap}>
          <ChangeFigure
            delta={delta}
            pct={pct}
            animated={animated}
            fractionDigits={deltaFractionDigits}
            unit={unit}
            short={shortDelta}
          />
        </span>
      </Tooltip>
    </div>
  );
}

/**
 * One phone change line: the key, then the change whole while it fits beside it, short once the two
 * would overlap (`useRowFit`, with no deposits to give up first).
 */
function PhoneChangeRow({
  keyWord,
  label,
  delta,
  pct,
  unit,
  fractionDigits,
  animated,
  tooltip,
  hideZeroPct = false,
}: {
  /** The figure's tooltip (the day's parts when off-hours trades priced part of the card). */
  tooltip?: ReactNode;
  /** Leave out a «0,0%» (the day's line). */
  hideZeroPct?: boolean;
  keyWord: string;
  label: string;
  delta: number | null;
  pct: number | null | undefined;
  unit: DisplayUnit;
  fractionDigits: number;
  animated: boolean;
}) {
  const fit = useRowFit(true, noDepositsToShorten);
  return (
    <div ref={fit.ref} className={styles.phoneRow}>
      {/* The key is the visible word; a screen reader hears the full name of the figure. */}
      <span className={styles.phoneKey} aria-hidden>
        {keyWord}
      </span>
      <Tooltip content={tooltip ?? null}>
        <span className={styles.phoneFigure}>
          <span className="visually-hidden">{label}</span>
          <ChangeFigure
            delta={delta}
            pct={pct}
            animated={animated}
            unit={unit}
            fractionDigits={fractionDigits}
            short={fit.shortDelta}
            hideZeroPct={hideZeroPct}
          />
        </span>
      </Tooltip>
    </div>
  );
}

function noDepositsToShorten() {}

/**
 * The phone card's change lines (below 880): «Day» and «Month», each a readable key and the change
 * in the chosen display. Year, total and deposits are in the card's sheet.
 */
function PhoneChangeRows({ metricsByPeriod, pct, unit, animated = true, incomplete }: Props) {
  const { t } = useTranslation();
  const fractionDigits = cardDeltaFractionDigits(metricsByPeriod, unit);
  const rows = [
    { period: "day" as const, key: t("dashboard.cardChange.day"), label: t("dashboard.cardBreakdown.periodDeltaDay") },
    { period: "month" as const, key: t("dashboard.cardChange.month"), label: t("dashboard.cardBreakdown.periodDeltaMonth") },
  ];
  return (
    <div className={styles.root}>
      <DashboardCardsValueGroup>
        {rows.map(({ period, key, label }) => (
          <PhoneChangeRow
            key={period}
            keyWord={key}
            label={label}
            delta={roundedMetricDelta(metricsByPeriod[period], unit, "period")}
            pct={periodPct(pct, period)}
            animated={animated}
            unit={unit}
            fractionDigits={fractionDigits}
            tooltip={
              period === "day" && metricsByPeriod.day.off_hours_delta !== undefined ? (
                <DayPlTooltip day={metricsByPeriod.day} unit={unit} label={label} />
              ) : undefined
            }
            hideZeroPct={period === "day"}
          />
        ))}
      </DashboardCardsValueGroup>
      <ValuationIncompleteNote block={incomplete} />
    </div>
  );
}

/**
 * Card metrics: `mes deposits|Δ`, `año deposits|Δ`, then a dimmed lifetime
 * `total deposits|Δ` row below a divider. The day Δ sits on the balance row
 * (`CardValueDayPl`); the day period shows no deposits figure by design. On a phone
 * (below 880) the card shows only the «Day» and «Month» lines (`PhoneChangeRows`).
 */
export function DashboardCardGroupMetrics({
  metricsByPeriod,
  pct,
  unit,
  animated = true,
  incomplete,
}: Props) {
  const { t } = useTranslation();
  const narrow = useIsNarrowViewport();
  const [shortDeposits, setShortDeposits] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useFitReset(rootRef, () => setShortDeposits(false));
  if (narrow) {
    return <PhoneChangeRows metricsByPeriod={metricsByPeriod} pct={pct} unit={unit} animated={animated} incomplete={incomplete} />;
  }

  // Lifetime fields are identical across slices — read them from the month slice.
  const lifetime = metricsByPeriod.month;
  const deltaFractionDigits = cardDeltaFractionDigits(metricsByPeriod, unit);
  const shared = {
    deltaFractionDigits,
    unit,
    animated,
    shortDeposits,
    onDepositsOverflow: () => setShortDeposits(true),
  };

  return (
    <div ref={rootRef} className={styles.root} aria-label={t("dashboard.cardBreakdown.summaryAria")}>
      <DashboardCardsValueGroup>
        <MetricsRow
          {...shared}
          deposited={roundedMetricDeposits(metricsByPeriod.month, "period")}
          depositedLabel={t("dashboard.cardBreakdown.periodDepositsMonth")}
          delta={roundedMetricDelta(metricsByPeriod.month, unit, "period")}
          pct={periodPct(pct, "month")}
          deltaLabel={t("dashboard.cardBreakdown.periodDeltaMonth")}
        />
        <MetricsRow
          {...shared}
          deposited={roundedMetricDeposits(metricsByPeriod.year, "period")}
          depositedLabel={t("dashboard.cardBreakdown.periodDepositsYear")}
          delta={roundedMetricDelta(metricsByPeriod.year, unit, "period")}
          pct={periodPct(pct, "year")}
          deltaLabel={t("dashboard.cardBreakdown.periodDeltaYear")}
        />
        <span className="card-divider" aria-hidden="true" />
        <MetricsRow
          {...shared}
          deposited={roundedMetricDeposits(lifetime, "total")}
          depositedLabel={t("dashboard.cardBreakdown.totalDeposited")}
          delta={roundedMetricDelta(lifetime, unit, "total")}
          pct={periodPct(pct, "total")}
          deltaLabel={t("dashboard.cardBreakdown.totalDelta")}
          dim
        />
      </DashboardCardsValueGroup>
      <ValuationIncompleteNote block={incomplete} />
    </div>
  );
}
