import { useState, type ReactNode } from "react";
import { cn } from "../../cn";
import { BenchmarkSelectOptions } from "../../benchmarkLabels";
import { useTranslation } from "../../i18n";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useBenchmarks, useHeldDeptoPrepayments } from "../../queries/hooks";
import { useSurfaceBenchmark } from "../../surfaceDisplayPrefs";
import { formatMoney, formatPct } from "../../format";
import type {
  DeptoNextCuotaDto,
  DeptoPaymentBarDto,
  DeptoPaymentPart,
  DeptoPaymentRowDto,
  DeptoPaymentsListDto,
  DeptoPrepayBlockDto,
  DeptoPrepayCellDto,
  MortgageGroupPaymentLoanDto,
} from "../../types";
import { pct1Signed, signedMoney, toneOf } from "./deptoFormat";
import { Tooltip } from "../ui/Tooltip";
import styles from "./Depto.module.css";
import { entityCss } from "../../chartTheme";

/** The loan a row of a merged list belongs to (the mortgage group page with several loans). */
type LoanTag = { loan?: MortgageGroupPaymentLoanDto | null };

/**
 * What the list draws: one loan page's list (`DeptoPaymentsListDto`, its next cuota as a list of
 * one) or the mortgage group's merged list (`MortgageGroupPaymentsDto`).
 */
export type DeptoPaymentsListInput = Omit<DeptoPaymentsListDto, "next" | "rows"> & {
  next: (DeptoNextCuotaDto & LoanTag)[];
  rows: (DeptoPaymentRowDto & LoanTag)[];
};

/** Where the prepaid-vs-invested column comes from: the loan's comparison or the group's merged one. */
export type DeptoPrepayScope = { accountId: number } | { portfolioGroup: string };

/** The loan's swatch before a row's number on a merged list (its name on hover). */
function LoanSwatch({ loan }: LoanTag) {
  if (!loan) return null;
  return (
    <Tooltip content={loan.name} delay={0}>
      <i className={styles.sw} style={{ background: entityCss(loan.color_rgb), marginRight: "var(--space-3)" }} role="img" aria-label={loan.name} />
    </Tooltip>
  );
}

/** Rows shown before «N pagos» opens the rest. */
const COLLAPSED_ROWS = 12;

const w = (share: number) => `${share * 100}%`;

/** Each bar part's name (its segment's hover title). */
const PART_LABEL_KEY: Record<DeptoPaymentPart, string> = {
  amortization: "accountDetail.depto.partAmortization",
  extra: "accountDetail.depto.partExtra",
  interest: "accountDetail.depto.partInterest",
  insurance: "accountDetail.depto.partInsurance",
  charge: "accountDetail.depto.partCharge",
  prepago: "accountDetail.depto.partPrepago",
};

/** A figure over its muted second line (the payment currency, the extra, the insurance). */
function Cell({ className, lines }: { className?: string; lines: readonly (ReactNode | null)[] }) {
  const [first, ...rest] = lines;
  return (
    <span className={cn("mono", styles.r, className)}>
      <span className={styles.line}>{first}</span>
      {/* The muted sub-lines are positional display text: the list is never reordered. */}
      {/* react-doctor-disable-next-line react-doctor/no-array-index-as-key */}
      {rest.map((l, i) => (l == null ? null : <span key={i} className={styles.sub}>{l}</span>))}
    </span>
  );
}

/** A payment's split bar on the list's scale; a payment over the scale is cut, «› scale». */
function SplitBar({ bar, scale, loanCurrency }: { bar: DeptoPaymentBarDto; scale: number; loanCurrency: string }) {
  const { t } = useTranslation();
  const total = bar.segments.reduce((a, s) => a + s.share, 0);
  return (
    <span className={styles.sbar}>
      <span className={styles.segs} style={{ width: w(Math.min(1, total)) }}>
        {bar.segments.map((s) => (
          <Tooltip key={s.part} content={t(PART_LABEL_KEY[s.part])} focusable={false}>
            <i className={styles[`part_${s.part}`]} style={{ width: total > 0 ? w(s.share / total) : 0 }} />
          </Tooltip>
        ))}
      </span>
      {bar.clipped ? <em className="mono">› {formatMoney({ value: scale, currency: loanCurrency })}</em> : null}
    </span>
  );
}

