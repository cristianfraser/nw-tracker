import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ConditionFindingDto } from "nw-tracker-contracts/dto/conditionFindings";
import type { AppMessageOpenCondition } from "../../types";
import { TriageBlock } from "./TriageBlock";

function condition(options: ConditionFindingDto["options"]): AppMessageOpenCondition {
  const finding: ConditionFindingDto = {
    id: 21,
    condition_key: "grocery-receipt:vitest/one",
    episode_message_id: 1,
    basis_message_id: 1,
    job_id: 1,
    verdict: "data_fix",
    confidence: "high",
    summary: "Synthetic summary",
    evidence: [],
    options,
    questions: [],
    missing_evidence: null,
    expect_by: null,
    answers_seen: [],
    answered_question_ids: [],
    model: "rules",
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    snapshot_at: "2031-02-03T10:00:00Z",
    created_at: "2031-02-03 10:00:00",
    applied_option: null,
    applied_at: null,
    applied_by: null,
    confirmed_at: null,
    unconfirmed_at: null,
    undone_at: null,
    dismissed_at: null,
    disclosure_choice: null,
    stale: false,
    can_undo: false,
    reviews: [],
    accounts: [],
    shadow: null,
  };
  return {
    message: {
      id: 1,
      kind: "notification",
      created_at: "2031-02-03 09:00:00",
      read_at: null,
      title: "Synthetic condition",
      body: "x",
      condition_key: "grocery-receipt:vitest/one",
      resolved_at: null,
      job_id: null,
    },
    open_count: 1,
    since: "2031-02-03 09:00:00",
    finding,
    triageable: true,
    triage: null,
  };
}

function render(c: AppMessageOpenCondition, rights: { canWrite: boolean; mayApply?: boolean } = { canWrite: true }): string {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(MemoryRouter, null, createElement(TriageBlock, { condition: c, ...rights }))
    )
  );
}

const MOVEMENT_OPTION: ConditionFindingDto["options"][number] = {
  id: "a",
  label: "Book the listed interest",
  why: "Synthetic why",
  actions: [
    {
      kind: "movement_create",
      account_id: 7,
      body: { amount: 1, currency: "usd" },
      expect_absent: { occurred_on: "2031-02-01", flow_kind: "savings_earnings", amount: 1 },
    },
  ],
  code_pointers: [],
  pattern: null,
  proof: { before_diff: -1, after_diff: 0, within_tolerance: true },
};

describe("TriageBlock", () => {
  it("labels a data fix with no action «By hand» and offers no Preview or Apply", () => {
    const html = render(
      condition([{ id: "a", label: "Correct the printed date", why: "Synthetic why", actions: [], code_pointers: [], pattern: null, proof: null }])
    );
    // Vitest renders Spanish (languagePreference.ts).
    expect(html).toContain("A mano");
    expect(html).toContain("Correct the printed date");
    expect(html).not.toContain("Previsualizar");
    expect(html).not.toContain("Aplicar");
  });

  it("on the demo shows the fix's own buttons and leaves out the reply box", () => {
    const html = render(condition([MOVEMENT_OPTION]), { canWrite: false, mayApply: true });
    expect(html).toContain("Previsualizar");
    expect(html).toContain("Aplicar");
    expect(html).toContain("No es correcto");
    expect(html).not.toContain("<textarea");
  });

  it("with neither right shows no button", () => {
    const html = render(condition([MOVEMENT_OPTION]), { canWrite: false });
    expect(html).not.toContain("Previsualizar");
    expect(html).not.toContain("No es correcto");
  });
});
