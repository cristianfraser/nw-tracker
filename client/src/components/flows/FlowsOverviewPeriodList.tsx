import { Fragment, useMemo, useState, type ReactNode } from "react";
import { RowCopyLine } from "../ui/RowCopyLine";
import { cn } from "../../cn";
import { flowPeriodLabel, formatFlowMoney } from "../../flowsDisplay";
import { rollupFlowsOverviewRowsByYear } from "../../flowsOverviewRows";
import { useTranslation } from "../../i18n";
import type { DisplayUnit } from "../../queries/keys";
import type { FlowsOverviewIncomeProjection, FlowsOverviewRow, FlowsOverviewTotals } from "../../types";
import { FULL_PAYROLL_MONTH_DAYS, payslipSegmentsNote } from "../../incomeRegimeForm";
import { regimeSimulationErrorText } from "../../incomeRegimeErrors";
import { DisclosureChevron } from "../ui/ChevronIcon";
import { PaginatedTable, useClientPagination } from "../ui/PaginatedTable";
import rows from "../income/IncomeRows.module.css";
import { flowsOverviewBar, flowsOverviewBarExtent } from "./flowsOverviewBar";
import { FLOWS_OVERVIEW_COLORS, FLOWS_OVERVIEW_SERIES, type FlowsOverviewSeries } from "./flowsOverviewColors";
import styles from "./FlowPeriodRows.module.css";
import { ZeroBar } from "./ZeroBar";
import { Tooltip } from "../ui/Tooltip";

const PAGE_SIZE = 12;

const SERIES_LABEL_KEY: Record<FlowsOverviewSeries, string> = {
  income: "flows.overview.income",
  expenses: "flows.overview.expenses",
  deposits: "flows.overview.deposits",
  pl: "flows.overview.pl",
};

/** One line of an open period's sums: a figure of the server's row, as the sum counts it. */
type SumLine = { labelKey: string; value: (r: FlowsOverviewTotals) => number; muted?: boolean; hiddenAtZero?: boolean };

/** Linked refunds counted in their purchase's month, not where the money came; nothing in most periods. */
const REFUNDS_MOVED: SumLine = { labelKey: "flows.overview.refundsMoved", value: (r) => r.refunds_moved, hiddenAtZero: true };

/**
 * The period's figures as the three sums the server derives them by
 * (`derivedFlowsOverviewFields`): each list adds up to its last line. Savings is the subtotal of
 * the two lines above it, so it reads muted and is not added again.
 */
const SUMS: readonly { headKey: string; lines: readonly SumLine[]; total: SumLine }[] = [
  {
    headKey: "flows.overview.groupCash",
    lines: [
      { labelKey: "flows.overview.income", value: (r) => r.income },
      { labelKey: "flows.overview.expenses", value: (r) => -r.expenses },
      { labelKey: "flows.overview.savings", value: (r) => r.savings, muted: true },
      REFUNDS_MOVED,
      { labelKey: "flows.overview.deposits", value: (r) => -r.deposits },
      { labelKey: "flows.overview.cardSpentMinusPaid", value: (r) => r.card_net },
      { labelKey: "flows.overview.cashFx", value: (r) => r.cash_fx },
      { labelKey: "flows.overview.cashUnexplained", value: (r) => r.cash_unexplained },
    ],
    total: { labelKey: "flows.overview.cashChange", value: (r) => r.cash_change },
  },
  {
    headKey: "flows.overview.groupInvestments",
    lines: [
      { labelKey: "flows.overview.deposits", value: (r) => r.deposits },
      { labelKey: "flows.overview.contributionsOutsidePayslip", value: (r) => r.contributions_outside_payslip },
      { labelKey: "flows.overview.pl", value: (r) => r.pl },
    ],
    total: { labelKey: "flows.overview.investmentsChange", value: (r) => r.investments_change },
  },
  {
    headKey: "flows.overview.groupNetWorth",
    lines: [
      { labelKey: "flows.overview.savings", value: (r) => r.savings },
      REFUNDS_MOVED,
      { labelKey: "flows.overview.contributionsOutsidePayslip", value: (r) => r.contributions_outside_payslip },
      { labelKey: "flows.overview.pl", value: (r) => r.pl },
      { labelKey: "flows.overview.cashFx", value: (r) => r.cash_fx },
    ],
    total: { labelKey: "flows.overview.netWorthChange", value: (r) => r.net_worth_change },
  },
];

/** The figure a row's chip shows: income, expenses and deposits are the expected ones (real plus the projected part), P/L real. */
function headline(row: FlowsOverviewTotals, series: FlowsOverviewSeries): number {
  if (series === "income") return row.expected_income;
  if (series === "expenses") return row.expected_expenses;
  if (series === "deposits") return row.expected_deposits;
  return row.pl;
}

