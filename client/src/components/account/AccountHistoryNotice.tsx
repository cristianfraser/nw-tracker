import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type { CardClosingDto, CardOwedUnknownDto } from "nw-tracker-contracts/dto/creditCard";
import type { CashOpeningBalanceDto, PositionOpeningHoldingDto } from "nw-tracker-contracts/dto/accounts";
import { api } from "../../api";
import { cn } from "../../cn";
import { formatInstrumentUnits, formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { useTranslation } from "../../i18n";
import { DEMO_BUILD } from "../../dashboardPath";
import { invalidateResources, resources } from "../../queries/resources";
import { Tooltip } from "../ui/Tooltip";
import styles from "./AccountHistoryNotice.module.css";

/** What the server states of an account whose history is not all on file (`positionOpeningView.ts`, `equityPriceHistory.ts`, `unemploymentFundStatements.ts`, `cards/cardDebtKnown.ts`, `accountEarlyHistory.ts`). */
export type AccountHistoryMarks = {
  history_missing_before?: string;
  price_history_missing_from?: string;
  valued_from_statements_on?: string;
  owed_unknown?: CardOwedUnknownDto;
};

/** Why a card's debt is not known, in one sentence. */
export function CardOwedUnknownReason({ unknown }: { unknown: CardOwedUnknownDto }) {
  const { t } = useTranslation();
  if ("no_statement" in unknown) return t("accountDetail.owedUnknown.noStatementHint");
  if ("newer_last4" in unknown) return t("accountDetail.owedUnknown.hint", { day: unknown.after, newer: unknown.newer_last4 });
  const { first_missing_month: first, last_missing_month: last } = unknown;
  return t(first === last ? "accountDetail.owedUnknown.statementHint" : "accountDetail.owedUnknown.statementsHint", { day: unknown.after, first, last });
}

/**
 * The mark beside an account's name in a table row: «history missing», «price history incomplete» or
 * «from statements», or «debt unknown» for a card, with the day in its hover. Nothing for an account whose row states none.
 */
export function AccountHistoryMark({ row }: { row: AccountHistoryMarks | null | undefined }) {
  const { t } = useTranslation();
  if (row?.owed_unknown != null) {
    return (
      <Tooltip content={<CardOwedUnknownReason unknown={row.owed_unknown} />}>
        <span className={styles.mark}>{t("accountDetail.owedUnknown.rowMark")}</span>
      </Tooltip>
    );
  }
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
  if (row?.valued_from_statements_on != null) {
    return (
      <Tooltip content={t("accountDetail.valuedFromStatements.hint", { day: row.valued_from_statements_on })}>
        <span className={styles.mark}>{t("accountDetail.valuedFromStatements.rowMark")}</span>
      </Tooltip>
    );
  }
  return null;
}

/** The notice of a bank account or a card that moved money before its first document (server `accountEarlyHistory.ts`). */
export function EarlyHistoryNotice({ before }: { before: string }) {
  const { t } = useTranslation();
  return (
    <section className={styles.notice}>
      <h2>{t("accountDetail.historyMissing.before", { day: before })}</h2>
      <p className="muted">{t("accountDetail.historyMissing.earlyHint", { day: before })}</p>
    </section>
  );
}

/**
 * A card page's notice that it was marked as closed, with the day of a later document that says otherwise; and, while its
 * debt is unknown because its statements stopped, the form that marks it (`PUT /api/accounts/:id/card-closed`).
 * One block for every width. The demo refuses the write, so it shows no control.
 */
export function CardClosingNotice({ accountId, closing }: { accountId: number; closing: CardClosingDto }) {
  const { t } = useTranslation();
  const { closed_on: closedOn, contradicted_on: later } = closing;
  if (closedOn == null && DEMO_BUILD) return null;
  return (
    <section className={styles.notice}>
      {closedOn == null ? (
        <p>{t("accountDetail.cardClosing.question")}</p>
      ) : (
        <>
          <h2>{t("accountDetail.cardClosing.markedOn", { day: closedOn })}</h2>
          <p className="muted">
            {later == null ? t("accountDetail.cardClosing.markedHint", { day: closedOn }) : t("accountDetail.cardClosing.contradictedHint", { day: closedOn, later })}
          </p>
        </>
      )}
      {DEMO_BUILD ? null : <CardClosingForm key={closedOn} accountId={accountId} closedOn={closedOn} />}
    </section>
  );
}

function CardClosingForm({ accountId, closedOn }: { accountId: number; closedOn: string | null }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [day, setDay] = useState(closedOn ?? "");
  const [error, setError] = useState<string | null>(null);
  const put = useMutation({
    mutationFn: (closed_on: string | null) => {
      if (closed_on === "") throw new Error(t("accountDetail.cardClosing.dayRequired"));
      return api.putCardClosed(accountId, { closed_on });
    },
    onSuccess: () => {
      setError(null);
      void invalidateResources(queryClient, resources.accountPage(accountId), resources.dashboardAndNav());
    },
    onError: (e: Error) => setError(e.message),
  });
  return (
    <form
      className={styles.form}
      onSubmit={(e) => {
        e.preventDefault();
        put.mutate(day);
      }}
    >
      <div className={styles.fields}>
        <Field label={t("accountDetail.cardClosing.day")}>
          <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
        </Field>
      </div>
      {error ? <p className={cn("error", styles.error)}>{error}</p> : null}
      <div className={styles.actions}>
        <Button type="submit" disabled={put.isPending}>
          {t("accountDetail.cardClosing.mark")}
        </Button>
        {closedOn != null ? (
          <Button type="button" variant="link" disabled={put.isPending} onClick={() => put.mutate(null)}>
            {t("accountDetail.cardClosing.undo")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** A card page's notice that what it owes is not known. */
export function CardOwedUnknownNotice({ unknown }: { unknown: NonNullable<AccountHistoryMarks["owed_unknown"]> }) {
  const { t } = useTranslation();
  return (
    <section className={styles.notice}>
      <h2>{"after" in unknown ? t("accountDetail.owedUnknown.title", { day: unknown.after }) : t("accountDetail.owedUnknown.noStatementTitle")}</h2>
      <p className="muted">
        <CardOwedUnknownReason unknown={unknown} />
      </p>
    </section>
  );
}

/**
 * The position page's notice of a history that starts before its documents: the mark, what is
 * counted meanwhile, and for a stock the «shares held before <day>» form (`PUT
 * /api/accounts/:id/opening-holding`). One block for every width: its fields wrap under each other
 * on a phone. An account valued from its mailed statements says so here too. Renders nothing for an account with its whole history on file.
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
  const statementsOn = row?.valued_from_statements_on ?? null;
  if (missingBefore == null && pricesFrom == null && statementsOn == null && opening == null) return null;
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
      {statementsOn != null ? (
        <>
          <h2>{t("accountDetail.valuedFromStatements.title", { day: statementsOn })}</h2>
          <p className="muted">{t("accountDetail.valuedFromStatements.hint", { day: statementsOn })}</p>
        </>
      ) : null}
      {opening != null ? (
        <>
          {opening.basis === "implied" ? <p>{t("accountDetail.historyMissing.impliedUnits", { units })}</p> : null}
          {opening.basis === "broker_read" ? <p>{t("accountDetail.historyMissing.brokerUnits", { units })}</p> : null}
          {opening.basis === "manual" ? <p>{t("accountDetail.historyMissing.byHand", { units })}</p> : null}
          {opening.by_hand?.uncounted_split_day != null ? (
            <p>
              {t("accountDetail.historyMissing.byHandUncounted", {
                units: formatInstrumentUnits(opening.by_hand.units, "shares"),
                day: opening.by_hand.uncounted_split_day,
              })}
            </p>
          ) : opening.by_hand != null && opening.by_hand.acquired_on == null ? (
            <p>{t("accountDetail.historyMissing.byHandUndated")}</p>
          ) : null}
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
      if (acquiredOn === "") throw new Error(t("accountDetail.historyMissing.dayRequired"));
      return api.putOpeningHolding(accountId, { units, acquired_on: acquiredOn, cost });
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

/**
 * A broker cash account's notice of money it held before its documents (server
 * `cashOpeningBalances.ts`): «balance before <day> unknown: at least X» while nothing states it,
 * what states it otherwise, and the form (`PUT /api/accounts/:id/opening-balance`), which for money in
 * another currency requires its purchase day and the pesos paid. One block for every width, like the position's.
 */
export function CashOpeningNotice({ accountId, opening }: { accountId: number; opening: CashOpeningBalanceDto }) {
  const { t } = useTranslation();
  const amount = formatMoney(opening.amount);
  return (
    <section className={styles.notice}>
      {opening.missing ? (
        <>
          <h2>{t("accountDetail.cashOpening.unknownBefore", { day: opening.first_day, amount })}</h2>
          <p className="muted">{t("accountDetail.cashOpening.impliedHint", { day: opening.first_day, amount })}</p>
        </>
      ) : null}
      {opening.basis === "broker_read" ? <p>{t("accountDetail.cashOpening.brokerAmount", { amount })}</p> : null}
      {opening.basis === "manual" ? <p>{t("accountDetail.cashOpening.byHand", { amount })}</p> : null}
      {opening.cost_applies && !opening.cost_known ? <p className="muted">{t("accountDetail.cashOpening.costUnknown")}</p> : null}
      <CashOpeningForm accountId={accountId} opening={opening} />
    </section>
  );
}

function CashOpeningForm({ accountId, opening }: { accountId: number; opening: CashOpeningBalanceDto }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const entered = opening.by_hand;
  const [amountText, setAmountText] = useState(() => formatNumberInput(entered != null ? entered.amount : opening.amount.value));
  const [acquiredOn, setAcquiredOn] = useState(entered?.acquired_on ?? "");
  const [costText, setCostText] = useState(() => (entered?.cost != null ? formatNumberInput(entered.cost.value) : ""));
  const [error, setError] = useState<string | null>(null);
  const done = () => {
    setError(null);
    void invalidateResources(queryClient, resources.accountPage(accountId), resources.dashboardAndNav());
  };
  const save = useMutation({
    mutationFn: () => {
      const amount = parseNumberInputOrThrow(amountText);
      if (amount == null || !(amount > 0)) throw new Error(t("accountDetail.cashOpening.amountRequired"));
      if (!opening.cost_applies) return api.putOpeningBalance(accountId, { amount, acquired_on: entered?.acquired_on ?? null, cost: null });
      if (acquiredOn === "") throw new Error(t("accountDetail.cashOpening.dayRequired"));
      const cost = costText.trim() === "" ? null : parseNumberInputOrThrow(costText);
      if (cost == null || !(cost > 0)) throw new Error(t("accountDetail.cashOpening.costRequired"));
      return api.putOpeningBalance(accountId, { amount, acquired_on: acquiredOn, cost });
    },
    onSuccess: done,
    onError: (e: Error) => setError(e.message),
  });
  const remove = useMutation({
    mutationFn: () => api.deleteOpeningBalance(accountId),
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
      <h3>{t("accountDetail.cashOpening.formTitle", { day: opening.first_day })}</h3>
      <div className={styles.fields}>
        <Field label={t("accountDetail.cashOpening.amount", { currency: opening.amount.currency.toUpperCase() })}>
          <Input value={amountText} onChange={(e) => setAmountText(e.target.value)} inputMode="decimal" />
        </Field>
        {opening.cost_applies ? (
          <>
            <Field label={t("accountDetail.cashOpening.acquiredOn")}>
              <Input type="date" value={acquiredOn} onChange={(e) => setAcquiredOn(e.target.value)} />
            </Field>
            <Field label={t("accountDetail.cashOpening.cost", { currency: opening.cost_currency.toUpperCase() })}>
              <Input value={costText} onChange={(e) => setCostText(e.target.value)} inputMode="decimal" />
            </Field>
          </>
        ) : null}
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
