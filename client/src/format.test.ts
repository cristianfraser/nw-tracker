import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountingCurrencyNumberFlowParts,
  adaptiveAccountingNumberFlowParts,
  cardValueFractionPadding,
  adaptiveUsdFractionDigits,
  amountFitsCoin,
  formatClp,
  formatCurrency,
  formatCurrencyFine,
  formatMoney,
  currencySymbol,
  roundCardValue,
  setCurrencyRegistry,
  formatCompactMoney,
  formatCcExpenseLineAmount,
  formatGroupedDecimal,
  formatGroupedDecimalExact,
  formatNumberInput,
  formatPct,
  formatPctCompactParts,
  formatUsd,
  formatUsdFine,
  minAdaptiveUsdFractionDigits,
  parseNumberInput,
  parseNumberInputOrThrow,
  roundUsdAdaptive,
  setDecimalSeparatorForFormatting,
  formatUnitsShort,
} from "./format";
import type { DecimalSeparator } from "./numberFormatPreference";

// Formatting follows the decimal-separator preference (seeded from the machine
// timezone at module load) — pin it so tests don't depend on where they run.
beforeEach(() => setDecimalSeparatorForFormatting("comma"));
afterEach(() => setDecimalSeparatorForFormatting("comma"));

describe("formatClp", () => {
  it("formats negatives with accounting parentheses", () => {
    expect(formatClp(-1234)).toBe("($1.234)");
  });

  it("returns em dash for non-finite values", () => {
    expect(formatClp(Number.NaN)).toBe("—");
  });
});

describe("formatCompactMoney", () => {
  it("drops the currency qualifier — USD and CLP both read as a bare symbol", () => {
    expect(formatCompactMoney(10_000_000, "clp")).toBe("$10M");
    expect(formatCompactMoney(10_000_000, "usd")).toBe("$10M");
    expect(formatCompactMoney(350_000, "usd")).toBe("$350k");
    // The full `US$` form must never leak back in for a space-constrained surface.
    expect(formatCompactMoney(350_000, "usd")).not.toContain("US$");
  });

  it("switches k → M at a million and stays in M above a billion", () => {
    expect(formatCompactMoney(999, "clp")).toBe("$999");
    expect(formatCompactMoney(1_000, "clp")).toBe("$1k");
    expect(formatCompactMoney(999_999, "clp")).toBe("$1M");
    expect(formatCompactMoney(1_000_000, "clp")).toBe("$1M");
    // One suffix per magnitude: `MM` next to `M` reads as a typo at axis size.
    expect(formatCompactMoney(1_400_000_000, "clp")).toBe("$1.400M");
  });

  it("carries one decimal below 100 and none above, trailing zeros trimmed", () => {
    expect(formatCompactMoney(2_500_000, "clp")).toBe("$2,5M");
    expect(formatCompactMoney(2_000_000, "clp")).toBe("$2M");
    expect(formatCompactMoney(95_817_344, "clp")).toBe("$95,8M");
    expect(formatCompactMoney(248_000_000, "clp")).toBe("$248M");
    expect(formatCompactMoney(1_500, "clp")).toBe("$1,5k");
  });

  it("follows the separator preference", () => {
    setDecimalSeparatorForFormatting("period");
    expect(formatCompactMoney(2_500_000, "clp")).toBe("$2.5M");
    expect(formatCompactMoney(1_400_000_000, "clp")).toBe("$1,400M");
  });

  it("keeps accounting parentheses for negatives and an em dash for non-finite", () => {
    expect(formatCompactMoney(-5_000_000, "clp")).toBe("($5M)");
    expect(formatCompactMoney(-350_000, "usd")).toBe("($350k)");
    expect(formatCompactMoney(0, "clp")).toBe("$0");
    expect(formatCompactMoney(Number.NaN, "clp")).toBe("—");
  });
});

