import { useEffect, useRef, useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type {
  IncomeRegimePrefillDto,
  ClIncomeRegimeViewDto,
  IncomeRegimeViewDto,
  PayslipPrefillErrorDto,
  RegimeSimulationErrorDto,
} from "nw-tracker-contracts/dto";
import { useTranslation } from "../../i18n";
import { payslipPrefillErrorText, regimeSimulationErrorLine } from "../../incomeRegimeErrors";
import { useSaveIncomeRegimeMutation, useSimulateIncomeRegimeMutation } from "../../queries/hooks";
import {
  DEFAULT_HEALTH_PLAN_CURRENCY,
  REGIME_LINE_KINDS,
  afpDisplayName,
  emptyRegimeForm,
  kindForSide,
  newRegimeLine,
  regimeFormToBody,
  regimeToForm,
  serverErrorField,
  type RegimeForm,
  type RegimeFormField,
  type RegimeFormLine,
  type RegimeLineSide,
} from "../../incomeRegimeForm";
import { Modal } from "../ui/Modal";
import { SimulatedPayslipView } from "./SimulatedPayslipView";
import styles from "./IncomeRegime.module.css";

const PREVIEW_DELAY_MS = 500;

type Preview = { simulated: IncomeRegimeViewDto["simulated"]; expectedOn: string | null; error: RegimeSimulationErrorDto | null };

/**
 * Declares or edits an income regime. A new one starts from the contract values of the latest
 * payslip on file (`prefill`); the preview below the form is the server's simulated payslip of the
 * current month for the values typed so far. Validation messages of a refused preview or save are
 * shown as the server returns them (under the field they name); typed errors (no parameters, no
 * rate…) are worded by code.
 */
export function IncomeRegimeDialog({
  open,
  regime,
  prefill,
  prefillError,
  pensionFunds,
  onClose,
}: {
  open: boolean;
  /** The regime to edit; null = a new one. */
  regime: ClIncomeRegimeViewDto | null;
  prefill: IncomeRegimePrefillDto | null;
  /** Why the latest payslip gave no prefill; null when it did or there is none. */
  prefillError: PayslipPrefillErrorDto | null;
  /** The AFP keys with a published rate: the valid options. */
  pensionFunds: readonly string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const save = useSaveIncomeRegimeMutation();
  const simulate = useSimulateIncomeRegimeMutation();
  const [form, setForm] = useState<RegimeForm>(emptyRegimeForm);
  const [submitted, setSubmitted] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    if (!open) return;
    save.reset();
    setSubmitted(false);
    setPreview(null);
    setPreviewError(null);
    setForm(regime ? regimeToForm(regime) : prefill ? regimeToForm(prefill) : emptyRegimeForm());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, regime]);

  // A fund the regime already has stays selectable even when no rate is published for it (the server says so on save).
  const heldFund = form.pensionFund.trim().toLowerCase();
  const fundOptions = heldFund !== "" && !pensionFunds.includes(heldFund) ? [...pensionFunds, heldFund] : pensionFunds;
  const result = regimeFormToBody(form, t);
  const formErrors = result.ok ? {} : result.errors;

  // The preview follows the form: a valid body is simulated after a pause; the latest answer wins.
  useEffect(() => {
    if (!open) return;
    const r = regimeFormToBody(form, t);
    const seq = ++requestSeq.current;
    if (!r.ok) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      simulate.mutate(regime ? { ...r.body, id: regime.id } : r.body, {
        onSuccess: (res) => {
          if (seq !== requestSeq.current) return;
          setPreview({ simulated: res.simulated, expectedOn: res.expected_on, error: res.simulation_error });
          setPreviewError(null);
        },
        onError: (e) => {
          if (seq !== requestSeq.current) return;
          setPreview(null);
          setPreviewError(e instanceof Error ? e.message : t("common.loadFailed"));
        },
      });
    }, PREVIEW_DELAY_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, form]);

  const saveError = save.error instanceof Error ? save.error.message : null;
  const serverField = saveError ? serverErrorField(saveError) : null;
  const previewField = previewError ? serverErrorField(previewError) : null;

  const fieldError = (field: RegimeFormField): string | null =>
    (submitted ? formErrors[field] : null) ?? (serverField === field ? saveError : null) ?? (previewField === field ? previewError : null);
  const shown = (field: RegimeFormField) => {
    const msg = fieldError(field);
    return msg ? <p className={`error ${styles.fieldError}`}>{msg}</p> : null;
  };
  const generalError = (saveError && serverField == null ? saveError : null) ?? (previewError && previewField == null ? previewError : null);

  // An edit clears the last save's error: it described the values before it.
  const set = (patch: Partial<RegimeForm>) => {
    save.reset();
    setForm((f) => ({ ...f, ...patch }));
  };
  const setLine = (i: number, patch: Partial<RegimeFormLine>) => {
    save.reset();
    setForm((f) => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
  };

  const onSave = () => {
    setSubmitted(true);
    if (!result.ok) return;
    // The refusal shows through `save.error`; nothing is left unhandled.
    save.mutate({ id: regime?.id ?? null, body: result.body }, { onSuccess: onClose });
  };

  const planInPesos = form.healthPlanCurrency !== DEFAULT_HEALTH_PLAN_CURRENCY;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t(regime ? "incomeRegime.titleEdit" : "incomeRegime.titleNew")}
      closeAriaLabel={t("common.close")}
    >
      <div className={styles.form}>
        {!regime && prefillError ? (
          <p className="muted">{payslipPrefillErrorText(t, prefillError.code)}</p>
        ) : !regime && prefill ? (
          <p className="muted">{t("incomeRegime.prefillHint")}</p>
        ) : null}
        {pensionFunds.length === 0 ? <p className="muted">{t("incomeRegime.noPensionFunds")}</p> : null}
        <Field label={t("incomeRegime.employer")}>
          <Input type="text" value={form.employerName} onChange={(e) => set({ employerName: e.target.value })} />
        </Field>
        {shown("employer_name")}
        <Field label={t("incomeRegime.shortName")}>
          <Input type="text" value={form.shortName} onChange={(e) => set({ shortName: e.target.value })} />
        </Field>
        <Field label={t("incomeRegime.employerRut")}>
          <Input type="text" value={form.employerRut} onChange={(e) => set({ employerRut: e.target.value })} />
        </Field>
        <Field label={t("incomeRegime.contractType")}>
          <select
            value={form.contractType}
            onChange={(e) => set({ contractType: e.target.value as RegimeForm["contractType"] })}
          >
            <option value="indefinite">{t("incomeRegime.contract.indefinite")}</option>
            <option value="fixed_term">{t("incomeRegime.contract.fixed_term")}</option>
          </select>
        </Field>
        <div className={styles.pair}>
          <div>
            <Field label={t("incomeRegime.startsOn")}>
              <Input type="date" value={form.startsOn} onChange={(e) => set({ startsOn: e.target.value })} />
            </Field>
            {shown("starts_on")}
          </div>
          <div>
            <Field label={t("incomeRegime.endsOn")}>
              <Input type="date" value={form.endsOn} onChange={(e) => set({ endsOn: e.target.value })} />
            </Field>
            <p className="muted">{t("incomeRegime.endsOnHint")}</p>
            {shown("ends_on")}
          </div>
        </div>
        <Field label={t("incomeRegime.baseSalary")}>
          <Input
            type="text"
            inputMode="decimal"
            value={form.baseSalaryText}
            onChange={(e) => set({ baseSalaryText: e.target.value })}
          />
        </Field>
        {shown("base_salary")}
        <Field label={t("incomeRegime.gratification")}>
          <select
            value={form.gratification}
            onChange={(e) => set({ gratification: e.target.value as RegimeForm["gratification"] })}
          >
            <option value="legal">{t("incomeRegime.gratificationOption.legal")}</option>
            <option value="none">{t("incomeRegime.gratificationOption.none")}</option>
          </select>
        </Field>
        <Field label={t("incomeRegime.pensionFund")}>
          <select value={form.pensionFund} onChange={(e) => set({ pensionFund: e.target.value })}>
            <option value="">{t("incomeRegime.pensionFundPick")}</option>
            {fundOptions.map((k) => (
              <option key={k} value={k}>
                {afpDisplayName(k)}
              </option>
            ))}
          </select>
        </Field>
        {shown("pension_fund")}
        <div className={styles.pair}>
          <Field label={t("incomeRegime.health")}>
            <select value={form.healthMode} onChange={(e) => set({ healthMode: e.target.value as RegimeForm["healthMode"] })}>
              <option value="legal">{t("incomeRegime.healthOption.legal")}</option>
              <option value="plan">{t("incomeRegime.healthOption.plan")}</option>
            </select>
          </Field>
          {form.healthMode === "plan" ? (
            <div>
              <Field label={t(planInPesos ? "incomeRegime.healthPlanPesos" : "incomeRegime.healthPlanUf")}>
                <Input
                  type="text"
                  inputMode="decimal"
                  value={form.healthPlanText}
                  onChange={(e) => set({ healthPlanText: e.target.value })}
                />
              </Field>
              {shown("health_plan_amount")}
            </div>
          ) : null}
        </div>

        <h4>{t("incomeRegime.extraLines")}</h4>
        {form.lines.map((l, i) => (
          <div key={i} className={styles.lineRow}>
            <Field label={t("incomeRegime.lineSide")}>
              <select
                value={l.side}
                onChange={(e) => {
                  const side = e.target.value as RegimeLineSide;
                  setLine(i, { side, kind: kindForSide(side, l.kind), taxable: side === "haber" ? l.taxable : false });
                }}
              >
                <option value="haber">{t("incomeRegime.side.haber")}</option>
                <option value="descuento">{t("incomeRegime.side.descuento")}</option>
              </select>
            </Field>
            <Field label={t("incomeRegime.lineKind")}>
              <select value={l.kind} onChange={(e) => setLine(i, { kind: e.target.value })}>
                {REGIME_LINE_KINDS[l.side].map((k) => (
                  <option key={k} value={k}>
                    {t(`incomeRegime.kind.${k}`)}
                  </option>
                ))}
              </select>
            </Field>
            <div>
              <Field label={t("incomeRegime.lineLabel")}>
                <Input type="text" value={l.label} onChange={(e) => setLine(i, { label: e.target.value })} />
              </Field>
              {shown(`lines[${i}].label`)}
            </div>
            <div>
              <Field label={t("incomeRegime.lineAmount")}>
                <Input
                  type="text"
                  inputMode="decimal"
                  value={l.amountText}
                  onChange={(e) => setLine(i, { amountText: e.target.value })}
                />
              </Field>
              {shown(`lines[${i}].amount`)}
            </div>
            {l.side === "haber" ? (
              <label className={styles.check}>
                <input type="checkbox" checked={l.taxable} onChange={(e) => setLine(i, { taxable: e.target.checked })} />
                {t("incomeRegime.taxable")}
              </label>
            ) : null}
            <Button variant="secondary" onClick={() => set({ lines: form.lines.filter((_, j) => j !== i) })}>
              {t("incomeRegime.removeLine")}
            </Button>
          </div>
        ))}
        <div className={styles.actions}>
          <Button variant="secondary" onClick={() => set({ lines: [...form.lines, newRegimeLine("haber")] })}>
            {t("incomeRegime.addLine")}
          </Button>
        </div>

        <h4>{t("incomeRegime.preview")}</h4>
        {preview?.simulated ? (
          <SimulatedPayslipView payslip={preview.simulated} expectedOn={preview.expectedOn} />
        ) : preview?.error ? (
          <p className="muted">{regimeSimulationErrorLine(t, preview.error.code)}</p>
        ) : preview ? (
          <p className="muted">{t("incomeRegime.noSalaryThisMonth")}</p>
        ) : (
          <p className="muted">{t("incomeRegime.previewPending")}</p>
        )}

        {generalError ? <p className="error">{generalError}</p> : null}
        <div className={styles.actions}>
          <Button disabled={save.isPending || pensionFunds.length === 0} onClick={onSave}>
            {save.isPending ? t("incomeRegime.saving") : t("incomeRegime.save")}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
