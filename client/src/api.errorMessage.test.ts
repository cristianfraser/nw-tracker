import { describe, expect, it } from "vitest";
import { apiErrorMessage, missingDataOfAnswer } from "./api";
import i18n from "./i18n";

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

  it("words a coded error itself: a refund filed outside spending", () => {
    const body = JSON.stringify({ error: "server English", code: "refund_not_spending" });
    expect(apiErrorMessage(body)).toBe(i18n.t("expenses.creditCard.lineRow.refund.notSpending"));
  });

  it("words a coded error itself: a page with nothing to work from yet, which the page reads as its empty state", () => {
    const body = JSON.stringify({ error: "server English", code: "no_data_yet", reason: "ledger" });
    expect(apiErrorMessage(body)).not.toBe("server English");
    expect(missingDataOfAnswer(409, body)).toEqual({ key: "common.noDataYet.ledger" });
    expect(missingDataOfAnswer(409, JSON.stringify({ code: "no_data_yet", reason: "net_worth" }))).toEqual({ key: "common.noDataYet.net_worth" });
    // The same install before its first market sync, by the page's own series or its display unit.
    expect(missingDataOfAnswer(409, JSON.stringify({ code: "series_not_synced", series: "observado_usd" }))).toEqual({ key: "common.seriesNotSynced.observado_usd" });
    expect(missingDataOfAnswer(409, JSON.stringify({ code: "unit_without_rates", unit: "usd" }))).toEqual({ key: "common.unitWithoutRates", params: { unit: "USD" } });
    expect(missingDataOfAnswer(500, body)).toBeNull();
    for (const other of ["upstream timeout", "{ cut off", JSON.stringify({ code: "series_not_synced" }), JSON.stringify({ error: "client_outdated", api_version: 9 })]) {
      expect(missingDataOfAnswer(409, other)).toBeNull();
    }
  });
});