describe("formatPct", () => {
  it("follows the active separator convention", () => {
    setDecimalSeparatorForFormatting("comma");
    expect(formatPct(12.345)).toBe("12,35%");
    expect(formatPct(-3.2, 1)).toBe("-3,2%");
    setDecimalSeparatorForFormatting("period");
    expect(formatPct(12.345)).toBe("12.35%");
  });

  it("prints no minus sign on a figure that rounds to zero", () => {
    setDecimalSeparatorForFormatting("comma");
    expect(formatPct(-6e-18)).toBe("0,00%");
    expect(formatPct(-0.004)).toBe("0,00%");
    expect(formatPct(-0.006)).toBe("-0,01%");
    expect(formatGroupedDecimal(-0.4, 0)).toBe("0");
    expect(formatMoney({ value: -0.001, currency: "usd" })).toBe("US$0,00");
    expect(formatMoney({ value: -0.01, currency: "usd" })).toBe("(US$0,01)");
  });

  it("returns em dash for null and non-finite values", () => {
    expect(formatPct(null)).toBe("—");
    expect(formatPct(Number.NaN)).toBe("—");
  });
});

describe("formatPctCompactParts", () => {
  it("keeps one decimal below 100 %, none from 100 %, a multiple from 1.000 %", () => {
    expect(formatPctCompactParts(4.21).text).toBe("+4,2%");
    expect(formatPctCompactParts(-22.16).text).toBe("-22,2%");
    expect(formatPctCompactParts(331.8).text).toBe("+332%");
    expect(formatPctCompactParts(10654.2).text).toBe("×108");
    expect(formatPctCompactParts(-0.01).text).toBe("0,0%");
  });

  it("decides each step on the rounded figure", () => {
    expect(formatPctCompactParts(99.96).text).toBe("+100%");
    expect(formatPctCompactParts(99.94).text).toBe("+99,9%");
    expect(formatPctCompactParts(999.6).text).toBe("×11");
    expect(formatPctCompactParts(999.4).text).toBe("+999%");
    expect(formatPctCompactParts(-0.04)).toEqual({ text: "0,0%", sign: 0 });
    expect(formatPctCompactParts(-0.06)).toEqual({ text: "-0,1%", sign: -1 });
  });
});

describe("formatMoney precision options", () => {
  it("prints a fixed number of decimals when asked, pesos included", () => {
    expect(formatMoney({ value: 40_763.45, currency: "clp" }, { digits: 2 })).toBe("$40.763,45");
    expect(formatMoney({ value: 40_763.45, currency: "clp" })).toBe("$40.763");
  });

  it("prints up to the digits a currency is counted in with precision full", () => {
    setCurrencyRegistry([{ code: "zzy", symbol: "ZY", minor_digits: 4, display_digits: 2, symbol_after: true }]);
    expect(formatMoney({ value: 7.1432, currency: "zzy" })).toBe("7,14\u00A0ZY");
    expect(formatMoney({ value: 7.1432, currency: "zzy" }, { precision: "full" })).toBe("7,1432\u00A0ZY");
    expect(formatMoney({ value: 7.1, currency: "zzy" }, { precision: "full" })).toBe("7,10\u00A0ZY");
  });
});

describe("decimal-separator preference applies to every currency", () => {
  it("comma preference formats USD with comma decimals too", () => {
    expect(formatUsd(123_456)).toBe("US$123.456");
    expect(formatUsdFine(1_234.56)).toBe("US$1.234,56");
  });

  it("period preference formats CLP and UF with period decimals too", () => {
    setDecimalSeparatorForFormatting("period");
    expect(formatClp(-1234)).toBe("($1,234)");
    expect(formatClp(95_817_344)).toBe("$95,817,344");
    expect(formatMoney({ value: 40_763.45, currency: "clp" }, { digits: 2 })).toBe("$40,763.45");
    expect(formatUsdFine(1_234.56)).toBe("US$1,234.56");
    expect(formatGroupedDecimal(1_234.5, 2)).toBe("1,234.50");
  });
});

describe("formatGroupedDecimalExact", () => {
  it("groups the digits and keeps every fraction digit in the active convention", () => {
    expect(formatGroupedDecimalExact(1_234.5678)).toBe("1.234,5678");
    expect(formatGroupedDecimalExact(-1_500_000)).toBe("-1.500.000");
    expect(formatGroupedDecimalExact(1.5e-7)).toBe("0,00000015");
    setDecimalSeparatorForFormatting("period");
    expect(formatGroupedDecimalExact(1_234.5678)).toBe("1,234.5678");
  });
});

