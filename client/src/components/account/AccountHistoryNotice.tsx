import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type { PositionOpeningHoldingDto } from "nw-tracker-contracts/dto/accounts";
import { api } from "../../api";
import { cn } from "../../cn";
import { formatInstrumentUnits, formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { useTranslation } from "../../i18n";
import { invalidateResources, resources } from "../../queries/resources";
import { Tooltip } from "../ui/Tooltip";
import styles from "./AccountHistoryNotice.module.css";

/** What the server states of an account whose history is not all on file (`positionOpeningView.ts`, `equityPriceHistory.ts`). */
export type AccountHistoryMarks = {
  history_missing_before?: string;
  price_history_missing_from?: string;
};

/**
 * The mark beside an account's name in a table row: «history missing» or «price history incomplete»,
 * with the day in its hover. Nothing for an account whose row states neither.
 */
export function AccountHistoryMark({ row }: { row: AccountHistoryMarks | null | undefined }) {
  const { t } = useTranslation();
  if (row?.history_missing_before != null) {
    return (
      <Tooltip content={t("accountDetail.historyMissing.before", { day: row.history_missing_before })}>
        <span className={styles.mark}>{t("accountDetail.historyMissing.rowMark")}</span>
      </Tooltip>
    );
  }
  if (row?.price_history_missing_from != null) {
    return (
      <Tooltip content={t("accountDetail.historyMissing.pricesMissingHint", { day: row.price_history_missing_from })}>
        <span className={styles.mark}>{t("accountDetail.historyMissing.pricesMissing")}</span>
      </Tooltip>
    );
  }
  return null;
}

/**
 * The position page's notice of a history that starts before its documents: the mark, what is
 * counted meanwhile, and for a stock the «shares held before <day>» form (`PUT
 * /api/accounts/:id/opening-holding`). One block for every width: its fields wrap under each other
 * on a phone. Renders nothing for an account with its whole history on file.
 */
export function AccountHistoryNotice({
  accountId,
  row,
  opening,
}: {
  accountId: number;
  row: AccountHistoryMarks | null | undefined;
  opening: PositionOpeningHoldingDto | undefined;
}) {
  const { t } = useTranslation();
  const missingBefore = row?.history_missing_before ?? null;
  const pricesFrom = row?.price_history_missing_from ?? null;
  if (missingBefore == null && pricesFrom == null && opening == null) return null;
  const units = opening != null ? formatInstrumentUnits(opening.units, "shares") : "";
  return (
    <section className={styles.notice}>
      {missingBefore != null ? (
        <>
          <h2>{t("accountDetail.historyMissing.before", { day: missingBefore })}</h2>
          <p className="muted">{t("accountDetail.historyMissing.beforeHint", { day: missingBefore })}</p>
        </>
      ) : null}
      {pricesFrom != null ? <p className="muted">{t("accountDetail.historyMissing.pricesMissingHint", { day: pricesFrom })}</p> : null}
      {opening != null ? (
        <>
          {opening.basis === "implied" ? <p>{t("accountDetail.historyMissing.impliedUnits", { units })}</p> : null}
          {opening.basis === "broker_read" ? <p>{t("accountDetail.historyMissing.brokerUnits", { units })}</p> : null}
          {opening.basis === "manual" ? <p>{t("accountDetail.historyMissing.byHand", { units })}</p> : null}
          {opening.basis !== "none" && !opening.cost_known ? <p className="muted">{t("accountDetail.historyMissing.costUnknown")}</p> : null}
          <OpeningHoldingForm accountId={accountId} opening={opening} />
        </>
      ) : null}
    </section>
  );
}

function OpeningHoldingForm({ accountId, opening }: { accountId: number; opening: PositionOpeningHoldingDto }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const entered = opening.by_hand;
  const [unitsText, setUnitsText] = useState(() => (entered != null ? formatNumberInput(entered.units) : opening.units > 0 ? formatNumberInput(opening.units) : ""));
  const [acquiredOn, setAcquiredOn] = useState(entered?.acquired_on ?? "");
  const [costText, setCostText] = useState(() => (entered?.cost != null ? formatNumberInput(entered.cost.value) : ""));
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    setError(null);
    void invalidateResources(queryClient, resources.accountPage(accountId), resources.dashboardAndNav());
  };
  const save = useMutation({
    mutationFn: () => {
      const units = parseNumberInputOrThrow(unitsText);
      if (units == null || !(units > 0)) throw new Error(t("accountDetail.historyMissing.unitsRequired"));
      const cost = costText.trim() === "" ? null : parseNumberInputOrThrow(costText);
      if (cost != null && acquiredOn === "") throw new Error(t("accountDetail.historyMissing.costNeedsDay"));
      return api.putOpeningHolding(accountId, { units, acquired_on: acquiredOn === "" ? null : acquiredOn, cost });
    },
    onSuccess: done,
    onError: (e: Error) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteOpeningHolding(accountId),
    onSuccess: done,
    onError: (e: Error) => setError(e.message),
  });
  const busy = save.isPending || remove.isPending;
  return (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <h3>
        {opening.first_document_day != null
          ? t("accountDetail.historyMissing.formTitle", { day: opening.first_document_day })
          : t("accountDetail.historyMissing.formTitleNoDay")}
      </h3>
      <div className={styles.fields}>
        <Field label={t("accountDetail.historyMissing.units")}>
          <Input value={unitsText} onChange={(e) => setUnitsText(e.target.value)} inputMode="decimal" />
        </Field>
        <Field label={t("accountDetail.historyMissing.acquiredOn")}>
          <Input type="date" value={acquiredOn} max={opening.first_document_day ?? undefined} onChange={(e) => setAcquiredOn(e.target.value)} />
        </Field>
        <Field label={t("accountDetail.historyMissing.cost", { currency: opening.currency.toUpperCase() })}>
          <Input value={costText} onChange={(e) => setCostText(e.target.value)} inputMode="decimal" />
        </Field>
      </div>
      {entered?.cost != null ? <p className="muted">{formatMoney(entered.cost)}</p> : null}
      {error ? <p className={cn("error", styles.error)}>{error}</p> : null}
      <div className={styles.actions}>
        <Button type="submit" disabled={busy}>
          {t("accountDetail.historyMissing.save")}
        </Button>
        {entered != null ? (
          <Button type="button" variant="link" disabled={busy} onClick={() => remove.mutate()}>
            {t("accountDetail.historyMissing.remove")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}
