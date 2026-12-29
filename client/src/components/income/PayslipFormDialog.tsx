import { useId, useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type { PayslipConfirm, PayslipPageAnswer, PayslipPageDraft, PayslipProblem } from "nw-tracker-contracts/payslipUpload";
import { formatPayslipPesos } from "../../formatNative";
import { useTranslation } from "../../i18n";
import { afpDisplayName } from "../../incomeRegimeForm";
import {
  emptyPayslipForm,
  HEALTH_PROVIDERS,
  isPayslipKind,
  newPayslipLine,
  PAYSLIP_KINDS,
  payslipFormOfDraft,
  payslipFormToBody,
  payslipSums,
  PENSION_FUNDS,
  withLineKind,
  type PayslipFormField,
  type PayslipFormLine,
  type PayslipFormState,
  type PayslipSide,
} from "../../payslipForm";
import { useConfirmPayslipMutation, useIncomeRegimes } from "../../queries/hooks";
import { ModalDrawer } from "../ui/ModalDrawer";
import styles from "./PayslipIntake.module.css";

type T = (key: string, opts?: Record<string, unknown>) => string;

/** A problem as a sentence: its lines' labels, or which figures do not add up. */
export function payslipProblemText(t: T, { code, items }: PayslipProblem): string {
  const named = code === "sums" ? items.map((i) => t(`payslipIntake.figures.${i}`, { defaultValue: i })) : items;
  return t(`payslipIntake.problems.${code}`, { items: named.join(", ") });
}

/**
 * A payslip as a form: what was read of a PDF with what does not hold, or a blank one to type. It books only when its
 * lines add up to the figures stated, which it says while they are typed. Mount it to open it: its state is its own.
 */
export function PayslipFormDialog({ draft: opened, onClose, onBooked }: { draft: PayslipPageDraft | null; onClose: () => void; onBooked: (answer: Extract<PayslipPageAnswer, { status: "booked" }>) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const confirm = useConfirmPayslipMutation();
  const publishedFunds = useIncomeRegimes().data?.pension_funds ?? [];
  // The last answer's draft: a form sent back says what the service still holds against it.
  const [draft, setDraft] = useState(opened);
  const [form, setForm] = useState<PayslipFormState>(() => (opened ? payslipFormOfDraft(opened) : emptyPayslipForm()));
  const [sameMonth, setSameMonth] = useState<NonNullable<PayslipConfirm["same_month"]> | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const result = payslipFormToBody(form, t);
  const errors = result.ok ? {} : result.errors;
  const sums = payslipSums(form);
  const conflict = draft?.same_month ?? null;
  const needsChoice = conflict !== null && sameMonth === null;

  const set = (patch: Partial<PayslipFormState>) => {
    confirm.reset();
    setForm((f) => ({ ...f, ...patch }));
  };
  const setLine = (key: number, change: (l: PayslipFormLine) => PayslipFormLine) => {
    confirm.reset();
    setForm((f) => ({ ...f, lines: f.lines.map((l) => (l.key === key ? change(l) : l)) }));
  };
  const save = () => {
    setSubmitted(true);
    if (!result.ok || needsChoice) return;
    confirm.mutate(
      { id: opened?.id ?? null, form: result.body, ...(sameMonth ? { same_month: sameMonth } : {}) },
      {
        onSuccess: (answer) => {
          if (answer.status === "booked") onBooked(answer);
          else if (answer.status === "review") {
            setDraft(answer.draft);
            setSameMonth(null);
            setSubmitted(false);
          }
        },
      }
    );
  };

  const shown = (field: PayslipFormField) =>
    submitted && errors[field] ? (
      <p id={`${id}-${field}`} className={`error ${styles.fieldError}`}>
        {errors[field]}
      </p>
    ) : null;
  const invalid = (field: PayslipFormField) => (submitted && errors[field] ? { "aria-invalid": true, "aria-describedby": `${id}-${field}` } : {});
  const amountField = (field: PayslipFormField, label: string, value: string, onChange: (v: string) => void) => (
    <div>
      <Field label={label}>
        <Input type="text" inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} {...invalid(field)} />
      </Field>
      {shown(field)}
    </div>
  );
  const options = (known: readonly string[], held: string) => [...new Set([...known, ...(held === "" ? [] : [held])])].sort();

  const lineGroup = (side: PayslipSide) => (
    <fieldset className={styles.group}>
      <legend>{t(`payslipIntake.side.${side}`)}</legend>
      {form.lines
        .filter((l) => l.side === side)
        .map((l) => (
          <div key={l.key} className={styles.line}>
            <div>
              <Field label={t("payslipIntake.lineLabel")}>
                <Input type="text" value={l.label} maxLength={200} onChange={(e) => setLine(l.key, (x) => ({ ...x, label: e.target.value }))} {...invalid(`line.${l.key}.label`)} />
              </Field>
              {shown(`line.${l.key}.label`)}
            </div>
            {amountField(`line.${l.key}.amount`, t("payslipIntake.lineAmount"), l.amountText, (v) => setLine(l.key, (x) => ({ ...x, amountText: v })))}
            <div>
              <Field label={t("payslipIntake.lineKind")}>
                <select value={l.kind} onChange={(e) => setLine(l.key, (x) => withLineKind(x, isPayslipKind(e.target.value) ? e.target.value : ""))} {...invalid(`line.${l.key}.kind`)}>
                  <option value="">{t("payslipIntake.kindPick")}</option>
                  {PAYSLIP_KINDS[side].map((k) => (
                    <option key={k} value={k}>
                      {t(`payslipIntake.kind.${k}`)}
                    </option>
                  ))}
                </select>
              </Field>
              {shown(`line.${l.key}.kind`)}
            </div>
            <Button variant="secondary" size="sm" aria-label={t("payslipIntake.removeLineNamed", { label: l.label })} onClick={() => set({ lines: form.lines.filter((x) => x.key !== l.key) })}>
              {t("payslipIntake.removeLine")}
            </Button>
          </div>
        ))}
      <div className={styles.actions}>
        <Button variant="secondary" size="sm" onClick={() => set({ lines: [...form.lines, newPayslipLine(side)] })}>
          {t(`payslipIntake.addLine.${side}`)}
        </Button>
      </div>
    </fieldset>
  );

  const problems = (draft?.problems ?? []).filter((p) => p.code !== "same_month");
  const deposit = draft?.deposit;

  return (
    <ModalDrawer open onClose={onClose} title={t(opened ? "payslipIntake.titleReview" : "payslipIntake.titleType")} closeAriaLabel={t("common.close")}>
      <div className={styles.form}>
        {problems.length > 0 ? (
          <div role="status">
            <p>{t("payslipIntake.whyReview")}</p>
            <ul>
              {problems.map((p) => (
                <li key={p.code}>{payslipProblemText(t, p)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {deposit ? <p>{t("payslipIntake.deposit", { date: deposit.received_on, amount: formatPayslipPesos(deposit.amount) })}</p> : null}

        <div className={styles.fields}>
          <div>
            <Field label={t("payslipIntake.month")}>
              <Input type="text" placeholder="2026-03" maxLength={7} value={form.periodMonth} onChange={(e) => set({ periodMonth: e.target.value.trim() })} {...invalid("period_month")} />
            </Field>
            {shown("period_month")}
          </div>
          <Field label={t("payslipIntake.type")}>
            <select value={form.kind} onChange={(e) => set({ kind: e.target.value === "severance" ? "severance" : "salary" })}>
              <option value="salary">{t("payslipIntake.typeOption.salary")}</option>
              <option value="severance">{t("payslipIntake.typeOption.severance")}</option>
            </select>
          </Field>
          <div>
            <Field label={t("payslipIntake.employer")}>
              <Input type="text" value={form.employerName} maxLength={200} onChange={(e) => set({ employerName: e.target.value })} {...invalid("employer_name")} />
            </Field>
            {shown("employer_name")}
          </div>
          <div>
            <Field label={t("payslipIntake.employerRut")}>
              <Input type="text" value={form.employerRut} onChange={(e) => set({ employerRut: e.target.value })} {...invalid("employer_rut")} />
            </Field>
            {shown("employer_rut")}
          </div>
          <div>
            <Field label={t("payslipIntake.pensionFund")}>
              <select value={form.pensionFund} onChange={(e) => set({ pensionFund: e.target.value })} {...invalid("pension_fund")}>
                <option value="">{t("payslipIntake.none")}</option>
                {options([...PENSION_FUNDS, ...publishedFunds], form.pensionFund).map((k) => (
                  <option key={k} value={k}>
                    {afpDisplayName(k)}
                  </option>
                ))}
              </select>
            </Field>
            {shown("pension_fund")}
          </div>
          <Field label={t("payslipIntake.health")}>
            <select value={form.healthProvider} onChange={(e) => set({ healthProvider: e.target.value })}>
              <option value="">{t("payslipIntake.none")}</option>
              {options(HEALTH_PROVIDERS, form.healthProvider).map((k) => (
                <option key={k} value={k}>
                  {afpDisplayName(k)}
                </option>
              ))}
            </select>
          </Field>
        </div>

        {lineGroup("haber")}
        {lineGroup("descuento")}

        <fieldset className={styles.group}>
          <legend>{t("payslipIntake.printed")}</legend>
          <p className="muted">{t("payslipIntake.printedHint")}</p>
          <div className={styles.fields}>
            {amountField("total_earnings", t("payslipIntake.totalEarnings"), form.totalEarningsText, (v) => set({ totalEarningsText: v }))}
            {amountField("total_deductions", t("payslipIntake.totalDeductions"), form.totalDeductionsText, (v) => set({ totalDeductionsText: v }))}
            {amountField("taxable_base", t("payslipIntake.taxableBase"), form.taxableBaseText, (v) => set({ taxableBaseText: v }))}
            {amountField("net_pay", t("payslipIntake.netPay"), form.netPayText, (v) => set({ netPayText: v }))}
          </div>
        </fieldset>

        <div className={styles.sums} role="status">
          {sums === null ? (
            <p className="muted">{t("payslipIntake.sumsUnread")}</p>
          ) : (
            sums.map(({ figure, lines, stated }) => (
              <p key={figure} className={stated !== null && stated !== lines ? "error" : undefined}>
                {t(`payslipIntake.sum.${figure}`)} <span className="mono">{formatPayslipPesos(lines)}</span>{" "}
                {stated === null
                  ? t(figure === "net" ? "payslipIntake.sumNoNet" : "payslipIntake.sumNotPrinted")
                  : stated === lines
                    ? t("payslipIntake.sumHolds")
                    : t("payslipIntake.sumOff", { stated: formatPayslipPesos(stated), off: formatPayslipPesos(Math.abs(stated - lines)) })}
              </p>
            ))
          )}
        </div>

        {conflict ? (
          <fieldset className={`${styles.group} ${styles.choices}`}>
            <legend>{t("payslipIntake.sameMonth", { net: formatPayslipPesos(conflict.net_pay) })}</legend>
            {(["replace", "add"] as const)
              .filter((c) => c === "add" || conflict.replaceable)
              .map((c) => (
                <label key={c} className={styles.choice}>
                  <input type="radio" name={`${id}-same-month`} checked={sameMonth === c} onChange={() => setSameMonth(c)} />
                  <span data-focus-label="">{t(`payslipIntake.sameMonthOption.${c}`)}</span>
                </label>
              ))}
            {submitted && needsChoice ? <p className={`error ${styles.fieldError}`}>{t("payslipIntake.errors.sameMonth")}</p> : null}
          </fieldset>
        ) : null}

        {draft && draft.not_counted.length > 0 ? (
          <details>
            <summary>{t("payslipIntake.notCounted", { count: draft.not_counted.length })}</summary>
            <ul>
              {draft.not_counted.map((n) => (
                <li key={`${n.why} ${n.label} ${n.amount}`}>
                  {n.label} <span className="mono">{formatPayslipPesos(n.amount)}</span> <span className="muted">({t(`payslipIntake.notCountedWhy.${n.why}`)})</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <div role="alert">
          {submitted && !result.ok ? <p className="error">{errors.sums ?? t("payslipIntake.errors.fields")}</p> : null}
          {confirm.error instanceof Error ? <p className="error">{confirm.error.message}</p> : null}
        </div>
        <div className={styles.actions} data-form-actions="">
          <Button data-default="" disabled={confirm.isPending} onClick={save}>
            {confirm.isPending ? t("payslipIntake.saving") : t("payslipIntake.save")}
          </Button>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    </ModalDrawer>
  );
}