describe("adaptive USD decimals (summary-card balances / deltas)", () => {
  it("keeps ≥4 significant digits capped at cents", () => {
    expect(adaptiveUsdFractionDigits(4.56)).toBe(2);
    expect(adaptiveUsdFractionDigits(54.3)).toBe(2);
    expect(adaptiveUsdFractionDigits(100)).toBe(1);
    expect(adaptiveUsdFractionDigits(772.4)).toBe(1);
    expect(adaptiveUsdFractionDigits(1000)).toBe(0);
    expect(adaptiveUsdFractionDigits(4478)).toBe(0);
  });

  it("rounds to the adaptive precision", () => {
    expect(roundUsdAdaptive(4.567)).toBe(4.57);
    expect(roundUsdAdaptive(-54.327)).toBe(-54.33);
    expect(roundUsdAdaptive(772.44)).toBe(772.4);
    expect(roundUsdAdaptive(4478.4)).toBe(4478);
  });

  it("group digits are the least adaptive decimals — largest amount wins", () => {
    expect(minAdaptiveUsdFractionDigits([42.41, 2.48])).toBe(2);
    expect(minAdaptiveUsdFractionDigits([425.03, -147.82])).toBe(1);
    expect(minAdaptiveUsdFractionDigits([16512.34, 122.29, 4.96])).toBe(0);
    expect(minAdaptiveUsdFractionDigits([159.78, null, 4.96])).toBe(1);
    expect(minAdaptiveUsdFractionDigits([null, undefined])).toBe(0);
  });

  it("number-flow parts carry the adaptive fraction digits, trailing zeros printed", () => {
    const small = adaptiveAccountingNumberFlowParts(4.567, "usd", "bare");
    expect(small.value).toBe(4.57);
    expect(small.format.maximumFractionDigits).toBe(2);
    expect(small.format.minimumFractionDigits).toBe(2);
    expect(small.prefix).toBe("$");

    const mid = adaptiveAccountingNumberFlowParts(-54.327, "usd", "bare");
    expect(mid.value).toBe(54.33);
    expect(mid.format.maximumFractionDigits).toBe(2);
    expect(mid.prefix).toBe("($");
    expect(mid.suffix).toBe(")");

    const round = adaptiveAccountingNumberFlowParts(55.004, "usd", "bare");
    expect(round.value).toBe(55);
    expect(round.format.minimumFractionDigits).toBe(2);

    const big = adaptiveAccountingNumberFlowParts(4478.4, "usd", "bare");
    expect(big.value).toBe(4478);
    expect(big.format.maximumFractionDigits).toBe(0);
  });

  it("fixed fraction digits pin sub-balance decimals (no trimming)", () => {
    const padded = adaptiveAccountingNumberFlowParts(55.004, "usd", "bare", 2);
    expect(padded.value).toBe(55);
    expect(padded.format.minimumFractionDigits).toBe(2);
    expect(padded.format.maximumFractionDigits).toBe(2);

    // Fixed digits override the magnitude band (large sibling aligned to a small one).
    const large = adaptiveAccountingNumberFlowParts(16512.345, "usd", "bare", 2);
    expect(large.value).toBe(16512.35);
    expect(large.format.minimumFractionDigits).toBe(2);

    const whole = adaptiveAccountingNumberFlowParts(-42.518, "usd", "bare", 0);
    expect(whole.value).toBe(43);
    expect(whole.prefix).toBe("($");
    expect(whole.format.maximumFractionDigits).toBe(0);
  });

  it("counts the trailing zeros that only pad a card value's decimals", () => {
    expect(cardValueFractionPadding(55.004, "usd")).toEqual({ fractionDigits: 2, padding: 2 });
    expect(cardValueFractionPadding(-42.4, "usd")).toEqual({ fractionDigits: 2, padding: 1 });
    expect(cardValueFractionPadding(42.41, "usd")).toEqual({ fractionDigits: 2, padding: 0 });
    expect(cardValueFractionPadding(420, "usd")).toEqual({ fractionDigits: 1, padding: 1 });
    expect(cardValueFractionPadding(4478.4, "usd")).toEqual({ fractionDigits: 0, padding: 0 });
    // Pinned decimals pad too; a currency without minor units has none.
    expect(cardValueFractionPadding(16512.3, "usd", 2)).toEqual({ fractionDigits: 2, padding: 1 });
    expect(cardValueFractionPadding(1500, "clp")).toEqual({ fractionDigits: 0, padding: 0 });
  });

  it("negatives that round to zero lose the accounting parentheses", () => {
    const parts = adaptiveAccountingNumberFlowParts(-0.004, "usd", "bare");
    expect(parts.value).toBe(0);
    expect(parts.prefix).toBe("$");
    expect(parts.suffix).toBe("");
  });
});

