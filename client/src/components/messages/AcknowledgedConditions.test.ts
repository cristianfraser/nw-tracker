import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { AcknowledgedConditions } from "./AcknowledgedConditions";

const html = (conditions: Parameters<typeof AcknowledgedConditions>[0]["conditions"]) => 
  renderToStaticMarkup(createElement(AcknowledgedConditions, { conditions, canWrite: true }));

describe("notices closed by hand that are still true", () => {
  it("lists each with how much it holds, and nothing when there is none", () => {
    expect(html([])).toBe("");
    const out = html([{ condition_key: "zz:a", title: "Synthetic gap", acknowledged_at: "2031-02-03 04:05:06", facts: ["one", "two"] }]);
    expect(out).toContain(i18n.t("activity.attention.acknowledged"));
    expect(out).toContain("Synthetic gap");
    expect(out).toContain(i18n.t("activity.attention.acknowledgedItems", { count: 2 }));
  });

  it("names the question of one that still waits for an answer", () => {
    const out = html([
      { condition_key: "zz:b", title: "Synthetic pair", acknowledged_at: "2031-02-03 04:05:06", facts: ["one"], card_split_question: { older_last4: "0001", newer_last4: "0002" } },
    ]);
    expect(out).toContain(i18n.t("cardSplit.question", { older: "0001", newer: "0002" }));
    const deposit = { movement_id: 1, account_id: 2, account_name: "Synthetic APV", occurred_on: "2031-02-01", amount: 1000, currency: "clp", contradicted: false };
    expect(html([{ condition_key: "zz:c", title: "Synthetic deposit", acknowledged_at: "2031-02-03 04:05:06", facts: ["one"], state_bonus_question: deposit }])).toContain(i18n.t("stateBonus.question"));
  });
});
