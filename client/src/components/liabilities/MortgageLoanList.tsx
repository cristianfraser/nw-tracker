import { Link } from "react-router-dom";
import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { formatMoney } from "../../format";
import { pct1 } from "../depto/deptoFormat";
import depto from "../depto/Depto.module.css";
import styles from "./MortgageGroup.module.css";
import type { MortgageGroupGlanceDto, MortgageGroupLoanDto } from "../../types";
import type { FramedLoan } from "../../placeholders/mortgageLoansPlaceholder";
import { entityCss } from "../../chartTheme";

const BLANK = "\u00a0";

function PaidBar({ paidShare }: { paidShare: number }) {
  return (
    <div className={styles.bar}>
      <i style={{ width: `${paidShare * 100}%`, background: "var(--meter-blocks, var(--progress-fill, var(--accent)))" }} />
    </div>
  );
}

function LoanRow({ loan, unit, several }: { loan: MortgageGroupLoanDto; unit: string; several: boolean }) {
  const { t } = useTranslation();
  const native = (value: number) => formatMoney({ value, currency: loan.loan_currency });
  const showUnit = loan.loan_currency !== unit;
  // The agreed payment of a fixed one, else the minimum.
  const nextLoan = loan.next?.agreed?.loan ?? loan.next?.min_loan;
  const nextInUnit = loan.next?.agreed?.value ?? loan.next?.min;
  return (
    <li className={styles.row}>
      <span className={cn(styles.name, styles.cName)}>
        {several ? <i className={styles.sw} style={{ background: entityCss(loan.color_rgb) }} /> : null}
        <Link to={`/account/${loan.account_id}`}>{loan.name}</Link>
      </span>
      <span className={cn("mono", styles.r, styles.cBal)}>
        {native(loan.balance_loan)}
        {showUnit ? <span className={styles.sub}>{formatMoney({ value: loan.balance, currency: unit })}</span> : null}
      </span>
      <span className={cn("mono", styles.cPaid)}>
        <PaidBar paidShare={loan.paid_share} />
        <span className={styles.sub}>
          {t("liabilities.mortgageGroup.paidOf", { share: pct1(loan.paid_share), original: native(loan.original_loan) })}
        </span>
      </span>
      <span className={cn("mono", styles.r, styles.cNext)}>
        {loan.next ? (
          <>
            <em className={styles.lbl}>{t("liabilities.mortgageGroup.colNext")} </em>
            {nextLoan != null ? native(nextLoan) : "—"}
            <span className={styles.sub}>
              {loan.next.date}
              {showUnit && nextInUnit != null ? ` · ${formatMoney({ value: nextInUnit, currency: unit })}` : ""}
            </span>
          </>
        ) : (
          "—"
        )}
      </span>
      <span className={cn("mono", styles.r, styles.cRate)}>
        {loan.annual_rate != null ? (
          <>
            <em className={styles.lbl}>{t("liabilities.mortgageGroup.colRate")} </em>
            {pct1(loan.annual_rate)}
          </>
        ) : null}
      </span>
      <span className={cn("mono", styles.r, styles.cPayoff)}>
        {loan.payoff ? (
          <>
            <em className={styles.lbl}>{t("liabilities.mortgageGroup.colPayoff")}</em>
            <span>
              <span className={depto.accFigure}>{loan.payoff.date}</span>
              <span className={styles.sub}>{t(loan.payoff.cuotas === 1 ? "liabilities.mortgageGroup.cuotasLeftOne" : "liabilities.mortgageGroup.cuotasLeft", { count: loan.payoff.cuotas })}</span>
            </span>
          </>
        ) : loan.paid_off_on ? (
          <>
            <em className={styles.lbl}>{t("liabilities.mortgageGroup.colPayoff")}</em>
            <span>
              <span className={depto.accFigure}>{loan.paid_off_on}</span>
              <span className={styles.sub}>{t("liabilities.mortgageGroup.paidOff")}</span>
            </span>
          </>
        ) : null}
      </span>
    </li>
  );
}

/** A figure cell of a framed row: its value line and its sub line, both blank. */
function BlankFigure({ className }: { className: string | undefined }) {
  return (
    <span className={cn("mono", styles.r, className)}>
      {BLANK}
      <span className={styles.sub}>{BLANK}</span>
    </span>
  );
}

/**
 * A loan's row in the nav frame: name, swatch and link as the loaded row draws them, every figure
 * blank in the element the loaded row puts there (the paid bar's track without its colours), so
 * the row is the loaded row's height at every width.
 */
