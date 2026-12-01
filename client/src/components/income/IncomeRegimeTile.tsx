import { useState } from "react";
import { Button } from "@crfrsr/ui";
import type { IncomeRegimeViewDto } from "nw-tracker-contracts/dto";
import { DEMO_BUILD } from "../../dashboardPath";
import { formatMoney } from "../../format";
import { formatIncomeRegimePesos } from "../../formatNative";
import { useTranslation } from "../../i18n";
import { isLastSegmentRegime } from "../../incomeRegimeForm";
import { regimeSimulationErrorLine } from "../../incomeRegimeErrors";
import { useDeleteIncomeRegimeMutation, useIncomeRegimes } from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { loadableClass } from "../ui/Loadable";
import { IncomeRegimeDialog } from "./IncomeRegimeDialog";
import { SimulatedPayslipView } from "./SimulatedPayslipView";
import { UsRegimePaysView } from "./UsRegimePaysView";
import styles from "./IncomeRegime.module.css";

/**
 * «Régimen de ingresos»: the salaried jobs declared as income regimes, each with the current
 * month's simulation — a Chilean regime's payslip, a US W-2 regime's pays of the month — and the
 * form to declare, edit or delete one. One rendering at every
 * width (the rows wrap). The write actions are not drawn on the read-only demo.
 */
export function IncomeRegimeTile() {
  const { t } = useTranslation();
  const query = useIncomeRegimes();
  const { data } = query;
  const remove = useDeleteIncomeRegimeMutation();
  const [dialog, setDialog] = useState<{ regime: IncomeRegimeViewDto | null } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<IncomeRegimeViewDto | null>(null);
  const canWrite = !DEMO_BUILD;
  const regimes = data?.regimes ?? [];
  const loading = queryShowsLoading(query);
  const loadError = queryLoadError(query);
  const loadErrorText = loadError ? (loadError instanceof Error ? loadError.message : t("common.loadFailed")) : null;

  const openDialog = (regime: IncomeRegimeViewDto | null) => {
    remove.reset();
    setDialog({ regime });
  };
  const askDelete = (r: IncomeRegimeViewDto) => {
    remove.reset();
    setDeleteTarget(r);
  };
  const confirmDelete = () => {
    if (!deleteTarget) return;
    remove.mutate(deleteTarget.id, { onSuccess: () => setDeleteTarget(null) });
  };

  return (
    <>
      <div className="chart-panel-title-row">
        <h3>{t("incomeRegime.title")}</h3>
        {canWrite ? (
          <Button variant="secondary" onClick={() => openDialog(null)}>
            {t("incomeRegime.add")}
          </Button>
        ) : null}
      </div>
      {loadErrorText ? <p className="error">{loadErrorText}</p> : null}
      <div className={loadableClass(loading, styles.regimes)}>
        {data && regimes.length === 0 ? <p className="muted">{t("incomeRegime.empty")}</p> : null}
        {regimes.map((r) => (
          <div key={r.id} className={styles.regime}>
            <div className={styles.head}>
              <strong>{r.short_name ?? r.employer_name}</strong>
              {canWrite ? (
                <div className={styles.actions}>
                  <Button variant="secondary" onClick={() => openDialog(r)}>
                    {t("incomeRegime.edit")}
                  </Button>
                  <Button variant="danger" onClick={() => askDelete(r)}>
                    {t("incomeRegime.delete")}
                  </Button>
                </div>
              ) : null}
            </div>
            {r.jurisdiction === "us" ? (
              <>
                <ul className={`muted ${styles.facts}`}>
                  <li>{t("incomeRegime.jurisdictionFact.us")}</li>
                  <li>
                    {t("incomeRegime.annualSalaryFact")} <span className="mono">{formatMoney({ value: r.base_salary, currency: r.currency })}</span>
                  </li>
                  <li>{t("incomeRegime.usPayRule", { date: r.pay_anchor_date })}</li>
                  <li>
                    {r.starts_on}
                    {r.ends_on ? ` → ${r.ends_on}` : ""}
                  </li>
                </ul>
                <UsRegimePaysView pays={r.us_pays ?? []} error={r.simulation_error} />
              </>
            ) : (
              <>
                <ul className={`muted ${styles.facts}`}>
                  <li>{t(`incomeRegime.contract.${r.contract_type}`)}</li>
                  <li>
                    {t("incomeRegime.baseSalaryFact")} <span className="mono">{formatIncomeRegimePesos(r.base_salary)}</span>
                  </li>
                  <li>{t("incomeRegime.payDayRule")}</li>
                  <li>
                    {r.starts_on}
                    {r.ends_on ? ` → ${r.ends_on}` : ""}
                  </li>
                  {r.health_plan_amount != null && r.health_plan_currency ? (
                    <li>{formatMoney({ value: r.health_plan_amount, currency: r.health_plan_currency })}</li>
                  ) : null}
                </ul>
                {r.simulated && !isLastSegmentRegime(r.simulated.segments, r.id) ? (
                  <p className="muted">{t("incomeRegime.paidInOnePayslip")}</p>
                ) : r.simulated ? (
                  <SimulatedPayslipView payslip={r.simulated} expectedOn={r.expected_on} />
                ) : r.simulation_error ? (
                  <p className="muted">{regimeSimulationErrorLine(t, r.simulation_error.code)}</p>
                ) : (
                  <p className="muted">{t("incomeRegime.noSalaryThisMonth")}</p>
                )}
              </>
            )}
          </div>
        ))}
      </div>
      {canWrite ? (
        <>
          <IncomeRegimeDialog
            open={dialog != null}
            regime={dialog?.regime ?? null}
            prefill={data?.prefill ?? null}
            prefillError={data?.prefill_error ?? null}
            pensionFunds={data?.pension_funds ?? []}
            onClose={() => setDialog(null)}
          />
          <ConfirmDialog
            open={deleteTarget != null}
            title={t("incomeRegime.deleteTitle")}
            message={deleteTarget ? t("incomeRegime.deleteConfirm", { employer: deleteTarget.short_name ?? deleteTarget.employer_name }) : ""}
            confirmLabel={t("incomeRegime.delete")}
            cancelLabel={t("common.cancel")}
            confirmDisabled={remove.isPending}
            error={remove.error instanceof Error ? remove.error.message : null}
            onConfirm={confirmDelete}
            onCancel={() => setDeleteTarget(null)}
          />
        </>
      ) : null}
    </>
  );
}
