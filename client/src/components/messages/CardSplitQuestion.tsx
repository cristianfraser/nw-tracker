import { useState } from "react";
import { Button } from "@crfrsr/ui";
import type { AppMessageOpenCondition } from "../../types";
import { useTranslation } from "../../i18n";
import { useCardAccountsJoinMutation } from "../../queries/hooks";
import styles from "./TriageBlock.module.css";

/**
 * «Did this card replace that one?» in an open condition of «Needs attention» (server `cards/cardAccountSplit.ts`).
 * Yes joins the two accounts, which nothing undoes, so it is asked twice.
 */
export function CardSplitQuestion({ question, canWrite }: { question: NonNullable<AppMessageOpenCondition["card_split_question"]>; canWrite: boolean }) {
  const { t } = useTranslation();
  const [sure, setSure] = useState(false);
  const join = useCardAccountsJoinMutation();
  const cards = { older: question.older_last4, newer: question.newer_last4 };
  return (
    <section className={styles.block}>
      <h4 className={styles.title}>{t("cardSplit.question", cards)}</h4>
      <p className={styles.summary}>{t("cardSplit.why")}</p>
      {canWrite ? (
        <>
          <div className={styles.buttons}>
            <Button type="button" size="sm" disabled={join.isPending} onClick={() => (sure ? join.mutate(question) : setSure(true))}>
              {join.isPending ? t("cardSplit.pending") : sure ? t("cardSplit.confirm") : t("cardSplit.yes", cards)}
            </Button>
            {sure && !join.isPending ? (
              <Button type="button" size="sm" variant="secondary" onClick={() => setSure(false)}>
                {t("cardSplit.cancel")}
              </Button>
            ) : null}
          </div>
          {sure ? <p className={styles.hint}>{t("cardSplit.confirmHint")}</p> : null}
        </>
      ) : null}
      {join.error ? <p className="error">{join.error.message}</p> : null}
    </section>
  );
}