describe("accountingCurrencyNumberFlowParts", () => {
  it("locales follow the separator preference", () => {
    expect(accountingCurrencyNumberFlowParts(100, "clp", "bare").locales).toBe("es-CL");
    setDecimalSeparatorForFormatting("period");
    expect(accountingCurrencyNumberFlowParts(100, "clp", "bare").locales).toBe("en-US");
  });
});

describe("formatCcExpenseLineAmount", () => {
  it("shows CLP with optional USD parenthetical", () => {
    expect(formatCcExpenseLineAmount(50_000, 60)).toContain("50");
    expect(formatCcExpenseLineAmount(50_000, 60)).toContain("60");
  });
});

const BOTH_SEPARATORS: DecimalSeparator[] = ["comma", "period"];

function parsedValue(raw: string, sep: DecimalSeparator): number | null {
  const parsed = parseNumberInput(raw, sep);
  if (!parsed.ok) throw new Error(`expected "${raw}" to parse under ${sep}: ${parsed.message}`);
  return parsed.value;
}

describe("parseNumberInput", () => {
  it("reads an empty field as no value under either setting", () => {
    for (const sep of BOTH_SEPARATORS) {
      expect(parseNumberInput("", sep)).toEqual({ ok: true, value: null });
      expect(parseNumberInput("   ", sep)).toEqual({ ok: true, value: null });
    }
  });

  it("settles an ambiguous single mark + three digits by the setting", () => {
    expect(parsedValue("1.500", "comma")).toBe(1500);
    expect(parsedValue("1,500", "comma")).toBe(1.5);
    expect(parsedValue("1.500", "period")).toBe(1.5);
    expect(parsedValue("1,500", "period")).toBe(1500);
    expect(parsedValue("-1.500", "comma")).toBe(-1500);
    expect(parsedValue("-1.500", "period")).toBe(-1.5);
    expect(parsedValue("999,999", "period")).toBe(999_999);
    expect(parsedValue("999,999", "comma")).toBe(999.999);
  });

  it("reads a number that fits only one convention that way, whatever the setting", () => {
    for (const sep of BOTH_SEPARATORS) {
      expect(parsedValue("1500", sep)).toBe(1500);
      expect(parsedValue("1500,5", sep)).toBe(1500.5);
      expect(parsedValue("1500.5", sep)).toBe(1500.5);
      expect(parsedValue("1.5", sep)).toBe(1.5);
      expect(parsedValue("1,5", sep)).toBe(1.5);
      expect(parsedValue("1.500.000", sep)).toBe(1_500_000);
      expect(parsedValue("1,500,000", sep)).toBe(1_500_000);
      expect(parsedValue("1,234.56", sep)).toBe(1234.56);
      expect(parsedValue("1.234,56", sep)).toBe(1234.56);
      expect(parsedValue("12.345.678,9", sep)).toBe(12_345_678.9);
      // A four-digit head or a two/four-digit tail can't be thousands grouping.
      expect(parsedValue("1234.567", sep)).toBe(1234.567);
      expect(parsedValue("12,3456", sep)).toBe(12.3456);
      // Grouping never follows a lone zero, and a bare fraction is a decimal.
      expect(parsedValue("0.500", sep)).toBe(0.5);
      expect(parsedValue("0,500", sep)).toBe(0.5);
      expect(parsedValue(",5", sep)).toBe(0.5);
      expect(parsedValue(".5", sep)).toBe(0.5);
      expect(parsedValue("  1.5  ", sep)).toBe(1.5);
    }
  });

  it("reads negatives, and zero without a sign", () => {
    for (const sep of BOTH_SEPARATORS) {
      expect(parsedValue("-42", sep)).toBe(-42);
      expect(parsedValue("-1.234,56", sep)).toBe(-1234.56);
      expect(parsedValue("-2.500.000", sep)).toBe(-2_500_000);
      expect(Object.is(parsedValue("-0", sep), 0)).toBe(true);
      expect(Object.is(parsedValue("-0,0", sep), 0)).toBe(true);
    }
  });

  it("rejects malformed input under either setting", () => {
    const malformed = [
      "1.50.000",
      "1,2,3",
      "0.500.000",
      "1.234,5.6",
      "1,23.45",
      "1.234.5",
      "5.",
      "5,",
      ".",
      "-",
      "--5",
      "+5",
      "1 500",
      "1e6",
      "abc",
      "$1.500",
      "12%",
    ];
    for (const sep of BOTH_SEPARATORS) {
      for (const raw of malformed) {
        expect(parseNumberInput(raw, sep).ok, `${raw} under ${sep}`).toBe(false);
      }
    }
  });

  it("names the input and the setting's marks in the rejection message", () => {
    const comma = parseNumberInput("1,2,3", "comma");
    expect(comma.ok).toBe(false);
    if (!comma.ok) {
      expect(comma.message).toContain("1,2,3");
      expect(comma.message).toContain("1.234,56");
    }
    const period = parseNumberInput("1.50.000", "period");
    expect(period.ok).toBe(false);
    if (!period.ok) {
      expect(period.message).toContain("1.50.000");
      expect(period.message).toContain("1,234.56");
    }
  });

  it("defaults to the active decimal-separator preference", () => {
    setDecimalSeparatorForFormatting("comma");
    expect(parseNumberInput("1.500")).toEqual({ ok: true, value: 1500 });
    setDecimalSeparatorForFormatting("period");
    expect(parseNumberInput("1.500")).toEqual({ ok: true, value: 1.5 });
  });
});

