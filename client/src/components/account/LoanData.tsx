import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import type { LoanFieldsBody } from "nw-tracker-contracts/requests/mortgage";
import { api } from "../../api";
import { cn } from "../../cn";
import { formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { queryKeys } from "../../queries/keys";
import { invalidateResources, resources } from "../../queries/resources";
import type { LoanFillStopDto, MortgageCompletenessEntryDto } from "../../types";
import { useFormCheck } from "../ui/formCheck";
import panel from "../panel/PanelForm.module.css";
import styles from "./LoanBankPayments.module.css";
import { mortgageFieldNames } from "./mortgageFieldNames";
import { PREPAYMENT_SPLIT, prepaymentSettlement, type PrepaymentFigure } from "./prepaymentSettlement";

/** The loan's own fields a person can state, and the request's key of each. */
const TYPED_FIELDS = [
  { field: "loan.balance_after_grace", key: "balance_after_grace_loan", kind: "number" },
  { field: "loan.first_cuota_on", key: "first_cuota_on", kind: "day" },
  { field: "loan.term_cuotas", key: "term_cuotas", kind: "number" },
  { field: "loan.annual_rate", key: "annual_rate", kind: "percent" },
  { field: "loan.life_insurance_factor", key: "life_insurance_factor", kind: "percent" },
] as const satisfies readonly { field: string; key: keyof LoanFieldsBody; kind: string }[];
type TypedField = (typeof TYPED_FIELDS)[number];

/** The label of a field typed as a percentage. */
const PERCENT_LABELS = {
  "loan.annual_rate": "accountDetail.depto.loanData.ratePercent",
  "loan.life_insurance_factor": "accountDetail.depto.loanData.lifeInsurancePercent",
} as const;

/** A rate is stored as a fraction and typed as a percentage; rounded, so 0.07 reads 7. */
const percentOf = (fraction: number) => Math.round(fraction * 1e10) / 1e8;

/**
 * What a loan has and lacks of the mortgage field set (server `mortgageCompleteness.ts`): the required
 * fields missing by name, where its lender's payments stop and what would continue them, and the
 * inputs for what no document states. Said by the server; this only picks and formats.
 */
export function LoanData({ accountId, payCurrency }: { accountId: number; payCurrency: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data, error } = useQuery({ queryKey: queryKeys.mortgageCompleteness(), queryFn: api.mortgageCompleteness });
  const entry = data?.entries.find((e) => e.loan_account_id === accountId);
  const done = () =>
    void invalidateResources(
      queryClient,
      resources.accountPage(accountId),
      resources.loanBenchmarks(),
      [{ queryKey: queryKeys.loanCuotaAll(accountId) }],
      resources.dashboardAndNav()
    );

  if (error) return <p className="error">{t("accountDetail.depto.loanData.loadFailed", { error: error.message })}</p>;
  if (!entry) return null;
  const optional = entry.fields.filter((f) => !f.required && f.status === "missing" && f.needed_for.length === 0).map((f) => f.field);
  const needed = entry.fields.filter((f) => f.needed_for.length > 0);
  return (
    <div className={styles.stack}>
      {entry.stop ? <StopText stop={entry.stop} /> : null}
      {entry.missing_required.length > 0 ? (
        <p>{t("accountDetail.depto.loanData.missing", { fields: mortgageFieldNames(t, entry.missing_required) })}</p>
      ) : entry.stop || needed.length > 0 ? null : (
        <p>{t("accountDetail.depto.loanData.complete")}</p>
      )}
      {needed.map((f) => (
        <p key={f.field}>
          {t("accountDetail.depto.loanData.neededFor", {
            field: mortgageFieldNames(t, [f.field]),
            figures: f.needed_for.map((g) => t(`accountDetail.depto.loanData.figure.${g}`)).join(", "),
          })}
        </p>
      ))}
      <TypedPrepayments accountId={accountId} entry={entry} onDone={done} />
      <details open={entry.stop?.kind === "grace" || needed.length > 0}>
        <summary>{t("accountDetail.depto.loanData.editTitle")}</summary>
        {optional.length > 0 ? (
          <p className="muted">{t("accountDetail.depto.loanData.missingOptional", { fields: mortgageFieldNames(t, optional) })}</p>
        ) : null}
        {/* A saved value is the new starting point of its input. */}
        <LoanFieldsForm key={JSON.stringify(entry.typed)} accountId={accountId} entry={entry} onDone={done} />
      </details>
      <details>
        <summary>{t("accountDetail.depto.loanData.prepaymentTitle")}</summary>
        <PrepaymentForm accountId={accountId} payCurrency={payCurrency} onDone={done} />
      </details>
    </div>
  );
}

function StopText({ stop }: { stop: LoanFillStopDto }) {
  const { t } = useTranslation();
  const key = stop.kind === "grace" && stop.amount != null ? "graceAmount" : stop.kind;
  return (
    <p>
      {t(`accountDetail.depto.loanData.stop.${key}`, {
        from: stop.from_on,
        to: stop.to_on,
        payment: stop.payment_on ?? "",
        amount: stop.amount == null ? "" : formatMoney({ value: stop.amount, currency: stop.loan_currency }),
        detail: stop.detail ?? "",
      })}
    </p>
  );
}

function TypedPrepayments({ accountId, entry, onDone }: { accountId: number; entry: MortgageCompletenessEntryDto; onDone: () => void }) {
  const { t } = useTranslation();
  const drop = useMutation({ mutationFn: (id: number) => api.dropLoanPrepayment(accountId, id), onSuccess: onDone });
  if (entry.typed_prepayments.length === 0) return null;
  return (
    <div className={styles.block}>
      <h3>{t("accountDetail.depto.loanData.typedTitle")}</h3>
      <ul className={styles.rows}>
        {entry.typed_prepayments.map((p) => (
          <li key={p.id} className={styles.row}>
            <span className={styles.text}>
              {t("accountDetail.depto.loanData.typedRow", { date: p.paid_on, amount: formatMoney(p.amount) })}
              {p.balance_after ? (
                <span className="muted"> · {t("accountDetail.depto.loanData.typedBalance", { amount: formatMoney(p.balance_after) })}</span>
              ) : null}
            </span>
            <Button onClick={() => drop.mutate(p.id)} disabled={drop.isPending}>
              {t("accountDetail.depto.loanData.remove")}
            </Button>
          </li>
        ))}
      </ul>
      {drop.error ? <p className="error">{drop.error.message}</p> : null}
    </div>
  );
}

function LoanFieldsForm({ accountId, entry, onDone }: { accountId: number; entry: MortgageCompletenessEntryDto; onDone: () => void }) {
  const { t } = useTranslation();
  // What a lender states is not asked: only what nobody states, or what the person typed.
  const shown = TYPED_FIELDS.filter(({ field }) => {
    const status = entry.fields.find((f) => f.field === field);
    return status?.status === "missing" || status?.sources.every((s) => s === "manual");
  });
  const onFile = (f: TypedField): string => {
    const value = entry.typed.find((v) => v.field === f.field)?.value;
    if (value == null) return "";
    if (typeof value === "string") return value;
    return formatNumberInput(f.kind === "percent" ? percentOf(value) : value);
  };
  const [texts, setTexts] = useState<Partial<Record<TypedField["field"], string>>>({});
  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, string | number | null> = {};
      for (const f of shown) {
        const text = texts[f.field];
        if (text === undefined || text === onFile(f)) continue;
        if (f.kind === "day") body[f.key] = text === "" ? null : text;
        else {
          const n = parseNumberInputOrThrow(text);
          body[f.key] = n != null && f.kind === "percent" ? Math.round(n * 1e8) / 1e10 : n;
        }
      }
      return api.setLoanFields(accountId, body satisfies LoanFieldsBody);
    },
    onSuccess: onDone,
  });
  const labelOf = (f: TypedField): string => {
    if (f.kind === "percent") return t(PERCENT_LABELS[f.field]);
    const name = t(`mortgageFields.${f.field}`);
    return f.field === "loan.balance_after_grace" && entry.loan_currency ? `${name} (${entry.loan_currency.toUpperCase()})` : name;
  };
  if (shown.length === 0) return null;
  return (
    <form
      className={cn(panel.form, styles.form)}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      {shown.map((f) => (
        <label key={f.field} className={cn(panel.field, panel.fieldWide)}>
          <span className={cn("muted", styles.label)}>{labelOf(f)}</span>
          <input
            type={f.kind === "day" ? "date" : "text"}
            inputMode={f.kind === "day" ? undefined : "decimal"}
            value={texts[f.field] ?? onFile(f)}
            onChange={(e) => setTexts((all) => ({ ...all, [f.field]: e.target.value }))}
          />
        </label>
      ))}
      <div className={panel.actions}>
        <Button type="submit" disabled={save.isPending || Object.keys(texts).length === 0}>
          {t("accountDetail.depto.loanData.save")}
        </Button>
      </div>
      {save.error ? <p className={cn("error", panel.line)}>{save.error.message}</p> : null}
    </form>
  );
}

