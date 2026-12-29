import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { RowCopyLine } from "../ui/RowCopyLine";
import { useTranslation } from "../../i18n";
import { formatFlowMoney } from "../../flowsDisplay";
import { formatPct } from "../../format";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { formatPayslipPesos } from "../../formatNative";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import { formatIncomeMoney } from "../../incomeAggregates";
import type { DisplayUnit } from "../../queries/keys";
import type {
  FlowWorkEarningRow,
  PayrollBreakdownField,
  PayrollBreakdownPayload,
  PayrollBreakdownValues,
  PayrollEarningType,
  PayslipChecksRow,
} from "../../types";
import { usePatchWorkEarningMutation } from "../../queries/mutations";
import { useSurfacePrefs } from "../../surfaceDisplayPrefs";
import { cn } from "../../cn";
import { DisclosureChevron } from "../ui/ChevronIcon";
import { PaginatedTable, pageForFirstMatch, useClientPagination } from "../ui/PaginatedTable";
import { Pill } from "../ui/Pill";
import { SurfaceControls } from "../ui/SurfaceControls";
import { incomeKindColor, PAYROLL_DEDUCTIONS, PAYROLL_STACK } from "./incomeColors";
import styles from "./IncomeRows.module.css";
import { programmaticScrollBehavior } from "../../motion";

const PAGE_SIZE = 12;

/** A payslip's printed earnings lines, in the order it prints them. */
const EARNING_LINES = [
  ["base_salary_clp", "workEarnings.colBase"],
  ["gratificacion_clp", "workEarnings.colGratificacion"],
  ["colacion_clp", "workEarnings.colColacion"],
  ["movilizacion_clp", "workEarnings.colMovilizacion"],
] as const;

function onKeyActivate(e: KeyboardEvent, run: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    run();
  }
}

/** Net pay's colour: the income kind the payslip pays (a severance reads as severance, as in the month bars). */
function netColor(earningType: PayrollEarningType | undefined): string {
  return earningType === "severance" ? incomeKindColor("severance") : PAYROLL_STACK[0]!.color;
}

/**
 * Gross pay as one bar: net pay, then each deduction group. Net pay is drawn in the colour of the
 * income it is: a payslip's own type, or for a year the salary part then the severance part
 * (`netSeverance`, the server's).
 */
function GrossBar({
  values,
  earningType,
  netSeverance = 0,
  className,
}: {
  values: PayrollBreakdownValues;
  /** A single payslip's type. */
  earningType?: PayrollEarningType;
  /** A year's net pay paid by severance payslips. */
  netSeverance?: number;
  className?: string;
}) {
  const width = (v: number) => `${(v / values.gross) * 100}%`;
  return (
    <span className={cn(styles.bar, className)} aria-hidden>
      {values.gross > 0
        ? PAYROLL_STACK.filter((s) => values[s.field] > 0).flatMap((s) =>
            s.field !== "net"
              ? [<i key={s.field} style={{ width: width(values[s.field]), background: s.color }} />]
              : earningType
                ? [<i key="net" style={{ width: width(values.net), background: netColor(earningType) }} />]
                : [
                    <i key="net" style={{ width: width(values.net - netSeverance), background: netColor("salary") }} />,
                    <i key="net-severance" style={{ width: width(netSeverance), background: netColor("severance") }} />,
                  ]
          )
        : null}
    </span>
  );
}

/**
 * «Liquidaciones de sueldo»: one row per payslip — period, employer, gross pay as a bar split into
 * net pay and deductions, net pay, and the legal-parameter check — which opens into its receipt
 * (earnings, deductions, net pay, the linked deposit, the type). «Año» shows each year's payslips
 * added up, opening into the year's deductions. Every figure is the server's (`work_earnings`,
 * `payroll_breakdown`, `payslip_checks`).
 */
