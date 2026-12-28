import { describe, expect, it } from "vitest";
import { INGEST_RUN_STEP_LINE_MAX, ingestNoticeConditionKey, type BrokerNotificationPlanRow, type BrokerNotificationsApplyDetails } from "nw-tracker-contracts";
import { brokerImportExitCode, brokerMailReviewNotices, brokerMailReviewSubject, reviewBrokerImport } from "./brokerMailReview.js";

function row(state: string, o: Partial<BrokerNotificationPlanRow> = {}): BrokerNotificationPlanRow {
  return { occurred_on: "2037-03-10", kind: "deposit", amount: 1000, currency: "clp", state, detail: "vitest detail", ...o } as BrokerNotificationPlanRow;
}

function details(o: Partial<BrokerNotificationsApplyDetails> = {}): BrokerNotificationsApplyDetails {
  return { planned: [], written: 0, incomplete: [], overdue_synthetic_retiros: [], ...o } as BrokerNotificationsApplyDetails;
}

describe("reviewBrokerImport", () => {
  it("finds nothing to say about booked and duplicate rows: no notice, exit 0", () => {
    const review = reviewBrokerImport(details({ planned: [row("new"), row("duplicate"), row("promoted"), row("creates_account")] }));
    expect(review).toEqual({ person: [], waiting: [], unrecognised: [], overdue: [], failures: [] });
    expect(brokerMailReviewNotices("fintual", review)).toEqual([]);
    expect(brokerImportExitCode(review, false)).toBe(0);
  });

  it("sorts a manual row by its code: waiting for the installation, or for a person", () => {
    const review = reviewBrokerImport(
      details({
        planned: [
          row("manual", { code: "undeclared_account" }),
          row("manual", { code: "position_history_missing", kind: "stock_split" }),
          row("manual", { code: "checking_line_ambiguous" }),
          row("manual", { code: "goal_name_ambiguous", kind: "withdrawal_paid" }),
          row("manual", { kind: "buy" }),
        ],
      })
    );
    expect(review.waiting.map((e) => e.label)).toEqual(["deposit: an account it names is not on file", "stock_split: the position's earlier history is not on file"]);
    expect(review.person.map((e) => e.label)).toEqual([
      "deposit: several checking lines may be it",
      "withdrawal_paid: two goals share the name",
      "buy: could not be booked as it stands",
    ]);
    expect(review.person[0]?.line).toContain("[checking_line_ambiguous] vitest detail");
    // Recorded states: the step passes.
    expect(review.failures).toEqual([]);
    expect(brokerImportExitCode(review, false)).toBe(0);
  });

  it("points a company name with no ticker to the app's question", () => {
    const review = reviewBrokerImport(details({ planned: [row("manual", { kind: "buy", code: "fund_name_unanswered" })] }));
    expect(brokerMailReviewNotices("fintual", review)[0]?.text).toContain("1 × buy: no ticker on file for its company name — looked up by itself, again if a lookup fails; nothing to do unless the app asks");
  });

  it("counts a known template with no amount, and a retiro request or cancellation nothing on file answers, as a person's", () => {
    const review = reviewBrokerImport(
      details({
        incomplete: [{ kind: "dividend", subject: "Recibiste dividendos", occurred_at: "2037-03-10T12:00:00.000Z" }],
        pending_arrivals: {
          written: [],
          landed: [],
          cancelled: [],
          expired: [],
          late_notified: [],
          requires_manual: [{ message_id: "<a@test>", subject: "Solicitaste un retiro", reason: "no account" }],
          ambiguous_payments: [{ id: 7, from_label: "Vitest goal", expected_on: "2037-03-12", amount: 1000, currency: "clp", paid_on: ["2037-03-13", "2037-03-14"] }],
          unmatched_cancellations: [{ message_id: "<b@test>", subject: "Cancelaste tu retiro", reason: "no request" }],
        },
      } as Partial<BrokerNotificationsApplyDetails>)
    );
    expect(review.person.map((e) => e.label)).toEqual([
      "dividend: the mail states no amount",
      "retiro request: names an account not on file",
      "retiro request: which payment answers it cannot be told",
      "retiro cancellation: names no one request",
    ]);
    expect(brokerImportExitCode(review, false)).toBe(0);
  });

  it("fails the step on a row that disagrees with the ledger, not on a retiro whose bank credit never came: that is a condition", () => {
    const conflict = reviewBrokerImport(details({ planned: [row("conflict", { kind: "stock_split" }), row("manual")] }));
    expect(conflict.failures).toHaveLength(1);
    expect(conflict.person).toHaveLength(1);
    expect(brokerImportExitCode(conflict, false)).toBe(1);
    const overdue = reviewBrokerImport(details({ overdue_synthetic_retiros: [{ movement_id: 7, paid_on: "2037-03-01", amount_clp: 5000, deadline: "2037-03-03" }] } as Partial<BrokerNotificationsApplyDetails>));
    expect(overdue.overdue[0]).toContain("synthesized retiro movement 7");
    expect(brokerImportExitCode(overdue, false)).toBe(0);
  });

  it("fails the step on a dollar withdrawal past its pay day, whatever the review holds", () => {
    expect(brokerImportExitCode(reviewBrokerImport(details()), true)).toBe(1);
  });

  it("passes on mails no template reads, money words or not: they are listed", () => {
    const review = reviewBrokerImport(
      details({
        unrecognised_templates: [
          { pattern: "Una novedad para ti", count: 212, money_words: false, latest_on: "2037-03-01" },
          { pattern: "Vendiste <n> acciones de Vitest Corp", count: 3, money_words: true, latest_on: "2037-03-09" },
        ],
      })
    );
    expect(brokerImportExitCode(review, false)).toBe(0);
    const [notice, ...rest] = brokerMailReviewNotices("fintual", review);
    expect(rest).toEqual([]);
    expect(notice?.text).toContain("215 of no known template");
    expect(notice?.text).toContain("212 × «Una novedad para ti»");
    expect(notice?.text).toContain("⚠ 3 × «Vendiste <n> acciones de Vitest Corp»");
  });
});

