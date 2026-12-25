import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../api";
import { parseNumberInputOrThrow } from "../../format";
import { invalidateResources, resources } from "../../queries/resources";
import {
  brokerageMovementFieldLabelStyle,
  brokerageMovementFieldRowStyle,
} from "../panel/BrokerageMovementsSection";
import { CounterpartAccountSelect } from "./CounterpartAccountSelect";
import { FlowDirectionToggle, type FlowDirection } from "./FlowDirectionToggle";
import { Button, Field, Input } from "@crfrsr/ui";

/** What a savings account's credit is: the bank's interest is income to the tax return, the adjustment is not. */
const INTEREST_PARTS = ["interest", "inflation_adjustment"] as const;
type InterestPart = (typeof INTEREST_PARTS)[number];

type BookMovementDraft = {
  id: string;
  occurredOn: string;
  direction: FlowDirection;
  amountClp: string;
  note: string;
  counterpartAccountId: number | "";
  interestPart: InterestPart | "";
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
    interestPart: "",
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

function buildPostBody(row: BookMovementDraft): Record<string, unknown> | null {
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
  // Plain movement on this account: In = deposit (+), Out = withdrawal (−).
  return {
    amount: row.direction === "in" ? magnitude : -magnitude,
    currency: "clp",
    occurred_on: row.occurredOn.trim(),
    ...(note ? { note } : {}),
    ...(isOwnCredit(row) && row.interestPart !== "" ? { interest_part: row.interestPart } : {}),
  };
}

/** Money the bank itself put in: nothing came from another account. */
const isOwnCredit = (row: BookMovementDraft): boolean => row.direction === "in" && row.counterpartAccountId === "";

type Props = {
  accountId: number;
  /** Whether a credit may be typed as interest or as the inflation adjustment (a housing savings account). */
  interestParts: boolean;
};

export function AccountBookMovementsForm({ accountId, interestParts }: Props) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [movements, setMovements] = useState<BookMovementDraft[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [lastSavedCount, setLastSavedCount] = useState<number | null>(null);

  const saveMutation = useMutation({
    mutationFn: async (rows: BookMovementDraft[]) => {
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
      void invalidateResources(queryClient, resources.accountMovements(accountId));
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
            {interestParts && isOwnCredit(row) ? (
              <label style={{ display: "block" }}>
                <span style={{ display: "block", fontSize: "var(--font-size-prose)" }}>{t("accountDetail.bookLedger.interestPart.label")}</span>
                <select
                  value={row.interestPart}
                  onChange={(e) => {
                    const interestPart = INTEREST_PARTS.find((p) => p === e.target.value) ?? "";
                    setMovements((prev) => prev.map((r) => (r.id === row.id ? { ...r, interestPart } : r)));
                  }}
                >
                  <option value="">{t("accountDetail.bookLedger.interestPart.contribution")}</option>
                  {INTEREST_PARTS.map((p) => (
                    <option key={p} value={p}>
                      {t(`accountDetail.bookLedger.interestPart.${p}`)}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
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