describe("parseNumberInputOrThrow", () => {
  it("returns the value, null for an empty field, and throws the message when malformed", () => {
    expect(parseNumberInputOrThrow("1.500")).toBe(1500);
    expect(parseNumberInputOrThrow("")).toBeNull();
    const rejected = parseNumberInput("1.50.000");
    expect(rejected.ok).toBe(false);
    expect(() => parseNumberInputOrThrow("1.50.000")).toThrow(
      rejected.ok ? "unreachable" : rejected.message
    );
  });
});

describe("formatNumberInput", () => {
  it("writes the active decimal mark with no grouping", () => {
    expect(formatNumberInput(1.125)).toBe("1,125");
    expect(formatNumberInput(1_500_000)).toBe("1500000");
    expect(formatNumberInput(-2.5)).toBe("-2,5");
    setDecimalSeparatorForFormatting("period");
    expect(formatNumberInput(1.125)).toBe("1.125");
    expect(formatNumberInput(1_500_000)).toBe("1500000");
  });

  it("spells out numbers String() would write in exponent notation", () => {
    expect(formatNumberInput(1.5e-7)).toBe("0,00000015");
    expect(formatNumberInput(-2e-7)).toBe("-0,0000002");
    expect(formatNumberInput(1e21)).toBe("1000000000000000000000");
    expect(formatNumberInput(1.2345e21)).toBe("1234500000000000000000");
  });

  it("round-trips through parseNumberInput under either setting", () => {
    const values = [0, 7, 1500, 1.125, 999.999, -12.5, 0.333, 59.760886574, 1.5e-7, 11.0333];
    for (const sep of BOTH_SEPARATORS) {
      setDecimalSeparatorForFormatting(sep);
      for (const v of values) {
        expect(parsedValue(formatNumberInput(v), sep), `${v} under ${sep}`).toBe(v);
      }
    }
  });

  it("refuses a non-finite number", () => {
    expect(() => formatNumberInput(Number.NaN)).toThrow();
    expect(() => formatNumberInput(Number.POSITIVE_INFINITY)).toThrow();
  });
});

