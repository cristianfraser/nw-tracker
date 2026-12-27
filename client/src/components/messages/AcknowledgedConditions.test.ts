import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { AcknowledgedConditions } from "./AcknowledgedConditions";

const html = (conditions: Parameters<typeof AcknowledgedConditions>[0]["conditions"]) => 
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(AcknowledgedConditions, { conditions, canWrite: true })));

describe("notices closed by hand that are still true", () => {
  it("lists each with how much it holds, and nothing when there is none", () => {
    expect(html([])).toBe("");
    const out = html([{ condition_key: "zz:a", title: "Synthetic gap", acknowledged_at: "2031-02-03 04:05:06", facts: ["one", "two"] }]);
    expect(out).toContain(i18n.t("activity.attention.acknowledged"));
    expect(out).toContain("Synthetic gap");
    expect(out).toContain(i18n.t("activity.attention.acknowledgedItems", { count: 2 }));
  });

  it("still asks whether two accounts are one card, with both answers", () => {
    const out = html([
      { condition_key: "zz:b", title: "Synthetic pair", acknowledged_at: "2031-02-03 04:05:06", facts: ["one"], card_split_question: { older_last4: "0001", newer_last4: "0002" } },
    ]);
    expect(out).toContain(i18n.t("cardSplit.yes", { older: "0001", newer: "0002" }));
    expect(out).toContain(i18n.t("cardSplit.no"));
  });
});
