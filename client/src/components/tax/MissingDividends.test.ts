import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "../../i18n";
import { MissingDividendsSection, missingDividendFacts } from "./MissingDividends";

const dividend = { date: "2024-01-31", ticker: "VTAAA", net: 2.72, currency: "usd" };

describe("dividends missing from a return", () => {
  it("says so in the header and in a section, and nothing in a year with none", () => {
    expect(missingDividendFacts(i18n.t, [])).toEqual([]);
    expect(renderToStaticMarkup(createElement(MissingDividendsSection, { dividends: [] }))).toBe("");

    const [fact] = missingDividendFacts(i18n.t, [dividend, { ...dividend, date: "2024-04-30" }]);
    expect(fact).toMatchObject({ tone: "bad", value: i18n.t("taxReturn.missingDividends.fact", { count: 2 }) });
    expect(renderToStaticMarkup(createElement(MissingDividendsSection, { dividends: [dividend] }))).toContain(i18n.t("taxReturn.missingDividends.title"));
  });
});
