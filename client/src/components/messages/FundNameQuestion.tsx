import { useState } from "react";
import { Button, Field, Input } from "@crfrsr/ui";
import type { BrokerFundNameQuestionDto, FundNameQuestionReason } from "../../types";
import { formatInstrumentUnits, formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { useBrokerFundNameAnswerMutation } from "../../queries/hooks";
import styles from "./TriageBlock.module.css";

/** Literal keys, so the key-integrity test sees each one. */
const REASON_KEY: Record<FundNameQuestionReason, string> = {
  lookup_failed: "fundNames.reason.lookup_failed",
  no_listing: "fundNames.reason.no_listing",
  several_listings: "fundNames.reason.several_listings",
  incomplete_answer: "fundNames.reason.incomplete_answer",
  over_the_counter: "fundNames.reason.over_the_counter",
  no_fill_price: "fundNames.reason.no_fill_price",
  no_price_that_day: "fundNames.reason.no_price_that_day",
  price_out_of_range: "fundNames.reason.price_out_of_range",
  other_currency: "fundNames.reason.other_currency",
  broker_lists_other: "fundNames.reason.broker_lists_other",
  broker_contradicts: "fundNames.reason.broker_contradicts",
  booked_on_other: "fundNames.reason.booked_on_other",
};

/** Trades listed before «and N more». */
const TRADES_SHOWN = 5;

/**
 * «Which ticker is this name?» in an open condition of «Needs attention» (server `brokerFundNames.ts`): why
 * it is asked, the trades that wait, what the lookup found to pick from, and the answer. One rendering at
 * every width: its parts wrap under each other on a phone.
 */
export function FundNameQuestion({ question, canWrite }: { question: BrokerFundNameQuestionDto; canWrite: boolean }) {
  const { t } = useTranslation();
  const { name, candidates, trades, currency } = question;
  const more = trades.length - TRADES_SHOWN;
  return (
    <section className={styles.block}>
      <h4 className={styles.title}>{t("fundNames.questionTitle", { name })}</h4>
      <p className={styles.summary}>{t(REASON_KEY[question.reason])}</p>
      {trades.length > 0 ? (
        <div className={styles.section}>
          <h5 className={styles.sectionTitle}>{t("fundNames.tradesTitle")}</h5>
          <ul className={styles.plain}>
            {trades.slice(0, TRADES_SHOWN).map((trade, i) => (
              <li key={i}>
                {[
                  trade.day,
                  t(trade.kind === "buy" ? "fundNames.buy" : "fundNames.sell"),
                  trade.units == null ? null : formatInstrumentUnits(Number(trade.units), "shares"), // convention-ok: the server's decimal string, not typed text
                  trade.price == null ? null : t("fundNames.atPrice", { price: formatMoney({ value: trade.price, currency }) }),
                ]
                  .filter((part) => part != null)
                  .join(" · ")}
              </li>
            ))}
            {more > 0 ? <li className="muted">{t("fundNames.moreTrades", { count: more })}</li> : null}
          </ul>
        </div>
      ) : null}
      {canWrite ? (
        <FundNameAnswerForm question={question} />
      ) : candidates.length > 0 ? (
        <p className={styles.hint}>{t("fundNames.found", { symbols: candidates.map((c) => c.symbol).join(" · ") })}</p>
      ) : null}
    </section>
  );
}

/** The answer's own form: a proposal fills the ticker, any other is typed. Shared with the names on file (`FundNamesOnFile`). */
export function FundNameAnswerForm({
  question,
  onDone,
}: {
  question: Pick<BrokerFundNameQuestionDto, "broker" | "name" | "candidates">;
  onDone?: () => void;
}) {
  const { t } = useTranslation();
  const [symbol, setSymbol] = useState("");
  const answer = useBrokerFundNameAnswerMutation();
  const typed = symbol.trim().toUpperCase();
  return (
    <form
      className={styles.section}
      onSubmit={(e) => {
        e.preventDefault();
        answer.mutate({ broker: question.broker, name: question.name, symbol: typed }, { onSuccess: onDone });
      }}
    >
      {question.candidates.length > 0 ? (
        <div className={styles.buttons}>
          {question.candidates.map((c) => (
            <Button key={c.symbol} type="button" size="sm" variant={typed === c.symbol ? "primary" : "secondary"} aria-pressed={typed === c.symbol} onClick={() => setSymbol(c.symbol)}>
              {[c.symbol, c.name].filter((part) => part != null).join(" · ")}
            </Button>
          ))}
        </div>
      ) : null}
      <div className={styles.shortField}>
        <Field label={t("fundNames.ticker")}>
          <Input value={symbol} maxLength={15} autoCapitalize="characters" autoComplete="off" spellCheck={false} onChange={(e) => setSymbol(e.target.value)} />
        </Field>
      </div>
      <div className={styles.buttons}>
        <Button type="submit" size="sm" disabled={typed === "" || answer.isPending}>
          {answer.isPending ? t("fundNames.confirmPending") : t("fundNames.confirm")}
        </Button>
      </div>
      <p className={styles.hint}>{t("fundNames.confirmHint")}</p>
      {answer.error ? <p className="error">{answer.error.message}</p> : null}
    </form>
  );
}
