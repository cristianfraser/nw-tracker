import { memo, useMemo } from "react";
import { Link } from "react-router-dom";
import { cn } from "../../cn";
import { useStructuralValue } from "../../useStructuralValue";
import { useLiveChartValue } from "../../liveChartCadence";
import { HeadingLink } from "../ui/HeadingLink";
import { FlowsOverviewChart as LazyFlowsOverviewChart } from "../charts/lazyCharts";
import { memoWithDisplayPreferences } from "../ui/memoWithDisplayPreferences";
import { flowsOverviewChartPoint } from "../charts/flowsIncomeLine";
import { PageGridTile } from "../layout/PageGridTile";
import { dashboardTileSmallSpan, dashboardTileWideSpan } from "../../dashboardLayout";
import { SurfaceControls } from "../ui/SurfaceControls";
import { loadableClass } from "../ui/Loadable";
import { formatFlowMoney } from "../../flowsDisplay";
import { currencyFormatInfo, minAdaptiveUsdFractionDigits } from "../../format";
import { rollupFlowsOverviewRowsByYear, ZERO_FLOWS_OVERVIEW_TOTALS } from "../../flowsOverviewRows";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useTranslation } from "../../i18n";
import { useHeldFlowsOverview } from "../../queries/hooks";
import type { DisplayUnit } from "../../queries/keys";
import {
  LONG_RANGE_OPTIONS,
  monthYearSurfacePeriod,
  longSurfaceRange,
  useSurfacePrefs,
} from "../../surfaceDisplayPrefs";
import { clipMonthsThenRollup } from "../../timeRange";
import { FLOWS_OVERVIEW_TRAILING_MONTHS, type FlowsOverviewRow, type FlowsOverviewTrailingMonths } from "../../types";
import { usePersistedPref } from "../../usePersistedPref";
import { useCcInstallmentGastosMode } from "../../useCcInstallmentGastosMode";
import { DeltaMetricFlow } from "./DeltaMetricFlow";
import styles from "./DashboardFlowsSummary.module.css";
import type { ComponentType } from "react";
import { Tooltip } from "../ui/Tooltip";
import type { IconProps } from "../icons/iconProps";
import { BanknoteIcon } from "../icons/BanknoteIcon";
import { CashChangeIcon } from "../icons/CashChangeIcon";
import { CoinsIcon } from "../icons/CoinsIcon";
import { CreditCardIcon } from "../icons/CreditCardIcon";
import { DeltaIcon } from "../icons/DeltaIcon";
import { NetWorthUpIcon } from "../icons/NetWorthUpIcon";
import { PiggyBankIcon } from "../icons/PiggyBankIcon";
import { ShoppingBagIcon } from "../icons/ShoppingBagIcon";
import { TrendingUpIcon } from "../icons/TrendingUpIcon";

const ZERO_ROW: FlowsOverviewRow = { period_month: "", as_of_date: "", ...ZERO_FLOWS_OVERVIEW_TOTALS };

/** The second column's window, remembered per browser; anything else stored reads as 12 months. */
const TRAILING_WINDOW_PREF_KEY = "nw-tracker.home.flowsTrailingMonths";
const DEFAULT_TRAILING_MONTHS: FlowsOverviewTrailingMonths = 12;

function parseTrailingMonths(raw: string | null): FlowsOverviewTrailingMonths {
  return FLOWS_OVERVIEW_TRAILING_MONTHS.find((n) => String(n) === raw) ?? DEFAULT_TRAILING_MONTHS;
}

type SummaryLine = {
  id: string;
  labelKey: string;
  /** Stands for the label on the line; the label stays as its tooltip and for screen readers. */
  icon: ComponentType<IconProps>;
  value: (row: FlowsOverviewRow) => number;
  /** The value includes a projected part (an expected salary that has not arrived): drawn as an estimate. */
  estimated?: (row: FlowsOverviewRow) => boolean;
  /** Drawn as a signed ▲/▼ delta, like the cards' P/L. */
  delta: boolean;
  /** Opens a section: a divider above. */
  section?: boolean;
};

/**
 * The summary's lines (contributions outside the payslip and what the cash change leaves unexplained stay on the
 * /flows page): what came in and went out, then where the savings went — deposits, the cards
 * (cash leaves when a card is paid) and the cash change — then the market's part and the change
 * in investments and net worth.
 */
