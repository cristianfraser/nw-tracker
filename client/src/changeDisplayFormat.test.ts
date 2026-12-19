import { afterEach, describe, expect, it } from "vitest";
import { formatShortChange, pctChangeNumberFlowParts, setDecimalSeparatorForFormatting } from "./format";
import { cardPeriodPct, navCardPct, navNodeShowsPct, navPctValue } from "./navCardPct";
import type { NavPctByPeriod } from "./types";

afterEach(() => setDecimalSeparatorForFormatting("comma"));

/** A pct part as the chip draws it (NumberFlow formats `value` with `locales` + `format`). */
function pctText(fraction: number, decimals: number): string {
  const p = pctChangeNumberFlowParts(fraction, decimals);
  return `${new Intl.NumberFormat(p.locales, p.format).format(p.value)}${p.suffix}`;
}

describe("formatShortChange", () => {
  it("writes a peso change short in each form, unsigned", () => {
    setDecimalSeparatorForFormatting("comma");
    expect(formatShortChange(1_219_504, "clp", "m1")).toBe("1,2M");
    expect(formatShortChange(1_219_504, "clp", "m2")).toBe("1,22M");
    expect(formatShortChange(-1_219_504, "clp", "m3")).toBe("1,220M");
    expect(formatShortChange(41_204_880, "clp", "m2")).toBe("41,20M");
    expect(formatShortChange(1_219_504, "clp", "mm")).toBe("1,2\u00A0MM");
  });

  it("writes thousands whole, and promotes a figure that rounds to 1.000k to millions", () => {
    expect(formatShortChange(131_420, "clp", "m2")).toBe("131k");
    expect(formatShortChange(-131_420, "clp", "m1")).toBe("131k");
    // Vitest runs in Spanish: the Chilean form says «mil».
    expect(formatShortChange(131_420, "clp", "mm")).toBe("131\u00A0mil");
    expect(formatShortChange(999_600, "clp", "m2")).toBe("1,00M");
  });

  it("follows the decimal separator", () => {
    setDecimalSeparatorForFormatting("period");
    expect(formatShortChange(1_219_504, "clp", "m2")).toBe("1.22M");
    expect(formatShortChange(1_234_567_890, "clp", "m1")).toBe("1,234.6M");
  });

  it("keeps the change in full under a thousand, with the form off, and in a currency with decimals", () => {
    expect(formatShortChange(999, "clp", "m2")).toBeNull();
    expect(formatShortChange(0, "clp", "m2")).toBeNull();
    expect(formatShortChange(5_000_000, "clp", "off")).toBeNull();
    expect(formatShortChange(5_000_000, "usd", "m2")).toBeNull();
    expect(formatShortChange(Number.NaN, "clp", "m2")).toBeNull();
  });
});

describe("pctChangeNumberFlowParts", () => {
  it("reads the server's fraction as a percent, unsigned, at the chosen decimals", () => {
    setDecimalSeparatorForFormatting("comma");
    expect(pctText(0.0045, 1)).toBe("0,5%");
    expect(pctText(-0.0146, 1)).toBe("1,5%");
    expect(pctText(0.1790, 0)).toBe("18%");
    expect(pctText(0.02234, 2)).toBe("2,23%");
    expect(pctText(0, 1)).toBe("0,0%");
  });

  it("follows the decimal separator", () => {
    setDecimalSeparatorForFormatting("period");
    expect(pctText(0.0045, 1)).toBe("0.5%");
  });
});

describe("navCardPct", () => {
  const cell = (value: number | null) => ({ value });
  const rowPct: NavPctByPeriod = { day: cell(0.01), month: cell(0.02), year: cell(null), total: { value: 0.5, on_deposits: 0.4 } };
  const parentPct: NavPctByPeriod = { day: cell(0.03), month: cell(0.04), year: cell(0.05), total: cell(0.6) };
  const entry = { row_pct: rowPct, parent_pct: parentPct };

  it("pairs the child metrics with row_pct and the parent metrics with parent_pct, as the accounts table reads them", () => {
    expect(navCardPct(entry, "child")).toBe(rowPct);
    expect(navCardPct(entry, "parent")).toBe(parentPct);
  });

  it("reads a period's fraction, null when the server has none", () => {
    expect(navPctValue(rowPct, "month")).toBe(0.02);
    expect(navPctValue(rowPct, "year")).toBeNull();
    expect(navPctValue({ ...rowPct, day: cell(Number.NaN) }, "day")).toBeNull();
  });

  it("gives a card with no % (a liability) undefined, not null", () => {
    expect(cardPeriodPct(undefined, "day")).toBeUndefined();
    expect(cardPeriodPct(parentPct, "total")).toBe(0.6);
    expect(cardPeriodPct(rowPct, "year")).toBeNull();
  });
});

describe("navNodeShowsPct", () => {
  it("shows no % for the Pasivos root or a liability group, whatever its kind reads", () => {
    expect(navNodeShowsPct({ group_kind: "liability_group" })).toBe(false);
    expect(navNodeShowsPct({ group_kind: "bucket", liability_group_id: 7 })).toBe(false);
    expect(navNodeShowsPct({ group_kind: "bucket" })).toBe(true);
    expect(navNodeShowsPct({ group_kind: "nav_bucket" })).toBe(true);
  });
});
