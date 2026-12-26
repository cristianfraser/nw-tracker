import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { LOAN_PAYMENT_TYPES, OUTSIDE_BALANCE_ANSWERS, type OutsideBalanceAnswer } from "nw-tracker-contracts/dto/apiConstants";
import type { LoanFieldsBody, LoanLenderCreditBody } from "nw-tracker-contracts/requests/mortgage";
import { api, type LoanPrepaymentRef } from "../../api";
import { cn } from "../../cn";
import { formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { queryKeys } from "../../queries/keys";
import { invalidateResources, resources } from "../../queries/resources";
import type { LoanCapitalProposalDto, LoanFillStopDto, LoanGraceProposalDto, LoanOutdatedPaymentDto, Money, MortgageCompletenessEntryDto } from "../../types";
import { useFormCheck } from "../ui/formCheck";
import panel from "../panel/PanelForm.module.css";
import styles from "./LoanBankPayments.module.css";
import { mortgageFieldNames } from "./mortgageFieldNames";
import { PREPAYMENT_SPLIT, prepaymentSettlement, type PrepaymentFigure } from "./prepaymentSettlement";

/** The loan's own fields a person can state, and the request's key of each. */
const TYPED_FIELDS = [
  { field: "loan.payment_type", key: "payment_type", kind: "choice" },
  { field: "loan.agreed_payment", key: "agreed_payment_loan", kind: "number" },
  { field: "loan.cuota_day", key: "cuota_day", kind: "number" },
  { field: "loan.grace_cuotas", key: "grace_cuotas", kind: "number" },
  { field: "loan.first_cuota_number", key: "first_cuota_number", kind: "number" },
  { field: "loan.charged_outside_balance", key: "charged_outside_balance_loan", kind: "number" },
  { field: "loan.outside_balance_owed", key: "outside_balance_owed", kind: "choice" },
  { field: "loan.balance_after_grace", key: "balance_after_grace_loan", kind: "number" },
  { field: "loan.first_cuota_on", key: "first_cuota_on", kind: "day" },
  { field: "loan.term_cuotas", key: "term_cuotas", kind: "number" },
  { field: "loan.annual_rate", key: "annual_rate", kind: "percent" },
  { field: "loan.life_insurance_factor", key: "life_insurance_factor", kind: "percent" },
] as const satisfies readonly { field: string; key: keyof LoanFieldsBody; kind: string }[];
type TypedField = (typeof TYPED_FIELDS)[number];

/** The fields typed in the loan's currency, which their label names. */
const AMOUNT_FIELDS: readonly TypedField["field"][] = ["loan.balance_after_grace", "loan.charged_outside_balance", "loan.agreed_payment"];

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
      {entry.stop?.proposal ? <CapitalProposal key={`${entry.stop.proposal.id}:${entry.stop.proposal.capital.value}`} accountId={accountId} proposal={entry.stop.proposal} onDone={done} /> : null}
      {entry.outdated_payment ? <OutdatedPayment key={`${entry.outdated_payment.prepaid_on}:${entry.outdated_payment.proposal?.payment.value}`} accountId={accountId} ask={entry.outdated_payment} onDone={done} /> : null}
      {entry.grace_proposal ? <GraceProposal key={JSON.stringify(entry.grace_proposal)} accountId={accountId} proposal={entry.grace_proposal} onDone={done} /> : null}
      {entry.missing_required.length > 0 ? (
        <p>{t("accountDetail.depto.loanData.missing", { fields: mortgageFieldNames(t, entry.missing_required) })}</p>
      ) : entry.stop || entry.outdated_payment || entry.grace_proposal || needed.length > 0 ? null : (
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
      <TypedPrepayments accountId={accountId} entry={entry} payCurrency={payCurrency} onDone={done} />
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
      <LenderCredits accountId={accountId} entry={entry} onDone={done} />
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
        paid: stop.proposal ? formatMoney(stop.proposal.amount) : "",
      })}
    </p>
  );
}

