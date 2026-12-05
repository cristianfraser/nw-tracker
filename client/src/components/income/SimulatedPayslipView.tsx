import type { SimulatedPayslipDto } from "nw-tracker-contracts/dto";
import { useTranslation } from "../../i18n";
import { formatIncomeRegimePesos } from "../../formatNative";
import { FULL_PAYROLL_MONTH_DAYS, payslipSegmentsNote } from "../../incomeRegimeForm";
import styles from "./IncomeRegime.module.css";

/**
 * A simulated payslip (the current month's, as the server builds it) as a list: its lines as the
 * server names them, then gross, deductions and net. Pesos by nature, whatever the display unit.
 */
export function SimulatedPayslipView({ payslip, expectedOn }: { payslip: SimulatedPayslipDto; expectedOn: string | null }) {
  const { t } = useTranslation();
  const haberes = payslip.lines.filter((l) => l.side === "haber");
  const descuentos = payslip.lines.filter((l) => l.side === "descuento");
  const segmentsNote = payslipSegmentsNote(t, payslip.segments);
  const payDay = expectedOn ?? payslip.pay_day;
  return (
    <div className={styles.payslip}>
      <p className="muted">{t("incomeRegime.simulatedFor", { month: payslip.period_month, day: payDay })}</p>
      {segmentsNote ? <p className="muted">{segmentsNote}</p> : null}
      {payslip.days_paid < FULL_PAYROLL_MONTH_DAYS ? (
        <p className="muted">{t("incomeRegime.partialMonth", { days: payslip.days_paid })}</p>
      ) : null}
      <ul className={styles.lines} aria-label={t("incomeRegime.earnings")}>
        {haberes.map((l, i) => (
          // Display-only payslip lines: labels can repeat and the list is never reordered.
          // react-doctor-disable-next-line react-doctor/no-array-index-as-key
          <li key={`h${i}`}>
            <span>{l.label}</span>
            <span className="mono">{formatIncomeRegimePesos(l.amount)}</span>
          </li>
        ))}
        <li className={styles.total}>
          <span>{t("incomeRegime.gross")}</span>
          <span className="mono">{formatIncomeRegimePesos(payslip.gross)}</span>
        </li>
      </ul>
      <ul className={styles.lines} aria-label={t("incomeRegime.deductions")}>
        {descuentos.map((l, i) => (
          // Display-only payslip lines: labels can repeat and the list is never reordered.
          // react-doctor-disable-next-line react-doctor/no-array-index-as-key
          <li key={`d${i}`}>
            <span>{l.label}</span>
            <span className="mono">{formatIncomeRegimePesos(-l.amount)}</span>
          </li>
        ))}
        <li className={styles.total}>
          <span>{t("incomeRegime.deductionsTotal")}</span>
          <span className="mono">{formatIncomeRegimePesos(-payslip.deductions)}</span>
        </li>
      </ul>
      <ul className={styles.lines}>
        <li className={styles.total}>
          <span>{t("incomeRegime.net")}</span>
          <span className="mono">{formatIncomeRegimePesos(payslip.net)}</span>
        </li>
      </ul>
    </div>
  );
}
