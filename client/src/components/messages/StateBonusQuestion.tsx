import { Button } from "@crfrsr/ui";
import { Link } from "react-router-dom";
import type { AppMessageOpenCondition } from "../../types";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { useStateBonusAnswerMutation } from "../../queries/hooks";
import styles from "./TriageBlock.module.css";

/** «Is this deposit the State's bonus?» in a condition of «Needs attention» (server `stateBonuses.ts`). The account's page takes the answer back. */
export function StateBonusQuestion({ question: q, canWrite }: { question: NonNullable<AppMessageOpenCondition["state_bonus_question"]>; canWrite: boolean }) {
  const { t } = useTranslation();
  const answer = useStateBonusAnswerMutation();
  const say = (isBonus: boolean) => answer.mutate({ accountId: q.account_id, movementId: q.movement_id, isBonus });
  return (
    <section className={styles.block}>
      <h4 className={styles.title}>{t("stateBonus.question")}</h4>
      <p className={styles.summary}>
        <Link to={`/account/${q.account_id}`}>{q.account_name}</Link> · <span className="mono">{q.occurred_on}</span> · <span className="mono">{formatMoney({ value: q.amount, currency: q.currency })}</span>
      </p>
      <p className={styles.summary}>{t(q.contradicted ? "stateBonus.whyContradicted" : "stateBonus.why")}</p>
      {canWrite ? (
        <div className={styles.buttons}>
          <Button type="button" size="sm" disabled={answer.isPending} onClick={() => say(true)}>
            {t("stateBonus.yes")}
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={answer.isPending} onClick={() => say(false)}>
            {t("stateBonus.no")}
          </Button>
        </div>
      ) : null}
      {answer.error ? <p className="error">{answer.error.message}</p> : null}
    </section>
  );
}