describe("brokerMailReviewNotices", () => {
  it("is one notice a broker, keyed by the broker, with the counts and each part's list", () => {
    const review = reviewBrokerImport(
      details({
        planned: [row("manual", { code: "checking_line_ambiguous" }), row("manual", { code: "checking_line_ambiguous" }), row("manual", { code: "undeclared_account" }), row("manual", { kind: "buy" })],
        unrecognised_templates: [{ pattern: "Una novedad para ti", count: 4, money_words: false, latest_on: "2037-03-01" }],
      })
    );
    const notices = brokerMailReviewNotices("racional", review);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.subject).toBe(brokerMailReviewSubject("racional"));
    expect(ingestNoticeConditionKey("broker-mail-review", notices[0]?.subject ?? "")).toBe("ingest-notice:broker-mail-review:racional");
    expect(notices[0]?.text).toBe(
      "Racional mail not booked: 3 need(s) a person, 1 wait(s) for the installation, 4 of no known template. Nothing was written for them; the import lists each one. " +
        "Needs a person: 2 × deposit: several checking lines may be it; 1 × buy: could not be booked as it stands. " +
        "Waits for what the installation lacks: 1 × deposit: an account it names is not on file. " +
        "No template reads (1 subject pattern(s); ⚠ names money or a trade): 4 × «Una novedad para ti»."
    );
  });

  it("stays within a report's line however many patterns there are, and says how many it left out", () => {
    const unrecognised_templates = Array.from({ length: 300 }, (_, i) => ({ pattern: `Vitest pattern number ${"x".repeat(i % 40)} ${i}`, count: 300 - i, money_words: i % 7 === 0, latest_on: "2037-03-01" }));
    const [notice] = brokerMailReviewNotices("fintual", reviewBrokerImport(details({ planned: [row("manual")], unrecognised_templates })));
    expect(notice?.text.length).toBeLessThanOrEqual(INGEST_RUN_STEP_LINE_MAX);
    expect(notice?.text).toMatch(/; and \d+ more\.$/);
    expect(notice?.text).toContain("Needs a person: 1 × deposit: could not be booked as it stands.");
  });
});