const SUMMARY_LINES: readonly SummaryLine[] = [
  { id: "income", icon: BanknoteIcon, labelKey: "flows.overview.income", value: (r) => r.expected_income, estimated: (r) => r.projected_income !== 0, delta: false },
  { id: "expenses", icon: ShoppingBagIcon, labelKey: "flows.overview.expenses", value: (r) => r.expected_expenses, estimated: (r) => r.projected_expenses !== 0, delta: false },
  { id: "savings", icon: PiggyBankIcon, labelKey: "flows.overview.savings", value: (r) => r.expected_savings,
    estimated: (r) => r.projected_income !== 0 || r.projected_expenses !== 0,
    delta: true,
    section: true,
  },
  { id: "deposits", icon: CoinsIcon, labelKey: "flows.overview.deposits", value: (r) => r.expected_deposits, estimated: (r) => r.projected_deposits !== 0, delta: false },
  {
    id: "cards",
    icon: CreditCardIcon,
    labelKey: "flows.overview.cardSpentMinusPaid",
    value: (r) => r.card_net,
    delta: true,
  },
  { id: "cash_change", icon: CashChangeIcon, labelKey: "flows.overview.cashChange", value: (r) => r.cash_change, delta: true },
  { id: "pl", icon: DeltaIcon, labelKey: "flows.overview.pl", value: (r) => r.pl, delta: true, section: true },
  {
    id: "investments_change",
    icon: TrendingUpIcon,
    labelKey: "flows.overview.investmentsChange",
    value: (r) => r.investments_change,
    delta: false,
  },
  { id: "net_worth_change", icon: NetWorthUpIcon, labelKey: "flows.overview.netWorthChange", value: (r) => r.net_worth_change, delta: false },
];

/**
 * Home dashboard «Flujos» summary: the month in progress and a trailing window the viewer picks
 * (last month, 3, 6 or 12 months), as the server states them (`recent` of `GET /api/flows/overview`). Income, expenses, savings and
 * deposits read the expected figures (real plus what a declared income regime still has to pay);
 * only the month in progress marks them (italic with a hint while a projected part is in them) —
 * the trailing window holds the same figures as plain numbers; every other line is real. Two cards of a 4-up `.cards` block,
 * so they take the same quarter width and dividers as the strip cards — a `cards--pair` block,
 * so on a phone they stay side by side instead of stacking; its own tile, so the
 * big-desktop rail can hold it apart from the chart (`DashboardFlowsChart`). Both halves read the
 * same react-query entry (the month payload, no `days`).
 */
/** Memoized: the dashboard page re-renders on every price move, this tile only on its own data. */
export const DashboardFlowsPeriods = memo(function DashboardFlowsPeriods({ displayUnit }: { displayUnit: DisplayUnit }) {
  // Memoized, so it follows the number format and language through its own subscription.
  useDisplayPreferences();
  const { t } = useTranslation();
  const { installmentMode } = useCcInstallmentGastosMode();
  // Held across a unit or mode switch (dimmed, in its own unit).
  const overview = useHeldFlowsOverview("home.flowsPeriods", displayUnit, installmentMode, undefined);
  const recent = overview.data?.recent;
  // A regime of the month the server could not simulate: its salary is missing from the expected figures.
  const projectionFailed = (overview.data?.income_projection?.errors.length ?? 0) > 0;
  // The shown payload's unit, never a guess.
  const unit = overview.data?.unit ?? displayUnit;
  const loading = recent == null || overview.loading;
  const error = overview.error;
  const [trailingMonths, setTrailingMonths] = usePersistedPref(TRAILING_WINDOW_PREF_KEY, parseTrailingMonths, String);
  const trailingRow = recent?.trailing.find((w) => w.months === trailingMonths)?.row ?? ZERO_ROW;

  const trailingSelect = (
    <select
      data-track="trailing-months"
      className={styles.periodSelect}
      value={trailingMonths}
      aria-label={t("dashboard.flows.trailingWindowLabel")}
      onChange={(e) => setTrailingMonths(parseTrailingMonths(e.target.value))}
    >
      {FLOWS_OVERVIEW_TRAILING_MONTHS.map((n) => (
        <option key={n} value={n}>
          {t(`dashboard.flows.trailingWindow.${n}`)}
        </option>
      ))}
    </select>
  );

  // The first column has nothing to pick: plain text in the other column's trigger type, with no
  // chevron, so the two headings line up (a theme may draw it as a drop-down, `[data-fixed-choice]`).
  const currentTitle = (
    <span className={cn(styles.periodSelect, styles.periodFixed)} data-fixed-choice="">
      {t("dashboard.flows.currentMonth")}
    </span>
  );

  const periods = [
    { key: "current", title: currentTitle, row: recent?.current_month ?? ZERO_ROW, marksEstimates: true },
    { key: "trailing", title: trailingSelect, row: trailingRow, marksEstimates: false },
  ] as const;

  return (
    <PageGridTile id="flows-periods">
      <h2>
        <HeadingLink to="/flows">{t("dashboard.flows.title")}</HeadingLink>
      </h2>
      {error != null ? (
        <p className="error">{error instanceof Error ? error.message : t("common.loadFailed")}</p>
      ) : (
      <div className={loadableClass(loading, "cards cards--pair", styles.periods)}>
        {periods.map(({ key, title, row, marksEstimates }) => (
          <div key={key} className={`card ${styles.period}`}>
            <div className={styles.periodTitle}>{title}</div>
            <dl className={styles.lines}>
              {SUMMARY_LINES.map((line) => {
                const value = line.value(row);
                const estimated = marksEstimates && line.estimated?.(row) === true;
                return (
                  <div key={line.id} className={line.section ? styles.lineSection : styles.line}>
                    <Tooltip content={t(line.labelKey)}>
                      <dt>
                        <line.icon size={16} className={styles.icon} />
                        <span className="visually-hidden">{t(line.labelKey)}</span>
                      </dt>
                    </Tooltip>
                    <Tooltip content={estimated ? t("dashboard.flows.expectedHint") : null}>
                    <dd className={cn(line.delta ? undefined : "mono", estimated && styles.estimate)}>
                      {line.delta ? (
                        <DeltaMetricFlow
                          delta={value}
                          animated={false}
                          unit={unit}
                          fractionDigits={
                            currencyFormatInfo(unit).minorDigits > 0
                              ? minAdaptiveUsdFractionDigits(SUMMARY_LINES.filter((l) => l.delta).map((l) => l.value(row)))
                              : 0
                          }
                        />
                      ) : (
                        formatFlowMoney(value, unit)
                      )}
                      {estimated ? <span className="visually-hidden"> {t("dashboard.flows.expectedSr")}</span> : null}
                    </dd>
                    </Tooltip>
                  </div>
                );
              })}
            </dl>
          </div>
        ))}
      </div>
      )}
      {projectionFailed ? (
        <p className="muted">
          <Link to="/flows/income">{t("dashboard.flows.projectionError")}</Link>
        </p>
      ) : null}
    </PageGridTile>
  );
});

