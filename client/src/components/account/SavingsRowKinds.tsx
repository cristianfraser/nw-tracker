import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { savingsRowKindsForAmount, type SavingsLedgerRow, type SavingsRowKind } from "nw-tracker-contracts/dto/savingsRows";
import { api } from "../../api";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { queryKeys } from "../../queries/keys";
import { invalidateResources, resources } from "../../queries/resources";
import { OutsideDepositAnswer, OutsideDepositsBar, useOutsideDeposits } from "../flows/OutsideDeposits";
import { IncomeKindPicker } from "../income/IncomeLineRow";
import styles from "./SavingsRowKinds.module.css";

/** What a savings account's row is; the empty choice is only shown while the row states none. */
export function SavingsRowKindSelect({
  value,
  kinds,
  label,
  disabled,
  onChange,
}: {
  value: SavingsRowKind | "";
  kinds: readonly SavingsRowKind[];
  label: string;
  disabled?: boolean;
  onChange: (kind: SavingsRowKind) => void;
}) {
  const { t } = useTranslation();
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => {
        const kind = kinds.find((k) => k === e.target.value);
        if (kind != null) onChange(kind);
      }}
    >
      {value === "" ? (
        <option value="" disabled>
          {t("accountDetail.bookLedger.rowKind.choose")}
        </option>
      ) : null}
      {kinds.map((k) => (
        <option key={k} value={k}>
          {t(`accountDetail.bookLedger.rowKind.${k}`)}
        </option>
      ))}
    </select>
  );
}

/**
 * The savings account's own rows and what each is (`PUT /api/accounts/:id/savings-rows/:movementId`): the ones
 * with no kind first, since only a person can say it; the rest folded, to correct one or to say that someone else
 * paid a deposit in, which makes it income of its kind.
 */
export function SavingsRowKinds({ accountId }: { accountId: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const query = useQuery({ queryKey: queryKeys.savingsRows(accountId), queryFn: () => api.savingsRows(accountId) });
  const save = useMutation({
    mutationFn: (v: { movementId: number; kind: SavingsRowKind }) => api.setSavingsRowKind(accountId, v.movementId, { kind: v.kind }),
    onSuccess: () => {
      setError(null);
      void invalidateResources(queryClient, resources.accountMovements(accountId), resources.savingsRows(accountId));
    },
    onError: (e: Error) => setError(e.message),
  });

  const outside = useOutsideDeposits();
  const kindOf = (r: SavingsLedgerRow) => {
    if (r.outside == null || DEMO_EDITS_LIMITED) return null;
    if (r.outside.refund) return <span className="muted">{t("income.markRefund")}</span>;
    return <IncomeKindPicker movementId={r.movement_id} kind={r.outside.income_kind ?? "other"} />;
  };

  const list = (rows: readonly SavingsLedgerRow[]) => (
    <ul className={styles.rows}>
      {rows.map((r) => (
        <li key={r.movement_id}>
          <span className="mono">{r.occurred_on}</span>
          <span className="mono">{formatMoney({ value: r.amount, currency: r.currency })}</span>
          <SavingsRowKindSelect
            value={r.kind ?? ""}
            kinds={savingsRowKindsForAmount(r.amount)}
            label={t("accountDetail.bookLedger.rowKind.label")}
            disabled={save.isPending || r.funding === "outside"}
            onChange={(kind) => save.mutate({ movementId: r.movement_id, kind })}
          />
          {kindOf(r)}
          <OutsideDepositAnswer
            movementId={r.movement_id}
            state={r.funding === "outside" ? "marked" : r.funding === "unknown" ? "can_mark" : null}
            control={outside}
          />
          <span className="muted">{r.note}</span>
        </li>
      ))}
    </ul>
  );

  if (query.error) return <p className="error">{query.error.message}</p>;
  if (query.data == null) return null;
  const { unclassified, classified } = query.data;
  return (
    <section>
      {unclassified.length > 0 ? (
        <>
          <h3 className="flow-section-title">{t("accountDetail.bookLedger.rowKind.unclassifiedTitle")}</h3>
          <p className="muted">{t("accountDetail.bookLedger.rowKind.unclassifiedHint", { count: unclassified.length })}</p>
          {list(unclassified)}
        </>
      ) : null}
      {error ? <p className="error">{error}</p> : null}
      {outside.error ? <p className="error">{outside.error.message}</p> : null}
      {classified.length > 0 ? (
        <details>
          <summary>{t("accountDetail.bookLedger.rowKind.classifiedTitle", { count: classified.length })}</summary>
          {list(classified)}
          <OutsideDepositsBar movementIds={classified.map((r) => r.movement_id)} control={outside} />
        </details>
      ) : null}
    </section>
  );
}