/** Prepaid vs invested today: two thin bars, then Δ (prepaid − invested) and its % (tone by sign: red when investing would have come out ahead). */
function PrepayCell({ cell, unit, title, irr }: { cell: DeptoPrepayCellDto | undefined; unit: string; /** What the figures compare. */ title: string; irr?: ReactNode }) {
  const { t } = useTranslation();
  if (!cell || cell.delta == null) return <span className={cn("mono", styles.r, styles.muted)}>—</span>;
  return (
    <span className={cn("mono", styles.dl)}>
      <span className={styles.pvt}>
        <span className={styles.pv}>
          <Tooltip
            content={cell.prepaid_value != null ? `${t("accountDetail.depto.prepaid")} ${formatMoney({ value: cell.prepaid_value, currency: unit })}` : null}
            focusable={false}
          >
            <i style={{ width: w(cell.prepaid_share ?? 0), background: "var(--depto-prepaid)" }} />
          </Tooltip>
          <Tooltip
            content={cell.invested_value != null ? `${t("accountDetail.depto.invested")} ${formatMoney({ value: cell.invested_value, currency: unit })}` : null}
            focusable={false}
          >
            <i style={{ width: w(cell.invested_share ?? 0), background: "var(--depto-invested)" }} />
          </Tooltip>
        </span>
        {irr}
      </span>
      <Tooltip content={title}>
        <span className={cn(styles.r, styles[toneOf(cell.delta) ?? "muted"])}>
          <span className={styles.line}>{signedMoney(cell.delta, unit)}</span>
          {cell.delta_pct != null ? <span className={styles.sub}>{pct1Signed(cell.delta_pct)}</span> : null}
        </span>
      </Tooltip>
    </span>
  );
}

/**
 * «Dividendos»: the next cuota (dimmed), the Σ row, then every payment newest first — one markup,
 * a row per payment while the list is wide and a card per payment when its container is narrow
 * (`@container depto-payments`), so the two renderings carry the same fields. Prepaid vs invested
 * follows the benchmark picked in the header (the bundle's block for its default, else
 * `/api/accounts/:id/depto-prepayments`), remembered per account.
 */
