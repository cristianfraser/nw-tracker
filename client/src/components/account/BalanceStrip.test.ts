import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CheckingBalanceStripDto } from "../../types";
import { BalanceStrip } from "./CheckingStatement";

/** A synthetic strip of three months, the middle one a history gap. */
const strip = (history_gaps: CheckingBalanceStripDto["history_gaps"]): CheckingBalanceStripDto => ({
  range: "total",
  from: "2031-01-01",
  to: "2031-03-31",
  low: 100,
  high: 300,
  zero_y: 0,
  points: [
    { date: "2031-01-01", balance: 100, x: 0, y: 1 / 3 },
    { date: "2031-02-28", balance: 300, x: 0.65, y: 1 },
    { date: "2031-03-31", balance: 300, x: 1, y: 1 },
  ],
  months: [
    { period_month: "2031-01", x0: 0, x1: 0.34 },
    { period_month: "2031-02", x0: 0.34, x1: 0.66 },
    { period_month: "2031-03", x0: 0.66, x1: 1 },
  ],
  label_every: "month",
  history_gaps,
});

const render = (s: CheckingBalanceStripDto) =>
  renderToStaticMarkup(createElement(BalanceStrip, { strip: s, currency: "clp", activeMonth: null, onPickMonth: () => {} }));

describe("BalanceStrip", () => {
  it("draws a history gap as a span where the server placed it, and names it for a reader", () => {
    const html = render(
      strip([
        {
          from_day: "2031-02-01",
          to_day: "2031-02-28",
          first_missing_month: "2031-02",
          last_missing_month: "2031-02",
          balance_before: 100,
          balance_after: 300,
          net: 200,
          x0: 0.25,
          x1: 0.75,
        },
      ])
    );
    expect(html).toMatch(/data-history-gap="2031-02-01"[^>]*style="left:25%;width:50%"/);
    expect(html).toMatch(/aria-label="[^"]*2031-02-01[^"]*2031-02-28[^"]*\+200[^"]*"/);
  });

  it("draws nothing for a strip with no open gap", () => {
    const html = render(strip([]));
    expect(html).not.toContain("data-history-gap");
    expect(html).toMatch(/aria-label="[^".]+"/);
  });
});
