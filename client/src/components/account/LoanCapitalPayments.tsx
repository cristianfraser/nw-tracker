import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { api } from "../../api";
import { formatMoney } from "../../format";
import type { LoanCapitalDebitDto, LoanCapitalPaymentName, LoanCapitalPaymentsDto } from "../../types";
import styles from "./LoanBankPayments.module.css";
import { PREPAYMENT_SPLIT, prepaymentSettlement, type PrepaymentFigure } from "./prepaymentSettlement";

/**
 * A loan's down payment and prepayments at the bank (server `loanCapitalPayments.ts`): what the
 * person has to confirm, the prepayments whose split waits, and what is linked. Part of
 * `LoanBankPayments`, with its one row list at every width.
 */
export function LoanCapitalPayments({ accountId, capital, onDone }: { accountId: number; capital: LoanCapitalPaymentsDto; onDone: () => void }) {
  const { t } = useTranslation();
  const [figures, setFigures] = useState<Record<string, Partial<Record<PrepaymentFigure, string>>>>({});
  const [error, setError] = useState<string | null>(null);
  const write = useMutation({
    mutationFn: (send: () => Promise<{ ok: boolean }>) => send(),
    onSuccess: () => {
      setError(null);
      onDone();
    },
    onError: (e: Error) => setError(e.message),
  });
  const busy = write.isPending;

  const nameOf = (p: LoanCapitalPaymentName): string => {
    if (p.kind === "down_payment") return t("accountDetail.depto.bank.capital.downPayment");
    return p.number == null ? t("accountDetail.depto.bank.capital.prepayment") : t("accountDetail.depto.bank.capital.prepaymentNumber", { n: p.number });
  };
  const debitCells = (d: LoanCapitalDebitDto) => (
    <>
      <span>{d.date}</span>
      <span className={styles.text}>
        {d.merchant}{" "}
        <span className="muted">
          ({d.account_name}
          {d.fee ? ` · ${t("accountDetail.depto.bank.capital.fee", { amount: formatMoney(d.fee) })}` : ""})
        </span>
      </span>
      <span className={styles.amount}>{formatMoney(d.amount)}</span>
    </>
  );
  const save = (key: string, balanceOnFile: boolean) => {
    const settlement = prepaymentSettlement(figures[key] ?? {}, balanceOnFile);
    if (settlement.ok) {
      write.mutate(() => api.settleLoanPrepayment(accountId, { purchase_key: key, ...settlement.body }));
      return;
    }
    if ("message" in settlement) setError(settlement.message);
    else setError(t(settlement.missing === "split" ? "accountDetail.depto.bank.capital.splitIncomplete" : "accountDetail.depto.bank.capital.balanceMissing"));
  };

  return (
    <>
      {capital.suggestions.length > 0 ? (
        <div className={styles.block}>
          <h3>{t("accountDetail.depto.bank.capital.toConfirmTitle")}</h3>
          {capital.suggestions.map((s) => (
            <div key={s.options[0]?.id}>
              <p>
                {t("accountDetail.depto.bank.capital.of", { name: nameOf(s), date: s.paid_on, amount: formatMoney(s.amount) })}
                {s.simulation ? (
                  <span className="muted">
                    {" "}
                    {t("accountDetail.depto.bank.capital.simulation", {
                      date: s.simulation.quoted_on,
                      capital: formatMoney(s.simulation.capital),
                      interest: formatMoney(s.simulation.interest),
                      commission: formatMoney(s.simulation.commission),
                      total: formatMoney(s.simulation.total),
                    })}
                    {s.split_ready ? "" : ` ${t("accountDetail.depto.bank.capital.willWait")}`}
                  </span>
                ) : null}
              </p>
              {s.options.map((o) => (
                <ul key={o.id} className={styles.rows}>
                  {o.debits.map((d) => (
                    <li key={d.purchase_key} className={styles.row}>
                      {debitCells(d)}
                      {d.linked ? <span className="muted">{t("accountDetail.depto.bank.capital.alreadyLinked")}</span> : null}
                    </li>
                  ))}
                  <li className={styles.row}>
                    <Button onClick={() => write.mutate(() => api.answerLoanCapital(accountId, { id: o.id, answer: "confirm" }))} disabled={busy}>
                      {t("accountDetail.depto.bank.capital.confirm")}
                    </Button>
                  </li>
                </ul>
              ))}
              <Button
                onClick={() => {
                  const [first] = s.options;
                  if (first) write.mutate(() => api.answerLoanCapital(accountId, { id: first.id, answer: "refuse" }));
                }}
                disabled={busy}
              >
                {t(s.options.length > 1 ? "accountDetail.depto.bank.capital.refuseAll" : "accountDetail.depto.bank.capital.refuse")}
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      {capital.waiting.length > 0 ? (
        <div className={styles.block}>
          <h3>{t("accountDetail.depto.bank.capital.waitingTitle")}</h3>
          <p className="muted">{t("accountDetail.depto.bank.capital.waitingNote")}</p>
          <ul className={styles.rows}>
            {capital.waiting.map(({ debit, balance_on_file, split_ready }) => (
              <li key={debit.purchase_key} className={styles.row}>
                {debitCells(debit)}
                {(balance_on_file ? PREPAYMENT_SPLIT : (["balance", ...PREPAYMENT_SPLIT] as const)).map((f) => (
                  <input
                    key={f}
                    type="text"
                    inputMode="decimal"
                    value={figures[debit.purchase_key]?.[f] ?? ""}
                    onChange={(e) => setFigures((all) => ({ ...all, [debit.purchase_key]: { ...all[debit.purchase_key], [f]: e.target.value } }))}
                    placeholder={t(`accountDetail.depto.bank.capital.figure.${f}`)}
                    aria-label={t(`accountDetail.depto.bank.capital.figure.${f}`)}
                  />
                ))}
                <Button onClick={() => save(debit.purchase_key, balance_on_file)} disabled={busy || !figures[debit.purchase_key]?.[balance_on_file ? "capital" : "balance"]}>
                  {t("accountDetail.depto.bank.capital.save")}
                </Button>
                {split_ready ? (
                  <Button onClick={() => write.mutate(() => api.settleLoanPrepayment(accountId, { purchase_key: debit.purchase_key }))} disabled={busy}>
                    {t("accountDetail.depto.bank.capital.useSimulation")}
                  </Button>
                ) : null}
                {balance_on_file ? null : (
                  <Button onClick={() => write.mutate(() => api.unlinkLoanCapital(accountId, { purchase_key: debit.purchase_key }))} disabled={busy}>
                    {t("accountDetail.depto.bank.capital.unlink")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {capital.linked.length > 0 ? (
        <div className={styles.block}>
          <h3>{t("accountDetail.depto.bank.capital.linkedTitle")}</h3>
          {capital.linked.map((p) => (
            <div key={`${p.kind}-${p.number}-${p.paid_on}`}>
              <p>{t("accountDetail.depto.bank.capital.of", { name: nameOf(p), date: p.paid_on, amount: formatMoney(p.amount) })}</p>
              <ul className={styles.rows}>
                {p.debits.map((d) => (
                  <li key={d.purchase_key} className={styles.row}>
                    {debitCells(d)}
                    <Button onClick={() => write.mutate(() => api.unlinkLoanCapital(accountId, { purchase_key: d.purchase_key }))} disabled={busy}>
                      {t("accountDetail.depto.bank.capital.unlink")}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <p className="error">{error}</p> : null}
    </>
  );
}
