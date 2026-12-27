import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@crfrsr/ui";
import type { OutsideDepositState } from "nw-tracker-contracts/dto/flows";
import type { OutsideDepositsMark } from "nw-tracker-contracts/requests/flows";
import { api } from "../../api";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { formatGroupedDecimal } from "../../format";
import { useTranslation } from "../../i18n";
import { invalidateResources, resources } from "../../queries/resources";
import styles from "./OutsideDeposits.module.css";

/** The kinds several deposits can take at once: a rent names its place, so it is chosen on the income page. */
const KINDS = ["other", "parent_gift", "salary", "severance"] as const satisfies readonly NonNullable<OutsideDepositsMark["income_kind"]>[];
type Kind = (typeof KINDS)[number];

/**
 * Savings deposits a person says someone else paid in (`POST /api/income/outside-deposits`): which rows are ticked, the
 * kind they take, and the way back. The account's page and the deposits reconciliation both list such rows.
 */
export function useOutsideDeposits() {
  const queryClient = useQueryClient();
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
  const [kind, setKind] = useState<Kind>("other");
  const write = useMutation({
    mutationFn: (v: { mark: number[] } | { undo: number }): Promise<unknown> =>
      "mark" in v ? api.markOutsideDeposits({ movement_ids: v.mark, income_kind: kind === "other" ? null : kind }) : api.unmarkOutsideDeposits({ movement_ids: [v.undo] }),
    onSuccess: (_, v) => {
      if ("mark" in v) setTicked((was) => new Set([...was].filter((id) => !v.mark.includes(id))));
    },
    // A refused write means the page is out of date: read it again either way.
    onSettled: () => void invalidateResources(queryClient, resources.everything()),
  });
  return {
    kind,
    setKind,
    ticked,
    toggle: (id: number) =>
      setTicked((was) => {
        const next = new Set(was);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    mark: (ids: number[]) => write.mutate({ mark: ids }),
    undo: (id: number) => write.mutate({ undo: id }),
    busy: write.isPending,
    error: write.error,
  };
}

export type OutsideDepositsControl = ReturnType<typeof useOutsideDeposits>;

/** A row's part: the tick on a deposit no debit of one's own paid, or the way back on one already marked. */
export function OutsideDepositAnswer({ movementId, state, control }: { movementId: number; state: OutsideDepositState; control: OutsideDepositsControl }) {
  const { t } = useTranslation();
  if (state == null || DEMO_EDITS_LIMITED) return null;
  if (state === "marked") {
    return (
      <Button variant="ghost" size="sm" disabled={control.busy} onClick={() => control.undo(movementId)}>
        {t("outsideDeposits.undo")}
      </Button>
    );
  }
  return (
    <label className={styles.tick}>
      <input type="checkbox" checked={control.ticked.has(movementId)} disabled={control.busy} onChange={() => control.toggle(movementId)} />
      <span data-focus-label="">{t("outsideDeposits.paidByOther")}</span>
    </label>
  );
}

/** Under a list with ticked rows (`movementIds`, the list's own): the kind they take and the button that writes them all. */
export function OutsideDepositsBar({ movementIds, control }: { movementIds: readonly number[]; control: OutsideDepositsControl }) {
  const { t } = useTranslation();
  const ids = movementIds.filter((id) => control.ticked.has(id));
  if (ids.length === 0) return null;
  return (
    <div className={styles.bar}>
      <select
        aria-label={t("income.colIncomeKind")}
        value={control.kind}
        disabled={control.busy}
        onChange={(e) => {
          const kind = KINDS.find((k) => k === e.target.value);
          if (kind != null) control.setKind(kind);
        }}
      >
        {KINDS.map((k) => (
          <option key={k} value={k}>
            {t(`income.chart.${k}`)}
          </option>
        ))}
      </select>
      <Button variant="secondary" size="sm" disabled={control.busy} onClick={() => control.mark(ids)}>
        {t("outsideDeposits.countAsIncome", { count: formatGroupedDecimal(ids.length, 0) })}
      </Button>
      <span className="muted">{t("outsideDeposits.explain")}</span>
    </div>
  );
}
