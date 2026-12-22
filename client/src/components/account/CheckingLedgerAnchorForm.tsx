import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../api";
import { formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { formatCartolaPesos } from "../../formatNative";
import { useTranslation } from "../../i18n";
import { invalidateResources, resources } from "../../queries/resources";
import type { CartolaDerivedAnchorDto, CheckingLedgerAnchorDto } from "../../types";
import { formatYearMonthLabel } from "../../formatDateLabel";
import { Button, Input } from "@crfrsr/ui";

type Props = {
  accountId: number;
  ledgerAnchor: CheckingLedgerAnchorDto | null;
  cartolaDerivedAnchor: CartolaDerivedAnchorDto | null;
};

export function CheckingLedgerAnchorForm({
  accountId,
  ledgerAnchor,
  cartolaDerivedAnchor,
}: Props) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const seed = ledgerAnchor ?? cartolaDerivedAnchor;
  const [amount, setAmount] = useState(seed ? formatNumberInput(seed.amount_clp) : "");
  const [occurredOn, setOccurredOn] = useState(seed ? seed.occurred_on : "");
  const [status, setStatus] = useState<string | null>(null);
  // The fields follow a new anchor from the server (adjusted during render, not in an effect).
  const [seenAnchors, setSeenAnchors] = useState({ ledgerAnchor, cartolaDerivedAnchor });
  if (seenAnchors.ledgerAnchor !== ledgerAnchor || seenAnchors.cartolaDerivedAnchor !== cartolaDerivedAnchor) {
    setSeenAnchors({ ledgerAnchor, cartolaDerivedAnchor });
    setAmount(seed ? formatNumberInput(seed.amount_clp) : "");
    setOccurredOn(seed ? seed.occurred_on : "");
  }

  const invalidate = async () => {
    // The anchor moves every balance of the statement too (`resources.accountFlows` covers it).
    await invalidateResources(queryClient, resources.accountPage(accountId), resources.accountFlows());
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const amount_clp = parseNumberInputOrThrow(amount);
      if (amount_clp == null) {
        throw new Error(t("accountDetail.checking.ledgerAnchorAmount"));
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn)) {
        throw new Error(t("accountDetail.checking.ledgerAnchorDate"));
      }
      return api.putCheckingLedgerAnchor(accountId, { amount_clp: Math.round(amount_clp), occurred_on: occurredOn });
    },
    onSuccess: async () => {
      setStatus(t("accountDetail.checking.ledgerAnchorSaved"));
      await invalidate();
    },
    onError: (err: Error) => setStatus(err.message),
  });

  const clearMutation = useMutation({
    mutationFn: () => api.putCheckingLedgerAnchor(accountId, { clear: true }),
    onSuccess: async () => {
      setStatus(t("accountDetail.checking.ledgerAnchorCleared"));
      await invalidate();
    },
    onError: (err: Error) => setStatus(err.message),
  });

  if (!cartolaDerivedAnchor && !ledgerAnchor) {
    return (
      <p className="muted" style={{ fontSize: "var(--font-size-ui)", margin: 0 }}>
        {t("accountDetail.checking.ledgerAnchorNoCartola")}
      </p>
    );
  }

  return (
    <section>
      <h3 style={{ fontSize: "var(--font-size-ui)", margin: 0 }}>
        {t("accountDetail.checking.ledgerAnchorTitle")}
      </h3>
      <p className="muted" style={{ fontSize: "var(--font-size-ui)", margin: 0 }}>
        {t("accountDetail.checking.ledgerAnchorHint")}
      </p>
      {cartolaDerivedAnchor ? (
        <p className="muted" style={{ fontSize: "var(--font-size-ui)", margin: 0 }}>
          {t("accountDetail.checking.ledgerAnchorDerived", {
            month: formatYearMonthLabel(cartolaDerivedAnchor.period_month),
            amount: formatCartolaPesos(cartolaDerivedAnchor.amount_clp),
            date: cartolaDerivedAnchor.occurred_on,
          })}
        </p>
      ) : null}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "var(--space-6)",
          alignItems: "flex-end",
        }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <span className="muted" style={{ fontSize: "var(--font-size-ui)" }}>
            {t("accountDetail.checking.ledgerAnchorAmount")}
          </span>
          <Input
            type="text"
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setStatus(null);
            }}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <span className="muted" style={{ fontSize: "var(--font-size-ui)" }}>
            {t("accountDetail.checking.ledgerAnchorDate")}
          </span>
          <Input
            type="date"
            value={occurredOn}
            onChange={(e) => {
              setOccurredOn(e.target.value);
              setStatus(null);
            }}
          />
        </label>
        <Button
          disabled={saveMutation.isPending || clearMutation.isPending}
          onClick={() => saveMutation.mutate()}
        >
          {t("accountDetail.checking.ledgerAnchorSave")}
        </Button>
        {ledgerAnchor ? (
          <Button variant="secondary"
            disabled={saveMutation.isPending || clearMutation.isPending}
            onClick={() => clearMutation.mutate()}
          >
            {t("accountDetail.checking.ledgerAnchorClear")}
          </Button>
        ) : null}
      </div>
      {status ? (
        <p className="muted" style={{ fontSize: "var(--font-size-ui)", margin: 0 }}>
          {status}
        </p>
      ) : null}
    </section>
  );
}
