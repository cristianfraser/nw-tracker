import type { RegimeSimulationErrorDto, UsRegimePayDto } from "nw-tracker-contracts/dto";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { regimeSimulationErrorLine } from "../../incomeRegimeErrors";
import styles from "./IncomeRegime.module.css";

/**
 * A US W-2 regime's pays of the current month, as the server lists them (`us_pays`): each pay day
 * with its simulated net (gross and deductions under it), or that its stub is on file. Each amount in
 * the stub's own currency (dollars), whatever the display unit. A month the data cannot simulate says
 * why; a month with no pay date says so.
 */
export function UsRegimePaysView({ pays, error }: { pays: readonly UsRegimePayDto[]; error: RegimeSimulationErrorDto | null }) {
  const { t } = useTranslation();
  if (error) return <p className="muted">{regimeSimulationErrorLine(t, error.code)}</p>;
  if (pays.length === 0) return <p className="muted">{t("incomeRegime.noUsPayThisMonth")}</p>;
  return (
    <div className={styles.payslip}>
      <p className="muted">{t("incomeRegime.usPays")}</p>
      <ul className={styles.pays}>
        {pays.map((p) =>
          p.stub ? (
            <li key={p.pay_date}>
              <span>{t("incomeRegime.usPayNet", { date: p.pay_date, net: formatMoney({ value: p.stub.net, currency: p.stub.currency }) })}</span>
              <span className="muted">
                {t("incomeRegime.usPayDetail", {
                  gross: formatMoney({ value: p.stub.gross, currency: p.stub.currency }),
                  deductions: formatMoney({ value: p.stub.deductions, currency: p.stub.currency }),
                })}
              </span>
            </li>
          ) : (
            <li key={p.pay_date} className="muted">
              {t("incomeRegime.usPayOnFile", { date: p.pay_date })}
            </li>
          )
        )}
      </ul>
    </div>
  );
}