/** Whether a series' chip includes a projected part (an estimate: italic, with a hint). */
function headlineProjected(row: FlowsOverviewTotals, series: FlowsOverviewSeries): boolean {
  if (series === "income") return row.projected_income !== 0;
  if (series === "expenses") return row.projected_expenses !== 0;
  if (series === "deposits") return row.projected_deposits !== 0;
  return false;
}

/** A series' mark beside its amount: income the chart's line, the rest the bar's colours. */
function SeriesMark({ series }: { series: FlowsOverviewSeries }) {
  return (
    <i
      className={series === "income" ? styles.line : rows.dot}
      style={{ background: FLOWS_OVERVIEW_COLORS[series] }}
    />
  );
}

/** A period's flows around zero (`flowsOverviewBar`), in the chart's colours, income as the mark. */
function OverviewBar({ row, scale, className }: { row: FlowsOverviewTotals; scale: number; className?: string }) {
  const bar = flowsOverviewBar(row);
  return (
    <ZeroBar
      left={bar.left}
      right={bar.right}
      mark={bar.income > 0 ? { value: bar.income, color: FLOWS_OVERVIEW_COLORS.income } : undefined}
      scale={scale}
      className={className}
    />
  );
}

/**
 * The flows overview's period list, on the income page's month rows: one row per month (or per
 * year, which opens into its sums and its months) with the period's flows as a bar around zero
 * (the «Flows and P/L» chart's series and colours), each series' amount and the net-worth change.
 * A period opens into its figures as three sums. Rows are the server's (`months`); a year is their
 * field-by-field sum (`rollupFlowsOverviewRowsByYear`). Full history, newest first.
 */
