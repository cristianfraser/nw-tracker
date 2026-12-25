import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { savingsRowKindFields, type SavingsRowKind } from "nw-tracker-contracts/dto/savingsRows";
import { api } from "../../api";
import { parseNumberInputOrThrow } from "../../format";
import { invalidateResources, resources } from "../../queries/resources";
import {
  brokerageMovementFieldLabelStyle,
  brokerageMovementFieldRowStyle,
} from "../panel/BrokerageMovementsSection";
import { CounterpartAccountSelect } from "./CounterpartAccountSelect";
import { FlowDirectionToggle, type FlowDirection } from "./FlowDirectionToggle";
import { SavingsRowKindSelect } from "./SavingsRowKinds";
import { Button, Field, Input } from "@crfrsr/ui";

export type BookMovementDraft = {
  id: string;
  occurredOn: string;
  direction: FlowDirection;
  amountClp: string;
  note: string;
  counterpartAccountId: number | "";
  /** What the row is, on an account whose rows state it. */
  rowKind: SavingsRowKind | "";
};

function newRowId(): string {
  return `bm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function emptyRow(): BookMovementDraft {
  return {
    id: newRowId(),
    occurredOn: "",
    direction: "in",
    amountClp: "",
    note: "",
    counterpartAccountId: "",
    rowKind: "",
  };
}

/**
 * Parse a positive CLP magnitude (sign comes from the In/Out toggle, not the number); null when
 * empty or zero. Throws the localized message when the field isn't a number (see `parseNumberInput`).
 */
function parseAbsClp(raw: string): number | null {
  const n = parseNumberInputOrThrow(raw);
  return n != null && n !== 0 ? Math.abs(n) : null;
}

export function buildPostBody(row: BookMovementDraft): Record<string, unknown> | null {
  const magnitude = parseAbsClp(row.amountClp);
  if (magnitude == null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.occurredOn.trim())) return null;
  const note = row.note.trim();
  if (row.counterpartAccountId !== "") {
    // Transfer: absolute amount, direction picks which side the current account is on.
    return {
      amount: magnitude,
      currency: "clp",
      occurred_on: row.occurredOn.trim(),
      ...(note ? { note } : {}),
      counterpart_account_id: row.counterpartAccountId,
      counterpart_role: row.direction === "in" ? ("from" as const) : ("to" as const),
    };
  }
  // A movement of the account itself: its kind says the direction where rows state one, else In (+) / Out (−).
  const fields = row.rowKind === "" ? null : savingsRowKindFields(row.rowKind);
  const direction = fields?.side ?? row.direction;
  return {
    amount: direction === "in" ? magnitude : -magnitude,
    currency: "clp",
    occurred_on: row.occurredOn.trim(),
    ...(note ? { note } : {}),
    ...(fields != null ? { flow_kind: fields.flow_kind, interest_part: fields.interest_part } : {}),
  };
}

type Props = {
  accountId: number;
  /** What a row of the account itself can be, stated on each (a savings account); null where rows state none. */
  rowKinds: readonly SavingsRowKind[] | null;
};

export function AccountBookMovementsForm({ accountId, rowKinds }: Props) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [movements, setMovements] = useState<BookMovementDraft[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastSavedCount, setLastSavedCount] = useState<number | null>(null);

  /** A row with another account is a transfer, which needs no kind. */
  const statesKind = (row: BookMovementDraft): boolean => rowKinds != null && row.counterpartAccountId === "";

  const saveMutation = useMutation({
    mutationFn: async (rows: BookMovementDraft[]) => {
      if (rows.some((r) => statesKind(r) && r.rowKind === "")) throw new Error(t("accountDetail.bookLedger.rowKind.missing"));
      const bodies = rows.map(buildPostBody).filter((b): b is Record<string, unknown> => b != null);
      if (bodies.length === 0 || bodies.length !== rows.length) {
        throw new Error(t("accountDetail.bookLedger.movementInvalid"));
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
      void invalidateResources(queryClient, resources.accountMovements(accountId), resources.savingsRows(accountId));
    },
    onError: (err: Error) => {
      setFormError(err.message);
      setLastSavedCount(null);
    },
  });

  return (
    <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
      <legend className="flow-section-title">
        {t("accountDetail.bookLedger.movementTitle")}
      </legend>

      {movements.length === 0 ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)" }}>
          {t("accountDetail.bookLedger.movementEmptyDraft")}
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
                onChange={(e) =>
                  setMovements((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, occurredOn: e.target.value } : r))
                  )
                }
              />
            </Field>
            {rowKinds != null && statesKind(row) ? (
              <div style={brokerageMovementFieldRowStyle()}>
                <span style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.bookLedger.rowKind.label")}</span>
                <SavingsRowKindSelect
                  value={row.rowKind}
                  kinds={rowKinds}
                  label={t("accountDetail.bookLedger.rowKind.label")}
                  onChange={(rowKind) => setMovements((prev) => prev.map((r) => (r.id === row.id ? { ...r, rowKind } : r)))}
                />
              </div>
            ) : (
              <div style={brokerageMovementFieldRowStyle()}>
                <span style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.flowDirection.label")}</span>
                <FlowDirectionToggle
                  value={row.direction}
                  onChange={(direction) =>
                    setMovements((prev) =>
                      prev.map((r) => (r.id === row.id ? { ...r, direction } : r))
                    )
                  }
                />
              </div>
            )}
            <Field label={t("accountDetail.bookLedger.amountClpLabel")}>
              <Input
                type="text"
                inputMode="decimal"
                value={row.amountClp}
                placeholder="1234567"
                onChange={(e) =>
                  setMovements((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, amountClp: e.target.value } : r))
                  )
                }
              />
            </Field>
            <Field label={t("accountDetail.bookLedger.noteLabel")}>
              <Input
                type="text"
                value={row.note}
                onChange={(e) =>
                  setMovements((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, note: e.target.value } : r))
                  )
                }
              />
            </Field>
            <div style={{ gridColumn: "1 / -1" }}>
              <CounterpartAccountSelect
                label={t("accountDetail.movements.counterpartAccount")}
                value={row.counterpartAccountId}
                excludeAccountId={accountId}
                cashAndCheckingOnly
                onChange={(counterpartAccountId) =>
                  setMovements((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, counterpartAccountId } : r))
                  )
                }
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
          {t("accountDetail.bookLedger.addMovementRow")}
        </Button>
      </div>

      {movements.length > 0 ? (
        <div>
          <Button
            disabled={saveMutation.isPending}
            onClick={() => saveMutation.mutate(movements)}
          >
            {saveMutation.isPending
              ? t("common.loading")
              : t("accountDetail.bookLedger.movementSaveBtn")}
          </Button>
        </div>
      ) : null}

      {formError ? <p className="error" style={{ margin: 0 }}>{formError}</p> : null}
      {lastSavedCount != null ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
          {t("accountDetail.bookLedger.movementSaved", { count: lastSavedCount })}
        </p>
      ) : null}
    </fieldset>
  );
}