function FramedLoanRow({ loan, several }: { loan: FramedLoan; several: boolean }) {
  return (
    <li className={styles.row}>
      <span className={cn(styles.name, styles.cName)}>
        {several ? <i className={styles.sw} style={{ background: entityCss(loan.color_rgb) }} /> : null}
        <Link to={`/account/${loan.account_id}`}>{loan.name}</Link>
      </span>
      <BlankFigure className={styles.cBal} />
      <span className={cn("mono", styles.cPaid)}>
        <div className={cn(styles.bar, styles.barBlank)} />
        <span className={styles.sub}>{BLANK}</span>
      </span>
      <BlankFigure className={styles.cNext} />
      <span className={cn("mono", styles.r, styles.cRate)}>{BLANK}</span>
      <BlankFigure className={styles.cPayoff} />
    </li>
  );
}

/**
 * The mortgage group's loan list (`mortgage-glance`): a row per loan in its own currency with the
 * unit under it, linking to its page, and a total row with several loans. The mortgage group page
 * and the Liabilities page draw it from the same payload. Dimmed by the caller while the payload
 * is pending; until one is drawn, a row per loan the nav tree lists (`framedLoans`, its names,
 * colours and links, figures blank, with the total row when there are several), else one blank row.
 */
export function MortgageLoanList({
  glance,
  framedLoans = [],
}: {
  glance: MortgageGroupGlanceDto | undefined;
  framedLoans?: readonly FramedLoan[];
}) {
  const { t } = useTranslation();
  const unit = glance?.unit;
  const several = (glance ? glance.loans.length : framedLoans.length) > 1;
  return (
    <ul data-select-list="" className={styles.list} aria-label={t("liabilities.mortgageGroup.loansLabel")}>
      <li className={cn(styles.row, styles.head)} data-list-head="" aria-hidden="true">
        <span>{t("liabilities.mortgageGroup.colLoan")}</span>
        <span className={styles.r}>{t("liabilities.mortgageGroup.colBalance")}</span>
        <span>{t("liabilities.mortgageGroup.colPaid")}</span>
        <span className={styles.r}>{t("liabilities.mortgageGroup.colNext")}</span>
        <span className={styles.r}>{t("liabilities.mortgageGroup.colRate")}</span>
        <span className={styles.r}>{t("liabilities.mortgageGroup.colPayoff")}</span>
      </li>
      {glance && unit ? (
        glance.loans.map((l) => <LoanRow key={l.account_id} loan={l} unit={unit} several={several} />)
      ) : framedLoans.length > 0 ? (
        <>
          {framedLoans.map((l) => (
            <FramedLoanRow key={l.account_id} loan={l} several={several} />
          ))}
          {several ? (
            <li className={cn(styles.row, styles.total)}>
              <span className={styles.cName}>{t("liabilities.mortgageGroup.total")}</span>
              <span className={cn("mono", styles.r, styles.cBal)}>{BLANK}</span>
              <span className={cn("mono", styles.cPaid)}>
                <div className={cn(styles.bar, styles.barBlank)} />
                <span className={styles.sub}>{BLANK}</span>
              </span>
              <span className={cn("mono", styles.r, styles.cNext)}>{BLANK}</span>
              <span className={styles.cRate} />
              <span className={styles.cPayoff} />
            </li>
          ) : null}
        </>
      ) : (
        <li className={styles.row}>
          <span className={styles.cName}>{BLANK}</span>
        </li>
      )}
      {glance?.loans_without_ledger.map((l) => (
        <li key={l.account_id} className={styles.row}>
          <span className={cn(styles.name, styles.cName)}>
            <Link to={`/account/${l.account_id}`}>{l.name}</Link>
          </span>
          <span className={styles.empty}>{t("accountDetail.depto.noLedger")}</span>
        </li>
      ))}
      {glance?.total && unit ? (
        <li className={cn(styles.row, styles.total)}>
          <span className={styles.cName}>{t("liabilities.mortgageGroup.total")}</span>
          <span className={cn("mono", styles.r, styles.cBal)}>{formatMoney({ value: glance.total.balance, currency: unit })}</span>
          <span className={cn("mono", styles.cPaid)}>
            <PaidBar paidShare={glance.total.paid_share} />
            <span className={styles.sub}>{t("liabilities.mortgageGroup.paidShare", { share: pct1(glance.total.paid_share) })}</span>
          </span>
          <span className={cn("mono", styles.r, styles.cNext)}>
            {glance.total.next_min != null ? (
              <>
                <em className={styles.lbl}>{t("liabilities.mortgageGroup.colNext")} </em>
                {formatMoney({ value: glance.total.next_min, currency: unit })}
              </>
            ) : null}
          </span>
          <span className={styles.cRate} />
          <span className={styles.cPayoff} />
        </li>
      ) : null}
    </ul>
  );
}

