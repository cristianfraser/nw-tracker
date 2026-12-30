import { Button } from "@crfrsr/ui";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api";
import { DEMO_EDITS_LIMITED } from "../../demoEdits";
import { formatMoney } from "../../format";
import { useTranslation } from "../../i18n";
import { useStateBonusAnswerMutation } from "../../queries/hooks";
import { queryKeys } from "../../queries/keys";
import { PageGridTile } from "../layout/PageGridTile";
import styles from "./SavingsRowKinds.module.css";

/** Every deposit of an APV régimen A, to say which are the State's bonus and which the person's own money (server `stateBonuses.ts`). */
export function ApvDeposits({ accountId }: { accountId: number }) {
  const { t } = useTranslation();
  const query = useQuery({ queryKey: queryKeys.apvDeposits(accountId), queryFn: () => api.apvDeposits(accountId) });
  const answer = useStateBonusAnswerMutation();
  const deposits = query.data?.deposits ?? [];
  if (query.error == null && deposits.length === 0) return null;
  return (
    <PageGridTile id="apv-deposits">
      <h2>{t("stateBonus.listTitle")}</h2>
      <p className="muted">{t("stateBonus.listHint")}</p>
      {query.error ? <p className="error">{query.error.message}</p> : null}
      {answer.error ? <p className="error">{answer.error.message}</p> : null}
      <details>
        <summary>{t("stateBonus.listCount", { count: deposits.length })}</summary>
        <ul className={styles.rows}>
          {deposits.map((d) => (
            <li key={d.movement_id}>
              <span className="mono">{d.occurred_on}</span>
              <span className="mono">{formatMoney({ value: d.amount, currency: d.currency })}</span>
              <span>{t(d.is_bonus ? "stateBonus.isBonus" : d.asked ? "stateBonus.isAsked" : "stateBonus.isOwn")}</span>
              {d.said_by === "person" ? <span className="muted">{t("stateBonus.saidByYou")}</span> : null}
              {d.paid_from_account ? (
                <span className="muted">{t("stateBonus.paidFromAccount")}</span>
              ) : DEMO_EDITS_LIMITED ? null : (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={answer.isPending}
                  onClick={() => answer.mutate({ accountId, movementId: d.movement_id, isBonus: !d.is_bonus })}
                >
                  {t(d.is_bonus ? "stateBonus.unmark" : "stateBonus.mark")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </details>
    </PageGridTile>
  );
}