/**
 * The /flows overview chart on the home dashboard, with its own Período / Rango
 * (`dashboard.flows`). The client only picks rows, clips them to the Rango and rolls years up.
 */
/** Memoized: the dashboard page re-renders on every price move, this tile only on its own data. */
// The chart re-renders only when what it draws changes; this tile re-renders on every flows refetch.
const FlowsOverviewChart = memoWithDisplayPreferences(LazyFlowsOverviewChart);
const FLOWS_CHART_PERIODS = ["month", "year"] as const;

export const DashboardFlowsChart = memo(function DashboardFlowsChart({
  displayUnit,
  alone = false,
}: {
  displayUnit: DisplayUnit;
  /** No partner beside it (the Δ by class chart is not shown): the chart takes the whole row. */
  alone?: boolean;
}) {
  // Memoized, so it follows the number format and language through its own subscription.
  useDisplayPreferences();
  const { t } = useTranslation();
  const prefs = useSurfacePrefs("dashboard.flows", "month", "1y");
  // Month and year only: a saved «day» (from when the chart offered it) reads as month.
  const granularity = monthYearSurfacePeriod(prefs.period);
  const range = longSurfaceRange(prefs.range, "1y");
  const { installmentMode } = useCcInstallmentGastosMode();
  // Held across a unit or mode switch: drawn dimmed, in the held payload's own unit.
  const overview = useHeldFlowsOverview("home.flowsChart", displayUnit, installmentMode, undefined);
  const data = overview.data;
  const loading = !data || overview.loading;

  // Structurally shared: a refetch that changes only totals or another grain keeps the points.
  const builtChartPoints = useMemo(() => {
    if (!data) return [];
    const rows: readonly FlowsOverviewRow[] = clipMonthsThenRollup(
      data.months,
      granularity,
      range,
      rollupFlowsOverviewRowsByYear
    );
    return rows.map(flowsOverviewChartPoint);
  }, [data, granularity, range]);
  const chartPoints = useStructuralValue(builtChartPoints);
  // On the charts' slow clock under live prices (`liveChartCadence.ts`).
  const chartUnit = data?.unit ?? displayUnit;
  const chartLive = useMemo(() => ({ points: chartPoints, unit: chartUnit }), [chartPoints, chartUnit]);
  const chart = useLiveChartValue(
    chartLive,
    `${granularity}|${range}|${chartUnit}|${chartPoints.length ? "points" : "empty"}`,
    !loading
  );

  const controls = useMemo(
    () => (
      <SurfaceControls
        period={granularity}
        onPeriodChange={prefs.setPeriod}
        periodOptions={FLOWS_CHART_PERIODS}
        range={range}
        rangeOptions={LONG_RANGE_OPTIONS}
        onRangeChange={prefs.setRange}
      />
    ),
    [granularity, range, prefs.setPeriod, prefs.setRange]
  );

  return (
    <PageGridTile
      id="flows-chart"
      wideSpan={alone ? 12 : dashboardTileWideSpan("flows-chart")}
      smallSpan={alone ? undefined : dashboardTileSmallSpan("flows-chart")}
      className="chart-grid chart-grid--full-line"
    >
      {overview.error != null && overview.data == null ? (
        <p className="error">{overview.error instanceof Error ? overview.error.message : t("common.loadFailed")}</p>
      ) : (
      <FlowsOverviewChart
        title={t("flows.overview.chartTitle")}
        controls={controls}
        points={chart.points}
        xAxisGranularity={granularity}
        displayUnit={chart.unit}
        loading={loading}
      />
      )}
    </PageGridTile>
  );
});