/** What a prepayment took off the debt, worked out by the app: a yes, or the person's own figure. */
function CapitalProposal({ accountId, proposal, onDone }: { accountId: number; proposal: LoanCapitalProposalDto; onDone: () => void }) {
  const { t } = useTranslation();
  return (
    <div className={cn(styles.block, styles.stack)}>
      <p>
        {t("accountDetail.depto.loanData.proposal.writes", {
          n: proposal.writes.payments,
          until: proposal.writes.until_on,
          balance: formatMoney(proposal.writes.balance),
        })}
      </p>
      {proposal.confirmed_before ? (
        <p className="muted">{t("accountDetail.depto.loanData.proposal.confirmedBefore", { amount: formatMoney(proposal.confirmed_before) })}</p>
      ) : null}
      <FigureAnswer
        proposed={{ value: proposal.capital.value, label: t("accountDetail.depto.loanData.proposal.confirm", { amount: formatMoney(proposal.capital) }) }}
        figureLabel={t("accountDetail.depto.loanData.proposal.figure", { currency: proposal.capital.currency.toUpperCase() })}
        requiredMessage={t("accountDetail.depto.loanData.proposal.figureRequired")}
        send={(capital) => api.answerLoanCapitalFigure(accountId, { id: proposal.id, proposed_loan: proposal.capital.value, capital_loan: capital })}
        onDone={onDone}
      />
    </div>
  );
}

/** A fixed loan's agreed payment is from before a prepayment: the new one as the app works it out, or the lender's own figure. */
function OutdatedPayment({ accountId, ask, onDone }: { accountId: number; ask: LoanOutdatedPaymentDto; onDone: () => void }) {
  const { t } = useTranslation();
  const { proposal } = ask;
  return (
    <div className={cn(styles.block, styles.stack)}>
      <p>{t("accountDetail.depto.loanData.outdatedPayment.ask", { amount: formatMoney(ask.stated), stated: ask.stated_on, prepaid: ask.prepaid_on })}</p>
      <p className="muted">
        {proposal
          ? t("accountDetail.depto.loanData.outdatedPayment.basis", {
              balance: formatMoney(proposal.balance),
              cuotas: proposal.cuotas,
              insurance: formatMoney(proposal.insurance),
            })
          : t("accountDetail.depto.loanData.outdatedPayment.noProposal")}
      </p>
      <FigureAnswer
        proposed={proposal ? { value: proposal.payment.value, label: t("accountDetail.depto.loanData.outdatedPayment.confirm", { amount: formatMoney(proposal.payment) }) } : null}
        figureLabel={t("accountDetail.depto.loanData.outdatedPayment.figure", { currency: ask.stated.currency.toUpperCase() })}
        requiredMessage={t("accountDetail.depto.loanData.outdatedPayment.figureRequired")}
        send={(payment) => api.setLoanFields(accountId, { agreed_payment_loan: payment })}
        onDone={onDone}
      />
    </div>
  );
}

/** What the ledger says of the loan's months of grace and of what its lender charges on beyond its balance: a yes to each, or the person's own; and whether that amount is owed, which it cannot say. */
function GraceProposal({ accountId, proposal: { grace, outside_balance: outside, owed_question: asked }, onDone }: { accountId: number; proposal: LoanGraceProposalDto; onDone: () => void }) {
  const { t } = useTranslation();
  const confirm = useMutation({ mutationFn: (body: LoanFieldsBody) => api.setLoanFields(accountId, body), onSuccess: onDone });
  return (
    <>
      {grace ? (
        <div className={cn(styles.block, styles.stack)}>
          <p>{t(`accountDetail.depto.loanData.graceProposal.${grace.cuotas === 0 ? "none" : "months"}`, { months: grace.cuotas, number: grace.first_cuota_number })}</p>
          <div className={styles.row}>
            <Button
              onClick={() => confirm.mutate({ grace_cuotas: grace.cuotas, ...(grace.cuotas > 0 ? { first_cuota_number: grace.first_cuota_number } : {}) })}
              disabled={confirm.isPending}
            >
              {t(`accountDetail.depto.loanData.graceProposal.${grace.cuotas === 0 ? "confirmNone" : "confirmMonths"}`, { months: grace.cuotas })}
            </Button>
          </div>
          {confirm.error ? <p className="error">{confirm.error.message}</p> : null}
        </div>
      ) : null}
      {outside ? (
        <div className={cn(styles.block, styles.stack)}>
          <p>{t(`accountDetail.depto.loanData.outsideProposal.${outside.amount.value === 0 ? "none" : "ask"}`, { amount: formatMoney(outside.amount), cuotas: outside.cuotas })}</p>
          <FigureAnswer
            proposed={outside.amount.value === 0 ? { value: 0, label: t("accountDetail.depto.loanData.outsideProposal.confirmNone") } : null}
            answers={outside.amount.value === 0 ? undefined : <OwedAnswers accountId={accountId} amount={outside.amount} stating onDone={onDone} />}
            figureLabel={t("accountDetail.depto.loanData.outsideProposal.figure", { currency: outside.amount.currency.toUpperCase() })}
            requiredMessage={t("accountDetail.depto.loanData.outsideProposal.figureRequired")}
            zeroAnswers
            send={(amount) => api.setLoanFields(accountId, { charged_outside_balance_loan: amount })}
            onDone={onDone}
          />
        </div>
      ) : null}
      {asked ? (
        <div className={cn(styles.block, styles.stack)}>
          <p>{t("accountDetail.depto.loanData.outsideOwed.ask", { amount: formatMoney(asked) })}</p>
          <OwedAnswers accountId={accountId} amount={asked} onDone={onDone} />
        </div>
      ) : null}
    </>
  );
}

