import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { parseFlowsAmountFilter } from "./flowsAmountFilter";
import { formatNumberInput, formatUsd, formatClp, parseNumberInput, setDecimalSeparatorForFormatting } from "./format";
import type { DecimalSeparator } from "./numberFormatPreference";

afterEach(() => setDecimalSeparatorForFormatting("comma"));

const SEPARATORS: DecimalSeparator[] = ["comma", "period"];
const SYMBOLS = ["$", "$ ", "US$", "US$ "] as const;

/** A non-negative amount of up to two decimals, as a typed number text under the pinned setting. */
const amount = fc
  .tuple(fc.integer({ min: 0, max: 99_999_999_999 }), fc.integer({ min: 0, max: 2 }))
  .map(([n, decimals]) => n / 10 ** decimals);

/** Pins the separator, then names the amount's text and its absolute value. */
function pinned(separator: DecimalSeparator, value: number): string {
  setDecimalSeparatorForFormatting(separator);
  return formatNumberInput(value);
}

describe("parseFlowsAmountFilter", () => {
  it("a plain number filters on its absolute value, whatever its sign", () => {
    fc.assert(
      fc.property(amount, fc.constantFrom("", "-"), fc.constantFrom(...SEPARATORS), (value, minus, separator) => {
        const text = `${minus}${pinned(separator, value)}`;
        expect(parseFlowsAmountFilter(text)).toEqual({ value, error: null });
      })
    );
  });

  it("the currency symbol, with or without a space, changes nothing", () => {
    fc.assert(
      fc.property(amount, fc.constantFrom(...SYMBOLS), fc.constantFrom(...SEPARATORS), (value, symbol, separator) => {
        const number = pinned(separator, value);
        expect(parseFlowsAmountFilter(`${symbol}${number}`)).toEqual({ value, error: null });
        expect(parseFlowsAmountFilter(`-${symbol}${number}`)).toEqual({ value, error: null });
      })
    );
  });

  it("the table's negative form «($500)» reads as the same absolute amount", () => {
    fc.assert(
      fc.property(amount, fc.constantFrom(...SYMBOLS), fc.constantFrom(...SEPARATORS), (value, symbol, separator) => {
        const number = pinned(separator, value);
        expect(parseFlowsAmountFilter(`(${symbol}${number})`)).toEqual({ value, error: null });
      })
    );
  });

  it("an amount copied from the table's own money formatters reads back as its rounded absolute value", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -9_999_999_999, max: 9_999_999_999 }),
        fc.constantFrom(...SEPARATORS),
        fc.constantFrom(formatClp, formatUsd),
        (pesos, separator, format) => {
          setDecimalSeparatorForFormatting(separator);
          expect(parseFlowsAmountFilter(format(pesos))).toEqual({ value: Math.abs(pesos), error: null });
        }
      )
    );
  });

  it("an entry that is no amount filters nothing and says why", () => {
    const junk = fc
      .string({ unit: "grapheme", maxLength: 12 })
      .filter((s) => /[^\d.,\-\s]/u.test(s))
      .filter((s) => !/^-?\(?(?:US\$|\$)/.test(s.trim()));
    fc.assert(
      fc.property(junk, fc.constantFrom(...SEPARATORS), (raw, separator) => {
        setDecimalSeparatorForFormatting(separator);
        const filtered = parseFlowsAmountFilter(raw);
        expect(filtered.value).toBeUndefined();
        expect(filtered.error).not.toBeNull();
      })
    );
  });

  it("a symbol in front of something that is no number is refused, naming the whole entry", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SYMBOLS),
        fc.constantFrom("", "-", "(", "-("),
        fc.stringMatching(/^[a-z]{1,6}$/),
        (symbol, open, word) => {
          const raw = `${open}${symbol}${word}${open.endsWith("(") ? ")" : ""}`;
          const filtered = parseFlowsAmountFilter(raw);
          expect(filtered.value).toBeUndefined();
          expect(filtered.error).toContain(raw);
        }
      )
    );
  });

  it("the filter reads the number as parseNumberInput does: same value, same setting", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), fc.constantFrom(...SEPARATORS), (raw, separator) => {
        setDecimalSeparatorForFormatting(separator);
        const parsed = parseNumberInput(raw);
        const filtered = parseFlowsAmountFilter(raw);
        if (parsed.ok) {
          expect(filtered).toEqual({ value: parsed.value == null ? undefined : Math.abs(parsed.value), error: null });
        } else {
          // Rejected as a number: either a table amount (value, no error) or an error naming the entry.
          expect(filtered.value === undefined ? filtered.error !== null : filtered.error === null).toBe(true);
        }
      })
    );
  });
});
