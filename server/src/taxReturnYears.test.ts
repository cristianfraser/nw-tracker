import { describe, expect, it } from "vitest";
import { portfolioStartYmd } from "./portfolioStart.js";
import { buildTaxReturnYears } from "./taxReturnYears.js";

describe("the year the tax page opens on", () => {
  const start = Number(portfolioStartYmd().slice(0, 4));

  it("is one it offers in the portfolio's first January to April: last year's income is before anything on file", () => {
    for (const day of ["01-01", "02-10", "04-30", "05-01"]) {
      const { default_tax_year, years } = buildTaxReturnYears(`${start}-${day}`);
      expect([day, default_tax_year]).toEqual([day, start + 1]);
      expect(years.map((y) => y.tax_year)).toContain(default_tax_year);
    }
  });
});
