import { useEffect, useRef, useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type {
  IncomeRegimePrefillDto,
  IncomeRegimeViewDto,
  PayslipPrefillErrorDto,
  RegimeSimulationErrorDto,
  UsRegimePayDto,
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
  withJurisdiction,
  type RegimeForm,
  type RegimeFormField,
  type RegimeFormLine,
  type RegimeLineSide,
} from "../../incomeRegimeForm";
import { ModalDrawer } from "../ui/ModalDrawer";
import { SimulatedPayslipView } from "./SimulatedPayslipView";
import { UsRegimePaysView } from "./UsRegimePaysView";
import styles from "./IncomeRegime.module.css";

const PREVIEW_DELAY_MS = 500;

type Preview = {
  simulated: IncomeRegimeViewDto["simulated"];
  expectedOn: string | null;
  error: RegimeSimulationErrorDto | null;
  usPays: UsRegimePayDto[] | null;
};

/**
 * Declares or edits an income regime of either payroll: a Chilean monthly liquidación, or a US
 * W-2 job paid every 14 days (the payroll picker heads the form; the fields follow it). A new one
 * starts from the contract values of the latest Chilean payslip on file (`prefill`); the preview
 * below the form is the server's simulation of the current month for the values typed so far (a
 * Chilean payslip, or the US job's pays of the month). Validation messages of a refused preview or save are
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
  regime: IncomeRegimeViewDto | null;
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

  // The dialog re-seeds on every open and whenever the edited regime changes (adjusted during render).
  const [seed, setSeed] = useState({ open: false, regime });
  if (seed.open !== open || seed.regime !== regime) {
    setSeed({ open, regime });
    if (open) {
      setSubmitted(false);
      setPreview(null);
      setPreviewError(null);
      setForm(regime ? regimeToForm(regime) : prefill ? regimeToForm(prefill) : emptyRegimeForm());
    }
  }
  useEffect(() => {
    if (open) save.reset();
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
          setPreview({ simulated: res.simulated, expectedOn: res.expected_on, error: res.simulation_error, usPays: res.us_pays });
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
  const isUs = form.jurisdiction === "us";
  // Only a Chilean regime needs a published AFP rate to be saved.
  const blockedByFunds = !isUs && pensionFunds.length === 0;
  const textField = (field: RegimeFormField, label: string, value: string, onChange: (v: string) => void, hint?: string) => (
    <div>
      <Field label={label}>
        <Input type="text" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
      </Field>
      {hint ? <p className="muted">{hint}</p> : null}
      {shown(field)}
    </div>
  );

  return (
    <ModalDrawer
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
        <Field label={t("incomeRegime.jurisdiction")}>
          <select value={form.jurisdiction} onChange={(e) => {
              save.reset();
              const jurisdiction = e.target.value as RegimeForm["jurisdiction"];
              setForm((f) => withJurisdiction(f, jurisdiction));
            }}>
            <option value="cl">{t("incomeRegime.jurisdictionOption.cl")}</option>
            <option value="us">{t("incomeRegime.jurisdictionOption.us")}</option>
          </select>
        </Field>
        {blockedByFunds ? <p className="muted">{t("incomeRegime.noPensionFunds")}</p> : null}
        <Field label={t("incomeRegime.employer")}>
          <Input type="text" value={form.employerName} onChange={(e) => set({ employerName: e.target.value })} />
        </Field>
        {shown("employer_name")}
        <Field label={t("incomeRegime.shortName")}>
          <Input type="text" value={form.shortName} maxLength={40} onChange={(e) => set({ shortName: e.target.value })} />
        </Field>
        {shown("short_name")}
        <Field label={t(isUs ? "incomeRegime.employerEin" : "incomeRegime.employerRut")}>
          <Input type="text" value={form.employerRut} onChange={(e) => set({ employerRut: e.target.value })} />
        </Field>
        {shown("employer_rut")}
        {isUs ? (
          <>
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
            <div>
              <Field label={t("incomeRegime.payAnchorDate")}>
                <Input type="date" value={form.payAnchorDate} onChange={(e) => set({ payAnchorDate: e.target.value })} />
              </Field>
              <p className="muted">{t("incomeRegime.payAnchorHint")}</p>
              {shown("pay_anchor_date")}
            </div>
            {textField("base_salary", t("incomeRegime.annualSalary"), form.baseSalaryText, (v) => set({ baseSalaryText: v }))}
            <Field label={t("incomeRegime.w4Status")}>
              <select value={form.w4Status} onChange={(e) => set({ w4Status: e.target.value as RegimeForm["w4Status"] })}>
                <option value="single">{t("incomeRegime.w4Option.single")}</option>
                <option value="married_jointly">{t("incomeRegime.w4Option.married_jointly")}</option>
              </select>
            </Field>
            <div className={styles.pair}>
              {textField("us_elections.retirement_401k_rate", t("incomeRegime.retirement401kPct"), form.k401PctText, (v) => set({ k401PctText: v }))}
              {textField("us_elections.employer_match_rate", t("incomeRegime.employerMatchPct"), form.matchPctText, (v) => set({ matchPctText: v }))}
            </div>
            <p className="muted">{t("incomeRegime.perPeriodHint")}</p>
            <div className={styles.pair}>
              {textField("us_elections.medical", t("incomeRegime.medical"), form.medicalText, (v) => set({ medicalText: v }))}
              {textField("us_elections.dental_vision", t("incomeRegime.dentalVision"), form.dentalVisionText, (v) => set({ dentalVisionText: v }))}
              {textField("us_elections.hsa", t("incomeRegime.hsa"), form.hsaText, (v) => set({ hsaText: v }))}
            </div>
          </>
        ) : (
          <>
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
              <div key={l.id} className={styles.lineRow}>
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
                    <span data-focus-label="">{t("incomeRegime.taxable")}</span>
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
          </>
        )}

        <h4>{t("incomeRegime.preview")}</h4>
        {preview?.usPays ? (
          <UsRegimePaysView pays={preview.usPays} error={preview.error} />
        ) : preview?.simulated ? (
          <SimulatedPayslipView payslip={preview.simulated} expectedOn={preview.expectedOn} />
        ) : preview?.error ? (
          <p className="muted">{regimeSimulationErrorLine(t, preview.error.code)}</p>
        ) : preview ? (
          <p className="muted">{t("incomeRegime.noSalaryThisMonth")}</p>
        ) : (
          <p className="muted">{t("incomeRegime.previewPending")}</p>
        )}

        {generalError ? <p className="error">{generalError}</p> : null}
        <div className={styles.actions} data-form-actions="">
          <Button data-default="" disabled={save.isPending || blockedByFunds} onClick={onSave}>
            {save.isPending ? t("incomeRegime.saving") : t("incomeRegime.save")}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    </ModalDrawer>
  );
}
