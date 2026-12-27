import { useTranslation } from "react-i18next";
import type { AppMessagesAttentionResponse } from "../../types";
import { formatWhen } from "../../storedInstant";
import { OpenRow, OpenRows } from "../ui/OpenRows";

/**
 * The notices a person closed that are still true, each opening into what it holds now. Nothing to do
 * about them and no badge: they come back by themselves when something is added.
 */
export function AcknowledgedConditions({ conditions }: { conditions: AppMessagesAttentionResponse["acknowledged"] }) {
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
            </OpenRow>
          );
        })}
      </OpenRows>
    </>
  );
}