/** Whether the amount charged on beyond the balance is owed, and what each answer does; `stating`: the answer states the amount too. */
function OwedAnswers({ accountId, amount, stating = false, onDone }: { accountId: number; amount: Money; stating?: boolean; onDone: () => void }) {
  const { t } = useTranslation();
  const answer = useMutation({
    mutationFn: (outside_balance_owed: OutsideBalanceAnswer) =>
      api.setLoanFields(accountId, { outside_balance_owed, ...(stating ? { charged_outside_balance_loan: amount.value } : {}) }),
    onSuccess: onDone,
  });
  return (
    <>
      <p>{t("accountDetail.depto.loanData.outsideProposal.owed", { amount: formatMoney(amount) })}</p>
      <div className={styles.row}>
        <Button onClick={() => answer.mutate("owed")} disabled={answer.isPending}>
          {t("accountDetail.depto.loanData.outsideProposal.confirmOwed", { amount: formatMoney(amount) })}
        </Button>
        <Button onClick={() => answer.mutate("not_owed")} disabled={answer.isPending}>
          {t("accountDetail.depto.loanData.outsideProposal.confirmNotOwed")}
        </Button>
      </div>
      {answer.error ? <p className="error">{answer.error.message}</p> : null}
    </>
  );
}

/** The answer to a figure the app proposes: a yes to it (or `answers`, when a yes is not enough), or another one typed. With none proposed, only the typed one. */
function FigureAnswer({
  proposed,
  answers,
  figureLabel,
  requiredMessage,
  zeroAnswers = false,
  send,
  onDone,
}: {
  proposed: { value: number; label: string } | null;
  answers?: ReactNode;
  figureLabel: string;
  requiredMessage: string;
  /** 0 is an answer, not a figure left out. */
  zeroAnswers?: boolean;
  send: (value: number) => Promise<unknown>;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [own, setOwn] = useState<string | null>(proposed || answers ? null : "");
  const answer = useMutation({ mutationFn: send, onSuccess: onDone });
  const saveOwn = useMutation({
    mutationFn: async () => {
      const typed = parseNumberInputOrThrow(own ?? "");
      if (typed == null || typed < 0 || (typed === 0 && !zeroAnswers)) throw new Error(requiredMessage);
      await answer.mutateAsync(typed);
    },
  });
  const busy = answer.isPending || saveOwn.isPending;
  const error = saveOwn.error ?? answer.error;
  return (
    <>
      {answers}
      {proposed || answers ? (
        <div className={styles.row}>
          {proposed ? (
            <Button onClick={() => answer.mutate(proposed.value)} disabled={busy}>
              {proposed.label}
            </Button>
          ) : null}
          {own == null ? (
            <Button onClick={() => setOwn("")} disabled={busy}>
              {t("accountDetail.depto.loanData.proposal.other")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {own == null ? null : (
        <form
          className={panel.form}
          onSubmit={(e) => {
            e.preventDefault();
            saveOwn.mutate();
          }}
        >
          <label className={cn(panel.field, panel.fieldWide)}>
            <span className="muted">{figureLabel}</span>
            <input type="text" inputMode="decimal" value={own} onChange={(e) => setOwn(e.target.value)} />
          </label>
          <div className={panel.actions}>
            <Button type="submit" disabled={busy}>
              {t("accountDetail.depto.loanData.save")}
            </Button>
          </div>
        </form>
      )}
      {error ? <p className="error">{error.message}</p> : null}
    </>
  );
}

/** The prepayments the person typed, the ones that wait and the ones in the ledger: each corrected in place or removed. */
function TypedPrepayments({ accountId, entry, payCurrency, onDone }: { accountId: number; entry: MortgageCompletenessEntryDto; payCurrency: string; onDone: () => void }) {
  const { t } = useTranslation();
  const waiting = entry.typed_prepayments.map((p) => ({ ...p, at: { waiting: p.id }, fixed: p.of_bank_movement, linked: false }));
  const recorded = entry.recorded_prepayments.map((p) => ({ ...p, at: { recorded: p.movement_id }, fixed: p.bank_linked, linked: p.bank_linked }));
  return (
    <>
      {[{ title: "typedTitle", rows: waiting } as const, { title: "recordedTitle", rows: recorded } as const].map(({ title, rows }) =>
        rows.length === 0 ? null : (
          <div key={title} className={styles.block}>
            <h3>{t(`accountDetail.depto.loanData.${title}`)}</h3>
            <ul className={styles.rows}>
              {rows.map((p) => (
                <TypedPrepayment key={JSON.stringify([p.at, p.paid_on, p.amount, p.balance_after, p.split])} accountId={accountId} prepayment={p} payCurrency={payCurrency} onDone={onDone} />
              ))}
            </ul>
          </div>
        )
      )}
    </>
  );
}

type TypedPrepaymentRow = {
  at: LoanPrepaymentRef;
  paid_on: string;
  amount: Money;
  balance_after: Money | null;
  split: Record<(typeof PREPAYMENT_SPLIT)[number], number> | null;
  /** Its day and amount are a bank movement's. */
  fixed: boolean;
  linked: boolean;
};

function TypedPrepayment({ accountId, prepayment: p, payCurrency, onDone }: { accountId: number; prepayment: TypedPrepaymentRow; payCurrency: string; onDone: () => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const drop = useMutation({ mutationFn: () => api.dropLoanPrepayment(accountId, p.at), onSuccess: onDone });
  return (
    <li>
      <div className={styles.row}>
        <span className={styles.text}>
          {t("accountDetail.depto.loanData.typedRow", { date: p.paid_on, amount: formatMoney(p.amount) })}
          {p.balance_after ? <span className="muted"> · {t("accountDetail.depto.loanData.typedBalance", { amount: formatMoney(p.balance_after) })}</span> : null}
          {p.linked ? <span className="muted"> · {t("accountDetail.depto.loanData.bankLinked")}</span> : null}
        </span>
        <span className={styles.row}>
          {p.fixed ? null : (
            <Button onClick={() => setEditing(!editing)} aria-expanded={editing}>
              {t(`accountDetail.depto.loanData.${editing ? "cancel" : "correct"}`)}
            </Button>
          )}
          {p.linked ? null : (
            <Button onClick={() => drop.mutate()} disabled={drop.isPending}>
              {t("accountDetail.depto.loanData.remove")}
            </Button>
          )}
        </span>
      </div>
      {drop.error ? <p className="error">{drop.error.message}</p> : null}
      {editing ? <PrepaymentForm accountId={accountId} payCurrency={payCurrency} correcting={p} onDone={onDone} /> : null}
    </li>
  );
}

/** The lender's credit the loan was matched with, and the ones a person said are not its: either answer can be taken back. */
function LenderCredits({ accountId, entry, onDone }: { accountId: number; entry: MortgageCompletenessEntryDto; onDone: () => void }) {
  const { t } = useTranslation();
  const answer = useMutation({ mutationFn: (body: LoanLenderCreditBody) => api.answerLoanLenderCredit(accountId, body), onSuccess: onDone });
  const rows = [
    ...(entry.credit ? [{ credit: entry.credit, own: true }] : []),
    // One credit at a time names a loan.
    ...(entry.credit ? [] : entry.refused_credits.map((credit) => ({ credit, own: false }))),
  ];
  if (rows.length === 0) return null;
  return (
    <details>
      <summary>{t("accountDetail.depto.loanData.creditTitle")}</summary>
      <ul className={cn(styles.rows, styles.form)}>
        {rows.map(({ credit, own }) => (
          <li key={`${credit.lender}:${credit.credit_number}`} className={styles.row}>
            <span className={styles.text}>{t(`accountDetail.depto.loanData.${own ? "creditOwn" : "creditRefused"}`, { lender: credit.lender, number: credit.credit_number })}</span>
            <Button onClick={() => answer.mutate({ ...credit, is_the_loans: !own })} disabled={answer.isPending}>
              {t(`accountDetail.depto.loanData.${own ? "creditRefuse" : "creditAccept"}`)}
            </Button>
          </li>
        ))}
      </ul>
      {answer.error ? <p className="error">{answer.error.message}</p> : null}
    </details>
  );
}

/** What a field with set answers offers, no answer first. */
function choicesOf(t: TFunction, field: "loan.payment_type" | "loan.outside_balance_owed"): { value: string; label: string }[] {
  return field === "loan.payment_type"
    ? [{ value: "", label: t("accountDetail.depto.loanData.paymentType.none") }, ...LOAN_PAYMENT_TYPES.map((v) => ({ value: v, label: t(`accountDetail.depto.loanData.paymentType.${v}`) }))]
    : [{ value: "", label: t("accountDetail.depto.loanData.outsideOwed.none") }, ...OUTSIDE_BALANCE_ANSWERS.map((v) => ({ value: v, label: t(`accountDetail.depto.loanData.outsideOwed.${v}`) }))];
}

function LoanFieldsForm({ accountId, entry, onDone }: { accountId: number; entry: MortgageCompletenessEntryDto; onDone: () => void }) {
  const { t } = useTranslation();
  // What a lender states is not asked: only what nobody states, or what the person typed.
  const shown = TYPED_FIELDS.filter(({ field }) => {
    const status = entry.fields.find((f) => f.field === field);
    return status != null && (status.status === "missing" || status.sources.every((s) => s === "manual"));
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
        if (f.kind === "day" || f.kind === "choice") body[f.key] = text === "" ? null : text;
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
    return AMOUNT_FIELDS.includes(f.field) && entry.loan_currency ? `${name} (${entry.loan_currency.toUpperCase()})` : name;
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
          {f.kind === "choice" ? (
            <select value={texts[f.field] ?? onFile(f)} onChange={(e) => setTexts((all) => ({ ...all, [f.field]: e.target.value }))}>
              {choicesOf(t, f.field).map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          ) : (
            <input
              type={f.kind === "day" ? "date" : "text"}
              inputMode={f.kind === "day" ? undefined : "decimal"}
              value={texts[f.field] ?? onFile(f)}
              onChange={(e) => setTexts((all) => ({ ...all, [f.field]: e.target.value }))}
            />
          )}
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

/** The figures on file of a prepayment, as the form's texts. */
function figureTexts(p: TypedPrepaymentRow | undefined): Partial<Record<PrepaymentFigure, string>> {
  return {
    ...(p?.balance_after ? { balance: formatNumberInput(p.balance_after.value) } : {}),
    ...(p?.split ? Object.fromEntries(PREPAYMENT_SPLIT.map((f) => [f, formatNumberInput(p.split?.[f] ?? 0)])) : {}),
  };
}

/** A prepayment no bank movement on file shows: its day, its amount, and what the lender says of it. `correcting`: the one it takes the place of. */
function PrepaymentForm({ accountId, payCurrency, correcting, onDone }: { accountId: number; payCurrency: string; correcting?: TypedPrepaymentRow; onDone: () => void }) {
  const { t } = useTranslation();
  const formCheck = useFormCheck();
  const [paidOn, setPaidOn] = useState(correcting?.paid_on ?? "");
  const [amount, setAmount] = useState(correcting ? formatNumberInput(correcting.amount.value) : "");
  const [figures, setFigures] = useState(() => figureTexts(correcting));
  const add = useMutation({
    mutationFn: async () => {
      const paid = parseNumberInputOrThrow(amount);
      if (paid == null || !(paid > 0)) throw new Error(t("accountDetail.depto.loanData.amountRequired"));
      const settlement = prepaymentSettlement(figures, false, true);
      if (!settlement.ok) throw new Error("message" in settlement ? settlement.message : t("accountDetail.depto.bank.capital.splitIncomplete"));
      const body = { paid_on: paidOn, amount_pay: paid, ...settlement.body };
      return correcting ? api.correctLoanPrepayment(accountId, correcting.at, body) : api.addLoanPrepayment(accountId, body);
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
      <p className={cn("muted", panel.line)}>{t(`accountDetail.depto.loanData.${correcting ? "correctNote" : "prepaymentNote"}`)}</p>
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
          {t(`accountDetail.depto.loanData.${correcting ? "save" : "add"}`)}
        </Button>
      </div>
      {add.error ? <p className={cn("error", panel.line)}>{add.error.message}</p> : null}
    </form>
  );
}
