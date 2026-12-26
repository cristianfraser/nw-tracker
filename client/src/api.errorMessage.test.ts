import { describe, expect, it } from "vitest";
import { apiErrorMessage, noDataReasonOf } from "./api";

describe("apiErrorMessage", () => {
  it("unwraps the server's { error } body", () => {
    expect(
      apiErrorMessage(JSON.stringify({ error: "Credit card master 7 has no credit_card_account_config.card_last4" }))
    ).toBe("Credit card master 7 has no credit_card_account_config.card_last4");
  });

  it("keeps any other body as the message", () => {
    expect(apiErrorMessage("upstream timeout")).toBe("upstream timeout");
    expect(apiErrorMessage(JSON.stringify({ errors: ["a", "b"] }))).toBe('{"errors":["a","b"]}');
    expect(apiErrorMessage(JSON.stringify({ error: "" }))).toBe('{"error":""}');
  });

  it("words a coded error itself: a display currency with no rates", () => {
    const message = apiErrorMessage(JSON.stringify({ error: "server English", code: "unit_without_rates", unit: "eur" }));
    expect(message).toContain("EUR");
    expect(message).not.toBe("server English");
  });

  it("words a coded error itself: a movement a cartola on file contradicts", () => {
    const body = JSON.stringify({ error: "server English", code: "checking_ledger_contradicted", account_id: 22, month: "2026-09", difference: 5000 });
    const message = apiErrorMessage(body);
    expect(message).toContain("2026-09");
    expect(message).not.toBe("server English");
  });

  it("words a coded error itself: a page with nothing to work from yet, whose reason the page reads", () => {
    const body = JSON.stringify({ error: "server English", code: "no_data_yet", reason: "ledger" });
    expect(apiErrorMessage(body)).not.toBe("server English");
    expect(noDataReasonOf(409, body)).toBe("ledger");
    expect(noDataReasonOf(500, body)).toBeNull();
    expect(noDataReasonOf(409, "upstream timeout")).toBeNull();
    expect(noDataReasonOf(409, JSON.stringify({ code: "series_not_synced" }))).toBeNull();
  });
});