export function FlowsOverviewPeriodList({
  months,
  granularity,
  displayUnit,
  incomeProjection = null,
  loading,
}: {
  /** The server's month rows, oldest first; null until the payload arrives. */
  months: readonly FlowsOverviewRow[] | null;
  granularity: "month" | "year";
  displayUnit: DisplayUnit;
  /** The month in progress' expected salaries (the payload's `income_projection`). */
  incomeProjection?: FlowsOverviewIncomeProjection | null;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(new Set());

  const periodRows = useMemo(() => {
    if (!months) return [];
    return [...(granularity === "year" ? rollupFlowsOverviewRowsByYear(months) : months)].reverse();
  }, [months, granularity]);
  const { page, setPage, pageRows, total } = useClientPagination(periodRows, PAGE_SIZE);

  if (periodRows.length === 0 && !loading) {
    return <p className="muted">{t("flows.overview.emptyMonths")}</p>;
  }

  const money = (v: number) => formatFlowMoney(v, displayUnit);
  const toggle = (key: string) =>
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const scaleOf = (list: readonly FlowsOverviewRow[]) => Math.max(0, ...list.map(flowsOverviewBarExtent));

  /** What the month's projection still expects, one muted line per salary (the sums below stay real). */
  function expectedLines(period: string): ReactNode {
    if (!incomeProjection || incomeProjection.period_month !== period) return null;
    const salaryLines = incomeProjection.salaries.map((sal) => (
      <p key={`${sal.regime_id}|${sal.expected_on}`} className={cn("muted", styles.expectedNote)}>
        {sal.net_received
          ? t("flows.overview.expectedSalaryReceived", { amount: money(sal.deductions), employer: sal.display_name })
          : t(sal.late ? "flows.overview.expectedSalaryLate" : "flows.overview.expectedSalary", {
              date: sal.expected_on,
              net: money(sal.net),
              employer: sal.display_name,
            })}
        {sal.segments && payslipSegmentsNote(t, sal.segments) ? ` · ${payslipSegmentsNote(t, sal.segments)}` : null}
        {sal.days_paid != null && sal.days_paid < FULL_PAYROLL_MONTH_DAYS ? ` · ${t("incomeRegime.partialMonth", { days: sal.days_paid })}` : null}
      </p>
    ));
    const errorLines = incomeProjection.errors.map((err) => (
      <p key={`error-${err.regime_id}`} className={cn("muted", styles.expectedNote)}>
        {t("flows.overview.expectedSalaryError", { employer: err.display_name, message: regimeSimulationErrorText(t, err.code) })}
      </p>
    ));
    return [...salaryLines, ...errorLines];
  }

  function sums(row: FlowsOverviewTotals): ReactNode {
    return (
      <div className={styles.sums}>
        {SUMS.map((sum) => (
          <div key={sum.headKey} className={rows.pairs}>
            <span className={rows.pairsHead}>{t(sum.headKey)}</span>
            {sum.lines.filter((line) => !line.hiddenAtZero || line.value(row) !== 0).map((line) => (
              <Fragment key={line.labelKey}>
                <span className={line.muted ? "muted" : undefined}>{t(line.labelKey)}</span>
                <span className={cn("mono", rows.num, line.muted && "muted")}>{money(line.value(row))}</span>
              </Fragment>
            ))}
            <span className={cn(rows.pairsTotal, rows.strong)}>{t(sum.total.labelKey)}</span>
            <span className={cn("mono", rows.num, rows.pairsTotal, rows.strong)}>{money(sum.total.value(row))}</span>
          </div>
        ))}
      </div>
    );
  }

  function rowsOf(list: readonly FlowsOverviewRow[], grain: "month" | "year", scale: number): ReactNode {
    return list.map((row) => {
      const key = grain === "year" ? row.period_month.slice(0, 4) : row.period_month;
      const open = openKeys.has(key);
      const period = flowPeriodLabel(row.period_month, grain);
      // The row's figures carry no labels of their own, so its accessible name says what each is.
      const baseLabel = t("flows.overview.rowLabel", {
        period,
        total: money(row.net_worth_change),
        parts: FLOWS_OVERVIEW_SERIES.map((s) => `${t(SERIES_LABEL_KEY[s])} ${money(headline(row, s))}`).join(", "),
      });
      const rowLabel = FLOWS_OVERVIEW_SERIES.some((s) => headlineProjected(row, s))
        ? `${baseLabel}; ${t("flows.overview.expectedHint")}`
        : baseLabel;
      const yearMonths =
        open && grain === "year" ? (months ?? []).filter((m) => m.period_month.startsWith(key)).reverse() : [];
      return (
        <Fragment key={key}>
          <button
            type="button"
            className={cn(rows.row, rows.opens, open && rows.open)}
            aria-expanded={open}
            aria-label={rowLabel}
            data-row-click=""
            onClick={() => toggle(key)}
          >
            <span className={rows.mPeriod}>{period}</span>
            <OverviewBar row={row} scale={scale} className={rows.mBar} />
            <span className={cn(rows.parts, rows.mParts, rows.small)}>
              {/* Every series on every row, a zero included: the four amounts keep their places. */}
              {FLOWS_OVERVIEW_SERIES.map((s) => {
                const estimated = headlineProjected(row, s);
                return (
                  <Tooltip
                    key={s}
                    focusable={false}
                    content={estimated ? `${t(SERIES_LABEL_KEY[s])} · ${t("flows.overview.expectedHint")}` : t(SERIES_LABEL_KEY[s])}
                  >
                    <span className={rows.nowrap}>
                      <SeriesMark series={s} />
                      <span className={cn("mono", estimated && styles.estimate)}>{money(headline(row, s))}</span>
                    </span>
                  </Tooltip>
                );
              })}
            </span>
            <Tooltip focusable={false} content={t("flows.overview.netWorthChange")}>
              <span className={cn("mono", rows.num, rows.strong, rows.mTotal)}>{money(row.net_worth_change)}</span>
            </Tooltip>
            {/* The income rows' line-count slot: these rows have none. */}
            <span className={rows.mCount} />
            <DisclosureChevron className={rows.chevron} />
          </button>
          {open ? (
            <div className={rows.sub} data-row-detail="">
              <RowCopyLine
                parts={[
                  key,
                  money(row.net_worth_change),
                  ...FLOWS_OVERVIEW_SERIES.map((s) => `${t(SERIES_LABEL_KEY[s])}: ${money(headline(row, s))}`),
                ]}
              />
              {grain === "month" ? expectedLines(row.period_month) : null}
              {sums(row)}
              {grain === "year" ? (
                <div data-select-list="" className={cn(rows.list, rows.months)}>{rowsOf(yearMonths, "month", scaleOf(yearMonths))}</div>
              ) : null}
            </div>
          ) : null}
        </Fragment>
      );
    });
  }

  return (
    <PaginatedTable page={page} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} loading={loading}>
      <div className={rows.frame}>
        <div data-select-list="" className={cn(rows.list, rows.months)}>
          {rowsOf(pageRows, granularity, scaleOf(pageRows))}
        </div>
        <p className={cn(rows.legend, rows.small)}>
          {FLOWS_OVERVIEW_SERIES.map((s) => (
            <span key={s} className={rows.nowrap}>
              <SeriesMark series={s} />
              {t(SERIES_LABEL_KEY[s])}
            </span>
          ))}
          <span>· {t("flows.overview.legendTotal")}</span>
        </p>
      </div>
    </PaginatedTable>
  );
}