export function PayslipList({
  rows,
  breakdown,
  checks,
  displayUnit,
  loading,
  focus,
}: {
  rows: readonly FlowWorkEarningRow[];
  breakdown: PayrollBreakdownPayload | undefined;
  checks: readonly PayslipChecksRow[];
  displayUnit: DisplayUnit;
  loading?: boolean;
  /** A payslip to show: its page, opened and scrolled to. `seq` changes on every request. */
  focus: { payslipId: number; seq: number } | null;
}) {
  const { t } = useTranslation();
  const patchWorkEarning = usePatchWorkEarningMutation();
  const prefs = useSurfacePrefs("income.payroll.table", "month", "total");
  const byYear = prefs.period === "year";
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(new Set());
  const focusRef = useRef<HTMLDivElement | null>(null);

  const sorted = useMemo(
    () =>
      [...rows].sort(
        (a, b) => b.period_month.localeCompare(a.period_month) || (b.pay_date ?? "").localeCompare(a.pay_date ?? "") || b.id - a.id
      ),
    [rows]
  );
  const years = useMemo(() => [...(breakdown?.years ?? [])].reverse(), [breakdown]);
  const valuesById = useMemo(() => new Map((breakdown?.payslips ?? []).map((p) => [p.payslip_id, p.values])), [breakdown]);
  const checksById = useMemo(() => new Map(checks.map((c) => [c.payslip_id, c])), [checks]);

  const focusPage = focus ? pageForFirstMatch(sorted, PAGE_SIZE, (r) => r.id === focus.payslipId) : 1;
  const payslipPages = useClientPagination(sorted, PAGE_SIZE, focusPage);
  const yearPages = useClientPagination(years, PAGE_SIZE);
  const setPeriod = prefs.setPeriod;
  const setPayslipPage = payslipPages.setPage;

  // A salary line's «receipt» link: the payslip view, its page, the row open and in sight.
  useEffect(() => {
    if (!focus) return;
    setPeriod("month");
    setPayslipPage(focusPage);
    setOpenKeys((prev) => new Set(prev).add(`p${focus.payslipId}`));
    // Focus moves to the payslip too, so a keyboard or screen-reader user lands where the page went.
    const frame = requestAnimationFrame(() => {
      focusRef.current?.focus({ preventScroll: true });
      focusRef.current?.scrollIntoView({ block: "center", behavior: programmaticScrollBehavior() });
    });
    return () => cancelAnimationFrame(frame);
    // Only a new request (seq) re-runs this; the page is derived from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.seq]);

  const money = (v: number) => formatFlowMoney(v, displayUnit);
  const fieldLabel = (f: PayrollBreakdownField) => t(`income.payroll.fields.${f}`);
  const toggle = (key: string) =>
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  // The row's figures carry no labels of their own, so its accessible name says what each is.
  const rowProps = (key: string, open: boolean, label: string) => ({
    role: "button",
    tabIndex: 0,
    "aria-expanded": open,
    "aria-label": label,
    "data-row-click": "",
    onClick: () => toggle(key),
    onKeyDown: (e: KeyboardEvent) => onKeyActivate(e, () => toggle(key)),
  });

  function checkText(c: PayslipChecksRow | undefined): string {
    if (!c) return "—";
    if (c.pending) return t("workEarnings.checksPendingShort");
    if (c.differences.length === 0) return t("workEarnings.checksOk");
    const count = c.differences.length;
    return t(count === 1 ? "workEarnings.checksDifferencesOne" : "workEarnings.checksDifferences", { count });
  }

  function checkStatus(c: PayslipChecksRow | undefined): ReactNode {
    const cls = !c || c.pending ? "muted" : c.differences.length === 0 ? styles.ok : styles.bad;
    return <span className={cls}>{checkText(c)}</span>;
  }

  const payslipCount = (count: number) =>
    t(count === 1 ? "workEarnings.payslipCountOne" : "workEarnings.payslipCount", { count });

  function deductionPairs(values: PayrollBreakdownValues, withShare: boolean): ReactNode {
    return PAYROLL_DEDUCTIONS.filter((s) => values[s.field] !== 0).map((s) => (
      <FragmentPair
        key={s.field}
        label={
          <>
            <i className={styles.dot} style={{ background: s.color }} />
            {fieldLabel(s.field)}
          </>
        }
        value={
          <>
            {money(-values[s.field])}
            {withShare && values.gross > 0 ? (
              <span className={cn("muted", styles.small)}> {formatPct((values[s.field] / values.gross) * 100, 1)}</span>
            ) : null}
          </>
        }
      />
    ));
  }

  function receipt(row: FlowWorkEarningRow, values: PayrollBreakdownValues, c: PayslipChecksRow | undefined): ReactNode {
    // A liquidación's printed gross, shown under its printed lines (pesos, like them).
    const printedGrossPesos = EARNING_LINES.some(([field]) => row[field]) ? row.total_haberes_clp : null;
    return (
      <div className={styles.sub} data-row-detail="">
        <RowCopyLine
          parts={[
            row.pay_date ?? row.period_month.slice(0, 7),
            row.employer_name,
            money(values.net),
            t(`income.chart.${row.earning_type}`),
            `${fieldLabel("gross")}: ${money(values.gross)}`,
            checkText(c),
          ]}
        />
        <div className={styles.receipt}>
          <div className={styles.pairs}>
            <span className={styles.pairsHead}>{t("workEarnings.receiptEarnings")}</span>
            {EARNING_LINES.filter(([field]) => row[field]).map(([field, label]) => (
              // The liquidación's own printed lines, in its pesos whatever the display unit.
              <FragmentPair key={field} label={t(label)} value={formatPayslipPesos(row[field] ?? 0)} muted />
            ))}
            {printedGrossPesos != null ? (
              <>
                {/* The printed lines add up to the printed gross, in the same pesos. */}
                <span className={styles.pairsTotal}>{fieldLabel("gross")}</span>
                <span className={cn("mono", styles.num, styles.pairsTotal)}>{formatPayslipPesos(printedGrossPesos)}</span>
              </>
            ) : null}
            {printedGrossPesos == null || !isHomeCurrency(displayUnit) ? (
              <>
                <span className={printedGrossPesos == null ? styles.pairsTotal : "muted"}>{fieldLabel("gross")}</span>
                <span className={cn("mono", styles.num, printedGrossPesos == null ? styles.pairsTotal : "muted")}>
                  {money(values.gross)}
                </span>
              </>
            ) : null}
          </div>
          <div className={styles.pairs}>
            <span className={styles.pairsHead}>{fieldLabel("deductions")}</span>
            {deductionPairs(values, false)}
            <span className={styles.pairsTotal}>{t("income.colTotal")}</span>
            <span className={cn("mono", styles.num, styles.pairsTotal)}>{money(-values.deductions)}</span>
          </div>
          <div className={styles.receiptFoot}>
            <span>
              <i className={styles.dot} style={{ background: netColor(row.earning_type) }} />
              {fieldLabel("net")}
            </span>
            <span className={cn("mono", styles.strong)}>{money(values.net)}</span>
          </div>
          {values.employer_retirement !== 0 ? (
            <div className={cn(styles.receiptFoot, "muted", styles.small)}>
              <span>{fieldLabel("employer_retirement")}</span>
              <span className="mono">{money(values.employer_retirement)}</span>
            </div>
          ) : null}
          <div className={cn(styles.receiptFoot, styles.small)}>
            <span>
              <span className="muted">{t("workEarnings.colInflow")}: </span>
              {row.movement_id != null && row.linked_received_on ? (
                <>
                  <span className="mono">
                    {row.linked_received_on} {formatIncomeMoney(row.linked_amount ?? row.liquido, displayUnit)}
                  </span>
                  {row.linked_account_label ? <span className="muted"> · {row.linked_account_label}</span> : null}
                  {row.link_source ? <span className="muted"> ({t(`workEarnings.linkSource.${row.link_source}`)})</span> : null}
                </>
              ) : row.wire_received_on ? (
                <span className="mono">
                  {row.wire_received_on} <span className="muted">({t("workEarnings.usdWire")})</span>
                </span>
              ) : (
                <span className="muted">{t("workEarnings.unlinked")}</span>
              )}
            </span>
            <select
              value={row.earning_type}
              disabled={patchWorkEarning.isPending}
              onChange={(e) => patchWorkEarning.mutate({ id: row.id, earning_type: e.target.value as PayrollEarningType })}
              aria-label={t("workEarnings.colType")}
            >
              <option value="salary">{t("income.chart.salary")}</option>
              <option value="severance">{t("income.chart.severance")}</option>
            </select>
          </div>
          {row.entry !== "read" ? <p className={cn("muted", styles.small)}>{t(`workEarnings.entry.${row.entry}`)}</p> : null}
          {row.computed_totals.length > 0 ? (
            <p className={cn("muted", styles.small)}>
              {t("workEarnings.computedTotals", { totals: row.computed_totals.map((f) => t(`workEarnings.computedTotal.${f}`)).join(", ") })}
            </p>
          ) : null}
          {c && (c.pending || c.differences.length > 0) ? (
            <ul className={cn(styles.receiptChecks, styles.small)}>
              {c.pending ? <li className="muted">{t("workEarnings.checksPending")}</li> : null}
              {c.differences.map((d) => (
                <li key={d.check} className={styles.bad}>
                  {t("workEarnings.checkDetail", {
                    check: t(`workEarnings.checks.${d.check}`),
                    expected: formatFlowMoney(d.expected, c.currency),
                    printed: formatFlowMoney(d.printed, c.currency),
                  })}
                  {c.origin === "rebuilt" ? <span className="muted"> ({t("workEarnings.rebuilt")})</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    );
  }

  const empty = rows.length === 0 && !loading;
  // Net pay by kind (salary, then severance when any year has some), then each deduction group in use.
  const legendItems = PAYROLL_STACK.flatMap((s) => {
    if (s.field !== "net") {
      return years.some((y) => y.values[s.field] !== 0) ? [{ key: s.field, color: s.color, label: fieldLabel(s.field) }] : [];
    }
    return [
      ...(years.some((y) => y.values.net - y.net_severance !== 0)
        ? [{ key: "net", color: netColor("salary"), label: fieldLabel("net") }]
        : []),
      ...(years.some((y) => y.net_severance !== 0)
        ? [{ key: "net_severance", color: netColor("severance"), label: t("workEarnings.netSeverance") }]
        : []),
    ];
  });

  return (
    <>
      <div className="chart-panel-title-row">
        <h3>{t("workEarnings.sectionTitle")}</h3>
        <SurfaceControls period={prefs.period} onPeriodChange={prefs.setPeriod} periodOptions={["month", "year"]} />
      </div>
      {empty ? (
        <p className="muted">{t("workEarnings.empty")}</p>
      ) : byYear ? (
        <PaginatedTable
          page={yearPages.page}
          pageSize={PAGE_SIZE}
          total={yearPages.total}
          onPageChange={yearPages.setPage}
          loading={loading}
        >
          <div className={styles.frame}>
            <div data-select-list="" className={cn(styles.list, styles.years)}>
              {yearPages.pageRows.map((y) => {
                const key = `y${y.period}`;
                const open = openKeys.has(key);
                const v = y.values;
                return (
                  <Fragment key={key}>
                    <div
                      className={cn(styles.row, styles.opens, open && styles.open)}
                      {...rowProps(
                        key,
                        open,
                        t("workEarnings.yearRowLabel", {
                          period: y.period,
                          count: payslipCount(y.payslips),
                          gross: money(v.gross),
                          net: money(v.net),
                          share: v.gross > 0 ? formatPct((-v.deductions / v.gross) * 100, 1) : "—",
                        }) +
                          (y.net_severance !== 0
                            ? t("workEarnings.yearRowSeverance", { amount: money(y.net_severance) })
                            : "")
                      )}
                    >
                      <span className={cn("mono", styles.pPeriod)}>{y.period}</span>
                      <span className={cn("muted", styles.small, styles.pEmployer, styles.nowrap)}>
                        {payslipCount(y.payslips)}
                      </span>
                      <span className={cn("mono muted", styles.num, styles.pGross)}>{money(v.gross)}</span>
                      <GrossBar values={v} netSeverance={y.net_severance} className={styles.pBar} />
                      <span className={cn("mono", styles.num, styles.strong, styles.pNet)}>{money(v.net)}</span>
                      <span className={cn("mono muted", styles.num, styles.small, styles.pCheck)}>
                        {v.gross > 0 ? formatPct((-v.deductions / v.gross) * 100, 1) : "—"}
                      </span>
                      <DisclosureChevron className={styles.chevron} />
                    </div>
                    {open ? (
                      <div className={styles.sub} data-row-detail="">
                        <RowCopyLine
                          parts={[
                            y.period,
                            payslipCount(y.payslips),
                            money(v.net),
                            `${fieldLabel("gross")}: ${money(v.gross)}`,
                            v.gross > 0 ? formatPct((-v.deductions / v.gross) * 100, 1) : "—",
                          ]}
                        />
                        <div className={styles.receipt}>
                          <div className={styles.pairs}>
                            <FragmentPair label={fieldLabel("gross")} value={money(v.gross)} />
                            {deductionPairs(v, true)}
                            <span className={styles.pairsTotal}>
                              {/* With severance in the year the total is both kinds; its parts follow. */}
                              {y.net_severance === 0 ? (
                                <i className={styles.dot} style={{ background: netColor("salary") }} />
                              ) : null}
                              {fieldLabel("net")}
                            </span>
                            <span className={cn("mono", styles.num, styles.pairsTotal, styles.strong)}>{money(v.net)}</span>
                            {y.net_severance !== 0 && v.net !== y.net_severance ? (
                              <FragmentPair
                                label={
                                  <>
                                    <i className={styles.dot} style={{ background: netColor("salary") }} />
                                    {t("workEarnings.netSalary")}
                                  </>
                                }
                                value={money(v.net - y.net_severance)}
                                muted
                              />
                            ) : null}
                            {y.net_severance !== 0 ? (
                              <FragmentPair
                                label={
                                  <>
                                    <i className={styles.dot} style={{ background: netColor("severance") }} />
                                    {t("workEarnings.netSeverance")}
                                  </>
                                }
                                value={money(y.net_severance)}
                                muted
                              />
                            ) : null}
                            {v.employer_retirement !== 0 ? (
                              <FragmentPair label={fieldLabel("employer_retirement")} value={money(v.employer_retirement)} muted />
                            ) : null}
                          </div>
                        </div>
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>
          </div>
        </PaginatedTable>
      ) : (
        <PaginatedTable
          page={payslipPages.page}
          pageSize={PAGE_SIZE}
          total={payslipPages.total}
          onPageChange={payslipPages.setPage}
          loading={loading}
        >
          <div className={styles.frame}>
            <div data-select-list="" className={cn(styles.list, styles.payslips)}>
              {payslipPages.pageRows.map((row) => {
                const key = `p${row.id}`;
                const open = openKeys.has(key);
                const values = valuesById.get(row.id);
                if (!values) throw new Error(`payslip ${row.id} has no payroll breakdown`);
                const c = checksById.get(row.id);
                return (
                  <Fragment key={key}>
                    <div
                      ref={focus?.payslipId === row.id ? focusRef : undefined}
                      className={cn(styles.row, styles.opens, open && styles.open)}
                      {...rowProps(
                        key,
                        open,
                        t("workEarnings.rowLabel", {
                          period: row.pay_date ?? formatYearMonthLabel(row.period_month),
                          employer: row.employer_name,
                          type: t(`income.chart.${row.earning_type}`),
                          gross: money(values.gross),
                          net: money(values.net),
                          check: checkText(c),
                        })
                      )}
                    >
                      {/* A US pay stub is one of several in its month: its pay date tells them apart. */}
                      <span className={cn("mono", styles.pPeriod)}>{row.pay_date ?? formatYearMonthLabel(row.period_month)}</span>
                      <span
                        className={cn("muted", styles.pEmployer, styles.ellipsis)}
                        title={row.employer_rut ? `${row.employer_name} · ${row.employer_rut}` : row.employer_name}
                      >
                        {row.earning_type === "severance" ? (
                          <>
                            <Pill
                              size="small"
                              uppercase={false}
                              label={t("income.chart.severance")}
                              backgroundColor={incomeKindColor("severance")}
                            />{" "}
                          </>
                        ) : null}
                        {row.employer_name}
                      </span>
                      <span className={cn("mono muted", styles.num, styles.pGross)}>{money(values.gross)}</span>
                      <GrossBar values={values} earningType={row.earning_type} className={styles.pBar} />
                      <span className={cn("mono", styles.num, styles.strong, styles.pNet)}>{money(values.net)}</span>
                      <span className={cn(styles.small, styles.pCheck, styles.nowrap)}>{checkStatus(c)}</span>
                      <DisclosureChevron className={styles.chevron} />
                    </div>
                    {open ? receipt(row, values, c) : null}
                  </Fragment>
                );
              })}
            </div>
          </div>
        </PaginatedTable>
      )}
      {empty ? null : (
        <p className={cn(styles.legend, styles.small)}>
          {legendItems.map((item) => (
            <span key={item.key} className={styles.nowrap}>
              <i className={styles.dot} style={{ background: item.color }} />
              {item.label}
            </span>
          ))}
        </p>
      )}
    </>
  );
}

/** One label and amount pair of a `pairs` grid. */
function FragmentPair({ label, value, muted }: { label: ReactNode; value: ReactNode; muted?: boolean }) {
  return (
    <>
      <span className={muted ? "muted" : undefined}>{label}</span>
      <span className={cn("mono", styles.num, muted && "muted")}>{value}</span>
    </>
  );
}
