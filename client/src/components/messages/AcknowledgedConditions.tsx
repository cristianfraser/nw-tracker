import { useTranslation } from "react-i18next";
import type { AppMessagesAttentionResponse } from "../../types";
import { formatWhen } from "../../storedInstant";
import { CardSplitQuestion } from "./CardSplitQuestion";
import { StateBonusQuestion } from "./StateBonusQuestion";
import { OpenRow, OpenRows } from "../ui/OpenRows";

/**
 * The notices a person closed that are still true, each opening into what it holds now. No badge:
 * they come back by themselves when something is added. One that asks a question can still be answered.
 */
export function AcknowledgedConditions({ conditions, canWrite }: { conditions: AppMessagesAttentionResponse["acknowledged"]; canWrite: boolean }) {
  const { t } = useTranslation();
  if (conditions.length === 0) return null;
  return (
    <>
      <h3>{t("activity.attention.acknowledged")}</h3>
      <OpenRows leadInline>
        {conditions.map((c) => {
          const when = formatWhen(c.acknowledged_at);
          const asked = c.card_split_question;
          const bonus = c.state_bonus_question;
          const count = c.facts.length === 1 ? t("activity.attention.acknowledgedItemsOne") : t("activity.attention.acknowledgedItems", { count: c.facts.length });
          const first = asked ? t("cardSplit.question", { older: asked.older_last4, newer: asked.newer_last4 }) : bonus ? t("stateBonus.question") : count;
          return (
            <OpenRow key={c.condition_key} lead={when} title={c.title} first={first} copy={[when, c.title, first]}>
              <ul>
                {c.facts.map((fact) => (
                  <li key={fact}>{fact}</li>
                ))}
              </ul>
              {asked ? <CardSplitQuestion question={asked} canWrite={canWrite} /> : null}
              {bonus ? <StateBonusQuestion question={bonus} canWrite={canWrite} /> : null}
            </OpenRow>
          );
        })}
      </OpenRows>
    </>
  );
}
