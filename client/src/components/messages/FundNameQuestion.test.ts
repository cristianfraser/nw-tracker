import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { BrokerFundNameQuestionDto } from "../../types";
import { FundNameQuestion } from "./FundNameQuestion";

const question: BrokerFundNameQuestionDto = {
  broker: "fintual",
  name: "Vitest Harbor PBC",
  reason: "several_listings",
  currency: "usd",
  candidates: [
    { symbol: "VHBR", name: "Vitest Harbor, Inc.", exchange: "NMS" },
    { symbol: "VHBB", name: null, exchange: null },
  ],
  trades: Array.from({ length: 7 }, (_, i) => ({ day: `2097-03-1${i}`, kind: "buy" as const, units: "0.5", price: 100 })),
};
const render = (canWrite: boolean) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(FundNameQuestion, { question, canWrite })));

describe("FundNameQuestion", () => {
  it("offers each proposal and a field, and counts the trades it does not list", () => {
    const html = render(true);
    expect(html).toContain("VHBR · Vitest Harbor, Inc.");
    expect(html).toContain("<form");
    expect(html.match(/2097-03-1/g)).toHaveLength(5);
  });

  it("only names what was found where nothing can be written", () => {
    const html = render(false);
    expect(html).not.toContain("<form");
    expect(html).toContain("VHBR · VHBB");
  });
});
