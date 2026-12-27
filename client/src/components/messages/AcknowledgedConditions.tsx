import { useTranslation } from "react-i18next";
import type { AppMessagesAttentionResponse } from "../../types";
import { formatWhen } from "../../storedInstant";
import { CardSplitQuestion } from "./CardSplitQuestion";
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
          const items = c.facts.length === 1 ? t("activity.attention.acknowledgedItemsOne") : t("activity.attention.acknowledgedItems", { count: c.facts.length });
          return (
            <OpenRow key={c.condition_key} lead={when} title={c.title} first={items} copy={[when, c.title, items]}>
              <ul>
                {c.facts.map((fact) => (
                  <li key={fact}>{fact}</li>
                ))}
              </ul>
              {c.card_split_question ? <CardSplitQuestion question={c.card_split_question} canWrite={canWrite} /> : null}
            </OpenRow>
          );
        })}
      </OpenRows>
    </>
  );
}
