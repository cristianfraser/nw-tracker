import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ApiStatusError, apiErrorMessage, missingDataOfAnswer } from "../api";
import i18n from "../i18n";
import { queryKeys } from "../queries/keys";
import { TaxReturnPage } from "./TaxReturnPage";

describe("TaxReturnPage with a year whose return is refused", () => {
  it("still draws the year picker and the return switch, with the refusal in the body", async () => {
    // The server's refusal of foreign money of unknown cost, worded as the request layer words it.
    const refusal = apiErrorMessage(
      JSON.stringify({ error: "server text", code: "cost_basis_unknown", account: "Synthetic broker", date: "2098-06-01", units: 60, currency: "usd" })
    );
    expect(refusal).toContain("Synthetic broker");
    // Says where to enter it, in whichever language the fork is on.
    expect(refusal).toMatch(/account's page|página de la cuenta/);
    // As the page finds it after the failed request: an error on file, not asked again on mount.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    client.setQueryData(queryKeys.taxReturnYears(), {
      default_tax_year: 2099,
      years: [
        { tax_year: 2099, us_tax_year: 2098 },
        { tax_year: 2098, us_tax_year: null },
      ],
    });
    await client.prefetchQuery({ queryKey: queryKeys.taxReturn(null), queryFn: () => Promise.reject(new ApiStatusError(refusal, 409)) });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(TaxReturnPage)))
    );
    // Static markup escapes apostrophes.
    expect(html).toContain(refusal.replaceAll("'", "&#x27;"));
    expect(html).toContain('<option value="2099" selected="">');
    expect(html).toContain('<option value="2098">');
    // Both returns can be picked: the year has a US one.
    const buttons = html.match(/<button type="button"[^>]*aria-pressed="[a-z]+"[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons.join("")).not.toContain("disabled");
    // None of the failed year's figures or codes.
    expect(html).toContain('data-tile="tax-result"');
    expect(html).not.toContain('data-tile="f22"');
  });
});

describe("TaxReturnPage of an install with nothing to work a return from", () => {
  it("says what is missing in the muted line, not as an error", async () => {
    const missing = missingDataOfAnswer(409, JSON.stringify({ error: "server text", code: "no_data_yet", reason: "ledger" }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
    client.setQueryData(queryKeys.taxReturnYears(), { default_tax_year: 2099, years: [{ tax_year: 2099, us_tax_year: null }] });
    await client.prefetchQuery({ queryKey: queryKeys.taxReturn(null), queryFn: () => Promise.reject(new ApiStatusError("server text", 409, missing)) });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(TaxReturnPage)))
    );
    expect(html).toMatch(/<p class="muted">[^<]+<\/p>/);
    expect(html).toContain(i18n.t("common.noDataYet.ledger"));
    expect(html).not.toContain('class="error"');
    expect(html).not.toContain("server text");
  });
});

describe("the refusal of a year that uses coins of unknown cost", () => {
  it("says the coins came from outside the exchange, and names no shares", () => {
    const said = apiErrorMessage(JSON.stringify({ error: "server text", code: "cost_basis_unknown", account: "Synthetic coin", date: "2098-06-01", units: 0.12345678, coins: true }));
    expect(said).toMatch(/exchange/);
    expect(said).toMatch(/0[.,]12345678/);
    expect(said).not.toMatch(/shares|acciones/);
  });
});
