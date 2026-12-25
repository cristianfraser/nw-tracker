import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../api";
import { formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { invalidateResources, resources } from "../../queries/resources";
import {
  brokerageMovementFieldLabelStyle,
  brokerageMovementFieldRowStyle,
} from "../panel/BrokerageMovementsSection";
import { useAccountsAll } from "../../queries/hooks";
import { CounterpartAccountSelect, isPensionAccount } from "./CounterpartAccountSelect";
import { FlowDirectionToggle, type FlowDirection } from "./FlowDirectionToggle";
import { Button, Field, Input } from "@crfrsr/ui";

export type UnitsFlowDraft = {
  id: string;
  occurredOn: string;
  direction: FlowDirection;
  amountClp: string;
  unitsDelta: string;
  /** The other account's own units, when both are pension accounts. */
  counterUnits: string;
  note: string;
  counterpartAccountId: number | "";
};

function newRowId(): string {
  return `uf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emptyRow(): UnitsFlowDraft {
  return {
    id: newRowId(),
    occurredOn: "",
    direction: "in",
    amountClp: "",
    unitsDelta: "",
    counterUnits: "",
    note: "",
    counterpartAccountId: "",
  };
}

/**
 * Positive magnitude (sign comes from In/Out); null when empty or zero. Throws the localized
 * message when the field isn't a number (see `parseNumberInput`).
 */
function parseAbs(raw: string): number | null {
  const n = parseNumberInputOrThrow(raw);
  return n != null && n !== 0 ? Math.abs(n) : null;
}

export function buildUnitsFlowBody(row: UnitsFlowDraft, betweenPensionAccounts: boolean): Record<string, unknown> | null {
  const amount = parseAbs(row.amountClp);
  const own = parseAbs(row.unitsDelta);
  const other = betweenPensionAccounts ? parseAbs(row.counterUnits) : null;
  if (amount == null || own == null || (betweenPensionAccounts && other == null)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.occurredOn.trim())) return null;
  if (row.counterpartAccountId === "") return null;
  const note = row.note.trim();
  return {
    occurred_on: row.occurredOn.trim(),
    amount,
    currency: "clp",
    // The stored row states the units that left, then the ones that arrived.
    ...(other == null
      ? { units_delta: own }
      : row.direction === "in"
        ? { units_delta: other, counter_units_delta: own }
        : { units_delta: own, counter_units_delta: other }),
    counterpart_account_id: row.counterpartAccountId,
    counterpart_role: row.direction === "in" ? "from" : "to",
    ...(note ? { note } : {}),
  };
}

type Props = {
  accountId: number;
  /** Unit label from `movement_create.unit_label` (cuotas / BTC / ETH). */
  unitLabel: string;
};

export function AccountUnitsFlowForm({ accountId, unitLabel }: Props) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: allAccounts } = useAccountsAll();
  const pensionIds = new Set((allAccounts?.accounts ?? []).filter(isPensionAccount).map((a) => a.id));
  const isPension = pensionIds.has(accountId);
  const betweenPensionAccounts = (row: UnitsFlowDraft) => isPension && row.counterpartAccountId !== "" && pensionIds.has(row.counterpartAccountId);
  const [movements, setMovements] = useState<UnitsFlowDraft[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastSavedCount, setLastSavedCount] = useState<number | null>(null);

  const saveMutation = useMutation({
    mutationFn: async (rows: UnitsFlowDraft[]) => {
      const bodies = rows.map((r) => buildUnitsFlowBody(r, betweenPensionAccounts(r))).filter((b): b is Record<string, unknown> => b != null);
      if (bodies.length === 0 || bodies.length !== rows.length) {
        throw new Error(t("accountDetail.unitsFlow.invalid"));
      }
      for (const body of bodies) {
        // Sequential on purpose: movements are created in the order entered (arrival order and server
        // checks that read the earlier rows), and a failure stops the rest so the error names a row.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await api.createAccountMovement(accountId, body);
      }
      return bodies.length;
    },
    onSuccess: (count) => {
      setMovements([]);
      setFormError(null);
      setLastSavedCount(count);
      void invalidateResources(queryClient, resources.accountMovements(accountId));
    },
    onError: (err: Error) => {
      setFormError(err.message);
      setLastSavedCount(null);
    },
  });

  function patchRow(id: string, patch: Partial<UnitsFlowDraft>) {
    setMovements((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setFormError(null);
    setLastSavedCount(null);
  }

  return (
    <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
      <legend className="flow-section-title">
        {t("accountDetail.unitsFlow.title")}
      </legend>
      <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
        {t("accountDetail.unitsFlow.hint", { unit: unitLabel })}
      </p>

      {movements.length === 0 ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)" }}>
          {t("accountDetail.unitsFlow.emptyDraft")}
        </p>
      ) : (
        movements.map((row) => (
          <div
            key={row.id}
            style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(9rem, 1fr))", gap: "var(--space-4) var(--space-6)", alignItems: "end" }}
          >
            <Field label={t("accountDetail.bookLedger.dateLabel")}>
              <Input
                type="date"
                value={row.occurredOn}
                onChange={(e) => patchRow(row.id, { occurredOn: e.target.value })}
              />
            </Field>
            <div style={brokerageMovementFieldRowStyle()}>
              <span style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.flowDirection.label")}</span>
              <FlowDirectionToggle
                value={row.direction}
                onChange={(direction) => patchRow(row.id, { direction })}
              />
            </div>
            <Field label={t("accountDetail.bookLedger.amountClpLabel")}>
              <Input
                type="text"
                inputMode="decimal"
                value={row.amountClp}
                placeholder="3000000"
                onChange={(e) => patchRow(row.id, { amountClp: e.target.value })}
              />
            </Field>
            <Field label={unitLabel}>
              <Input
                type="text"
                inputMode="decimal"
                value={row.unitsDelta}
                placeholder={formatNumberInput(30.256309538)}
                onChange={(e) => patchRow(row.id, { unitsDelta: e.target.value })}
              />
            </Field>
            <div style={{ gridColumn: "1 / -1" }}>
              <CounterpartAccountSelect
                label={t("accountDetail.movements.counterpartAccount")}
                value={row.counterpartAccountId}
                excludeAccountId={accountId}
                cashAndCheckingOnly
                pensionToo={isPension}
                onChange={(counterpartAccountId) => patchRow(row.id, { counterpartAccountId })}
              />
            </div>
            {betweenPensionAccounts(row) ? (
              <Field label={t("accountDetail.unitsFlow.counterUnitsLabel")}>
                <Input type="text" inputMode="decimal" value={row.counterUnits} onChange={(e) => patchRow(row.id, { counterUnits: e.target.value })} />
              </Field>
            ) : null}
            <div style={{ ...brokerageMovementFieldRowStyle(), gridColumn: "1 / -1" }}>
              <label htmlFor={`units-flow-note-${row.id}`} style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.bookLedger.noteLabel")}</label>
              <Input
                id={`units-flow-note-${row.id}`}
                type="text"
                value={row.note}
                onChange={(e) => patchRow(row.id, { note: e.target.value })}
              />
            </div>
            <div style={{ ...brokerageMovementFieldRowStyle(), display: "flex", alignItems: "flex-end" }}>
              <Button variant="secondary"
                onClick={() => setMovements((prev) => prev.filter((r) => r.id !== row.id))}
              >
                {t("accountDetail.bookLedger.removeRow")}
              </Button>
            </div>
          </div>
        ))
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-4)" }}>
        <Button
          onClick={() => {
            setMovements((prev) => [...prev, emptyRow()]);
            setFormError(null);
            setLastSavedCount(null);
          }}
        >
          {t("accountDetail.unitsFlow.addRow")}
        </Button>
      </div>

      {movements.length > 0 ? (
        <div>
          <Button
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate(movements)}
          >
            {saveMutation.isPending ? t("common.loading") : t("accountDetail.unitsFlow.saveBtn")}
          </Button>
        </div>
      ) : null}

      {formError ? <p className="error" style={{ margin: 0 }}>{formError}</p> : null}
      {lastSavedCount != null ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
          {t("accountDetail.unitsFlow.saved", { count: lastSavedCount })}
        </p>
      ) : null}
    </fieldset>
  );
}