describe("formats by currency code", () => {
  it("pesos and dollars print as they always have", () => {
    expect(formatCurrency(1234567, "clp")).toBe("$1.234.567");
    expect(formatCurrency(-1234.4, "usd")).toBe("(US$1.234)");
    expect(formatCurrencyFine(1234.5, "usd")).toBe(formatUsdFine(1234.5));
    expect(formatCompactMoney(350_000, "usd")).toBe("$350k");
    expect(currencySymbol("usd", "bare")).toBe("$");
    expect(currencySymbol("usd")).toBe("US$");
    expect(roundCardValue(1234.56, "clp")).toBe(1235);
    expect(roundCardValue(4.567, "usd")).toBe(4.57);
  });

  it("another currency uses its own symbol and minor digits, from the registry once loaded", () => {
    expect(formatCurrency(1234.4, "eur")).toBe("€1.234");
    expect(formatMoney({ value: -12.5, currency: "eur" })).toBe("(€12,50)");
    expect(formatCompactMoney(2_500_000, "eur")).toBe("€2,5M");
    const parts = adaptiveAccountingNumberFlowParts(54.327, "eur", "bare");
    expect(parts.prefix).toBe("€");
    expect(parts.value).toBe(54.33);
    // A currency without minor units keeps whole card values.
    expect(adaptiveAccountingNumberFlowParts(54.327, "clp", "bare")).toEqual(
      accountingCurrencyNumberFlowParts(54.327, "clp", "bare")
    );
    setCurrencyRegistry([{ code: "pen", symbol: "S/ ", minor_digits: 2, display_digits: 2, symbol_after: false }]);
    expect(formatCurrencyFine(12.5, "pen")).toBe("S/ 12,50");
    // A row with its symbol after the figure and fewer shown decimals than it is counted in.
    setCurrencyRegistry([{ code: "zzx", symbol: "ZX", minor_digits: 4, display_digits: 2, symbol_after: true }]);
    expect(formatCurrencyFine(1234.0049, "zzx")).toBe("1.234,00\u00A0ZX");
    expect(formatCurrencyFine(-3.5, "zzx")).toBe("(3,50\u00A0ZX)");
    expect(formatCurrency(1234.4, "zzx")).toBe("1.234\u00A0ZX");
    expect(formatCompactMoney(-2_500_000, "zzx")).toBe("(2,5M\u00A0ZX)");
    expect(accountingCurrencyNumberFlowParts(-12, "zzx")).toMatchObject({ prefix: "(", suffix: "\u00A0ZX)" });
    expect(adaptiveAccountingNumberFlowParts(42.4, "zzx")).toMatchObject({ prefix: "", suffix: "\u00A0ZX" });
  });
});

describe("amountFitsCoin", () => {
  it("takes a typed amount in cents whose × 100 is not an integer in floating point", () => {
    expect(Math.round(19.99 * 100)).not.toBe(19.99 * 100);
    expect(amountFitsCoin(19.99, 2)).toBe(true);
    expect(amountFitsCoin(0.29, 2)).toBe(true);
    expect(amountFitsCoin(1643.28, 2)).toBe(true);
    expect(amountFitsCoin(100, 2)).toBe(true);
  });

  it("refuses an amount finer than the coin", () => {
    expect(amountFitsCoin(19.991, 2)).toBe(false);
    expect(amountFitsCoin(1500.5, 0)).toBe(false);
    expect(amountFitsCoin(1500, 0)).toBe(true);
  });
});

describe("formatUnitsShort", () => {
  it("shows one decimal from one unit up, two significant digits below it", () => {
    expect(formatUnitsShort(34.505972)).toBe("34,5");
    expect(formatUnitsShort(-12)).toBe("-12");
    expect(formatUnitsShort(0.070878)).toBe("0,071");
    expect(formatUnitsShort(0.5)).toBe("0,5");
  });
});