export function DeptoPaymentsList({
  scope,
  payments,
  loanCurrency,
  payCurrency,
  onRegisterPayment,
  onEditMinimum = null,
}: {
  scope: DeptoPrepayScope;
  payments: DeptoPaymentsListInput;
  loanCurrency: string;
  payCurrency: string;
  /** Opens the payment form; null when the account has no such capability. */
  onRegisterPayment: (() => void) | null;
  /** Opens the minimum-payment correction for a cuota row; null where the list spans loans or edits are off. */
  onEditMinimum?: ((row: DeptoPaymentRowDto) => void) | null;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const surface = "accountId" in scope ? `account.${scope.accountId}.prepayments` : `group.${scope.portfolioGroup}.prepayments`;
  const { benchmark, setBenchmark } = useSurfaceBenchmark(surface, payments.default_benchmark);
  const benchmarks = useBenchmarks();
  const options = (benchmarks.data?.benchmarks ?? []).filter((o) => o.loan_account_id == null);
  const selected = options.some((o) => o.slug === benchmark) ? benchmark : payments.default_benchmark;
  // Never in the bundle: a stale benchmark series fails this column only. Requested in the display
  // unit and held across a switch: the column draws the block on screen in its own unit (the rest
  // of the list is in the loan's and the payment's currencies).
  const { displayUnit } = useDisplayPreferences();
  const prepay = useHeldDeptoPrepayments("depto.prepayments", scope, selected, displayUnit, true);
  const block: DeptoPrepayBlockDto | null =
    prepay.data != null && prepay.data.benchmark === selected ? prepay.data : null;
  const unit = block?.unit ?? displayUnit;
  // The block in flight or held: the prepay column dims (the rest of the list stays).
  const prepayLoading = prepay.loading;
  // The block failed and nothing is held: say so (the cells show «—»).
  const prepayFailed = prepay.error != null;
  // A benchmark whose history starts after the first payment leaves the earlier ones out of Σ.
  const partial = block != null && block.totals.covered_payments < Object.keys(block.rows).length ? block.totals : null;

  const rows = expanded ? payments.rows : payments.rows.slice(0, COLLAPSED_ROWS);
  const totals = payments.totals;
  const nexts = payments.next;
  // A fixed payment has no minimum: its column is blank, and only its prepagos are compared.
  const fixed = payments.fixed_payment === true;
  const noMinimum = fixed ? "" : "—";
  const prepayTitle = t(fixed ? "accountDetail.depto.prepayDeltaTitleFixed" : "accountDetail.depto.prepayDeltaTitle");
  const prepayClass = prepayLoading ? "loadable is-loading" : undefined;
  const irr = (pct: number | null, color: string, annualized: boolean) =>
    pct == null ? (
      <b />
    ) : (
      <Tooltip content={`${t(annualized ? "periodReturns.irrAnnual" : "periodReturns.irr", { pct: formatPct(pct * 100, 1) })} · ${t("periodReturns.irrTitle")}`}>
        <b style={{ color }}>{formatPct(pct * 100, 1)}</b>
      </Tooltip>
    );

  return (
    <div className={cn(styles.scope, styles.payWrap)}>
      <div data-select-list="" className={styles.payList}>
        <div className={cn(styles.payRow, styles.payHead)} data-list-head="">
          <span />
          <span className={styles.r}>{t("accountDetail.depto.colPaid")}</span>
          <span />
          <span className={styles.r}>{t("accountDetail.depto.colAmortization")}</span>
          <span className={styles.r}>{t("accountDetail.depto.colInterest")}</span>
          <span className={styles.r}>{t("accountDetail.depto.colBalance")}</span>
          <span className={styles.r}>{fixed ? null : t("accountDetail.depto.colMin")}</span>
          <Tooltip content={prepayTitle} focusable={false}>
            <span className={styles.r}>
              {options.length ? (
                <select
                  className={styles.benchSelect}
                  value={selected}
                  aria-label={t("accountDetail.depto.compareWith")}
                  onChange={(e) => setBenchmark(e.target.value)}
                >
                  <BenchmarkSelectOptions t={t} options={options} />
                </select>
              ) : null}
            </span>
          </Tooltip>
        </div>

        {nexts.map((next) => {
          // The agreed payment of a fixed one, else the minimum.
          const due = next.agreed ?? { loan: next.min_loan, pay: next.min_pay, share: next.min_share };
          return (
            <div key={`${next.loan?.account_id ?? ""}:${next.cuota}`} data-select-row="" className={cn(styles.payRow, styles.payNext)}>
              <span className="mono">
                <b className={styles.line}>
                  <LoanSwatch loan={next.loan} />
                  {next.cuota}
                </b>
                <span className={styles.sub}>{next.date}</span>
              </span>
              <Cell
                lines={[
                  due.loan != null ? formatMoney({ value: due.loan, currency: loanCurrency }) : "—",
                  due.pay != null ? formatMoney({ value: due.pay, currency: payCurrency }) : "",
                ]}
              />
              <span className={styles.sbar}>
                <span className={styles.ghost} style={{ width: w(due.share ?? 0) }} />
                {next.max_share != null ? (
                  <span className={styles.ghostHi} style={{ width: w(next.max_share - (next.min_share ?? 0)) }} />
                ) : null}
                {next.max_loan != null ? <em className="mono">{formatMoney({ value: next.max_loan, currency: loanCurrency })}</em> : null}
              </span>
              <span />
              <span />
              <span />
              <span className={cn("mono", styles.r, styles.muted)}>
                {next.min_loan != null ? formatMoney({ value: next.min_loan, currency: loanCurrency }) : noMinimum}
              </span>
              <span className={styles.r}>
                {onRegisterPayment ? (
                  <button type="button" className={styles.btn} onClick={onRegisterPayment}>
                    {t("accountDetail.depto.registerPayment")}
                  </button>
                ) : null}
              </span>
            </div>
          );
        })}

        <div className={cn(styles.payRow, styles.payTotal)}>
          <span className="mono">
            <b className={styles.line}>Σ</b>
            <span className={styles.sub}>{totals.first_date}</span>
          </span>
          <Cell lines={[formatMoney({ value: totals.paid_loan, currency: loanCurrency }), formatMoney({ value: totals.paid_pay, currency: payCurrency })]} />
          <SplitBar bar={totals.bar} scale={payments.bar_scale_loan} loanCurrency={loanCurrency} />
          <Cell
            lines={[
              formatMoney({ value: totals.amortization_loan, currency: loanCurrency }),
              fixed && totals.extra_loan === 0 ? null : `+${formatMoney({ value: totals.extra_loan, currency: loanCurrency })}`,
              formatMoney({ value: totals.amortization_total_pay, currency: payCurrency }),
            ]}
          />
          <Cell
            className={styles.neg}
            lines={[
              formatMoney({ value: totals.interest_loan, currency: loanCurrency }),
              formatMoney({ value: totals.insurance_loan, currency: loanCurrency }),
              formatMoney({ value: totals.interest_pay, currency: payCurrency }),
              formatMoney({ value: totals.insurance_pay, currency: payCurrency }),
            ]}
          />
          <span />
          <span />
          <span className={prepayClass}>
            <PrepayCell
              cell={block?.totals}
              unit={unit}
              title={prepayTitle}
              irr={
                block ? (
                  <span className={styles.irr}>
                    {irr(block.totals.prepaid_irr_pct, "var(--depto-prepaid)", block.totals.irr_annualized)}
                    {irr(block.totals.invested_irr_pct, "var(--series-invested-text, var(--depto-invested))", block.totals.irr_annualized)}
                  </span>
                ) : null
              }
            />
          </span>
        </div>

        {rows.map((row) => (
          <PaymentRow
            key={row.key}
            row={row}
            scale={payments.bar_scale_loan}
            loanCurrency={loanCurrency}
            payCurrency={payCurrency}
            unit={unit}
            cell={block?.rows[row.key]}
            prepayClass={prepayClass}
            noMinimum={noMinimum}
            prepayTitle={prepayTitle}
            onEditMinimum={fixed ? null : onEditMinimum}
          />
        ))}
      </div>
      <div className={styles.foot}>
        {/* With no next cuota to list there is no row to hold it. */}
        {nexts.length === 0 && onRegisterPayment ? (
          <button type="button" className={styles.btn} onClick={onRegisterPayment}>
            {t("accountDetail.depto.registerPayment")}
          </button>
        ) : null}
        {prepayFailed ? <span className="error">{t("accountDetail.depto.prepayLoadFailed")}</span> : null}
        {partial && partial.covered_from ? (
          <span className="mono">
            {t("accountDetail.depto.prepayCoveredFrom", {
              date: partial.covered_from,
              covered: partial.covered_payments,
              total: Object.keys(block!.rows).length,
            })}
          </span>
        ) : null}
        {payments.rows.length > COLLAPSED_ROWS ? (
          <button type="button" className={styles.lnk} data-command="" data-face="" onClick={() => setExpanded((v) => !v)}>
            {expanded ? t("accountDetail.depto.paymentsCollapse") : t("accountDetail.depto.paymentsCount", { count: payments.rows.length })}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function PaymentRow({
  row,
  scale,
  loanCurrency,
  payCurrency,
  unit,
  cell,
  prepayClass,
  noMinimum,
  prepayTitle,
  onEditMinimum,
}: {
  row: DeptoPaymentRowDto & LoanTag;
  scale: number;
  loanCurrency: string;
  payCurrency: string;
  unit: string;
  cell: DeptoPrepayCellDto | undefined;
  prepayClass: string | undefined;
  noMinimum: string;
  prepayTitle: string;
  onEditMinimum: ((row: DeptoPaymentRowDto) => void) | null;
}) {
  const { t } = useTranslation();
  const isPrepago = row.kind === "prepago";
  return (
    <div data-select-row="" className={styles.payRow}>
      <span className="mono">
        <b className={cn(styles.line, isPrepago && styles.prepagoNum)}>
          <LoanSwatch loan={row.loan} />
          {isPrepago ? t("accountDetail.depto.prepagoNumber", { n: row.number }) : row.number}
        </b>
        <span className={styles.sub}>{row.date}</span>
      </span>
      <Cell lines={[formatMoney({ value: row.paid_loan, currency: loanCurrency }), formatMoney({ value: row.paid_pay, currency: payCurrency })]} />
      <SplitBar bar={row.bar} scale={scale} loanCurrency={loanCurrency} />
      <Cell
        lines={[
          row.amortization_loan != null ? formatMoney({ value: row.amortization_loan, currency: loanCurrency }) : "—",
          row.extra_loan != null ? `+${formatMoney({ value: row.extra_loan, currency: loanCurrency })}` : null,
        ]}
      />
      <Cell
        className={styles.neg}
        lines={[
          row.interest_loan != null ? formatMoney({ value: row.interest_loan, currency: loanCurrency }) : "—",
          row.insurance_loan != null ? formatMoney({ value: row.insurance_loan, currency: loanCurrency }) : row.charge_loan != null ? formatMoney({ value: row.charge_loan, currency: loanCurrency }) : "—",
        ]}
      />
      <Cell lines={[formatMoney({ value: row.balance_loan, currency: loanCurrency }), formatMoney({ value: row.balance_pay, currency: payCurrency })]} />
      <span className={cn("mono", styles.r, styles.muted)}>
        {onEditMinimum && !isPrepago && /^\d+$/.test(row.key.trim()) ? (
          <Tooltip content={t("accountDetail.depto.editMinimum")}>
            <button
              type="button"
              className={styles.lnk}
              onClick={() => onEditMinimum(row)}
              aria-label={t("accountDetail.depto.editMinimumTitle", { cuota: row.key })}
            >
              {row.min_loan != null ? formatMoney({ value: row.min_loan, currency: loanCurrency }) : t("accountDetail.depto.editMinimum")}
            </button>
          </Tooltip>
        ) : row.min_loan != null ? (
          formatMoney({ value: row.min_loan, currency: loanCurrency })
        ) : (
          noMinimum
        )}
      </span>
      <span className={prepayClass}>
        <PrepayCell cell={cell} unit={unit} title={prepayTitle} />
      </span>
    </div>
  );
}