/** A prepayment no bank movement on file shows: its day, its amount, and what the lender says of it. */
function PrepaymentForm({ accountId, payCurrency, onDone }: { accountId: number; payCurrency: string; onDone: () => void }) {
  const { t } = useTranslation();
  const formCheck = useFormCheck();
  const [paidOn, setPaidOn] = useState("");
  const [amount, setAmount] = useState("");
  const [figures, setFigures] = useState<Partial<Record<PrepaymentFigure, string>>>({});
  const add = useMutation({
    mutationFn: async () => {
      const paid = parseNumberInputOrThrow(amount);
      if (paid == null || !(paid > 0)) throw new Error(t("accountDetail.depto.loanData.amountRequired"));
      const settlement = prepaymentSettlement(figures, false, true);
      if (!settlement.ok) throw new Error("message" in settlement ? settlement.message : t("accountDetail.depto.bank.capital.splitIncomplete"));
      return api.addLoanPrepayment(accountId, { paid_on: paidOn, amount_pay: paid, ...settlement.body });
    },
    onSuccess: () => {
      setPaidOn("");
      setAmount("");
      setFigures({});
      onDone();
    },
  });
  return (
    <form
      className={cn(panel.form, styles.form)}
      noValidate={formCheck.noValidate}
      onSubmit={(e) => {
        e.preventDefault();
        if (formCheck.check(e.currentTarget)) add.mutate();
      }}
    >
      <p className={cn("muted", panel.line)}>{t("accountDetail.depto.loanData.prepaymentNote")}</p>
      <label className={panel.field}>
        <span className="muted">{t("accountDetail.depto.loanData.paidOn")}</span>
        <input type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} required />
      </label>
      <label className={panel.field}>
        <span className="muted">{t("accountDetail.depto.loanData.amount", { currency: payCurrency.toUpperCase() })}</span>
        <input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
      </label>
      {(["balance", ...PREPAYMENT_SPLIT] as const).map((f) => (
        <label key={f} className={panel.field}>
          <span className="muted">{t(`accountDetail.depto.bank.capital.figure.${f}`)}</span>
          <input type="text" inputMode="decimal" value={figures[f] ?? ""} onChange={(e) => setFigures((all) => ({ ...all, [f]: e.target.value }))} />
        </label>
      ))}
      <div className={panel.actions}>
        <Button type="submit" disabled={add.isPending}>
          {t("accountDetail.depto.loanData.add")}
        </Button>
      </div>
      {add.error ? <p className={cn("error", panel.line)}>{add.error.message}</p> : null}
    </form>
  );
}
