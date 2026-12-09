import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatNumberInput,
  parseNumberInput,
  parseNumberInputOrThrow,
  setDecimalSeparatorForFormatting,
} from "./format";
import type { DecimalSeparator } from "./numberFormatPreference";

afterEach(() => setDecimalSeparatorForFormatting("comma"));

const SEPARATORS: DecimalSeparator[] = ["comma", "period"];
const MARKS = [".", ","] as const;

const digit = fc.integer({ min: 0, max: 9 }).map(String);
const digits = (min: number, max: number) =>
  fc.array(digit, { minLength: min, maxLength: max }).map((ds) => ds.join(""));
const leadDigit = fc.integer({ min: 1, max: 9 }).map(String);
/** 1–3 digits without a leading zero: the head of a thousands-grouped integer. */
const groupHead = fc
  .tuple(leadDigit, digits(0, 2))
  .map(([lead, rest]) => `${lead}${rest}`);
const sign = fc.constantFrom("", "-");

/** The value of `-?<integer>.<fraction>` read independently of the parser: from digits. */
function valueOf(negative: boolean, integer: string, fraction: string): number {
  const n = Number(fraction === "" ? integer : `${integer}.${fraction}`);
  return negative ? -n || 0 : n;
}

function otherMark(mark: "." | ","): "." | "," {
  return mark === "." ? "," : ".";
}

function readValue(text: string, separator: DecimalSeparator): number | null | "rejected" {
  const parsed = parseNumberInput(text, separator);
  return parsed.ok ? parsed.value : "rejected";
}

describe("parseNumberInput / formatNumberInput round trip", () => {
  it("reads back exactly what formatNumberInput prints, under both separator settings", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(...SEPARATORS),
        (x, separator) => {
          setDecimalSeparatorForFormatting(separator);
          const text = formatNumberInput(x);
          // -0 prints as «0» and is read as 0: a number field never yields a negative zero.
          expect(parseNumberInput(text)).toEqual({ ok: true, value: x === 0 ? 0 : x });
          expect(parseNumberInput(text, separator)).toEqual({ ok: true, value: x === 0 ? 0 : x });
        }
      )
    );
  });

  it("round trips amounts with up to eight decimals, whole numbers and values of typed magnitude", () => {
    const amount = fc
      .tuple(fc.integer({ min: -9_999_999_999, max: 9_999_999_999 }), fc.integer({ min: 0, max: 8 }))
      .map(([n, decimals]) => n / 10 ** decimals);
    fc.assert(
      fc.property(amount, fc.constantFrom(...SEPARATORS), (x, separator) => {
        setDecimalSeparatorForFormatting(separator);
        expect(parseNumberInputOrThrow(formatNumberInput(x))).toBe(x === 0 ? 0 : x);
      })
    );
  });

  it("prints with the active decimal mark only, no grouping and no exponent", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.constantFrom(...SEPARATORS),
        (x, separator) => {
          setDecimalSeparatorForFormatting(separator);
          const text = formatNumberInput(x);
          const decimal = separator === "comma" ? "," : ".";
          expect(text).toMatch(/^-?\d+(?:[.,]\d+)?$/);
          expect(text.includes(otherMark(decimal))).toBe(false);
        }
      )
    );
  });

  it("refuses to print a number that is not finite", () => {
    fc.assert(
      fc.property(fc.constantFrom(NaN, Infinity, -Infinity), (x) => {
        expect(() => formatNumberInput(x)).toThrow();
      })
    );
  });
});

describe("parseNumberInput reads an unambiguous convention the same under both settings", () => {
  it("thousands grouped with one mark and a decimal part in the other", () => {
    fc.assert(
      fc.property(
        sign,
        groupHead,
        fc.array(digits(3, 3), { minLength: 1, maxLength: 4 }),
        digits(1, 8),
        fc.constantFrom(...MARKS),
        (minus, head, groups, fraction, groupMark) => {
          const decimalMark = otherMark(groupMark);
          const text = `${minus}${[head, ...groups].join(groupMark)}${decimalMark}${fraction}`;
          const expected = valueOf(minus === "-", [head, ...groups].join(""), fraction);
          for (const separator of SEPARATORS) expect(readValue(text, separator)).toBe(expected);
        }
      )
    );
  });

  it("a repeated mark can only group thousands: «1.500.000» and «1,500,000»", () => {
    fc.assert(
      fc.property(
        sign,
        groupHead,
        fc.array(digits(3, 3), { minLength: 2, maxLength: 4 }),
        fc.constantFrom(...MARKS),
        (minus, head, groups, mark) => {
          const text = `${minus}${[head, ...groups].join(mark)}`;
          const expected = valueOf(minus === "-", [head, ...groups].join(""), "");
          for (const separator of SEPARATORS) expect(readValue(text, separator)).toBe(expected);
        }
      )
    );
  });

  it("whole numbers without any mark", () => {
    fc.assert(
      fc.property(sign, digits(1, 15), (minus, integer) => {
        const expected = valueOf(minus === "-", integer, "");
        for (const separator of SEPARATORS) expect(readValue(`${minus}${integer}`, separator)).toBe(expected);
      })
    );
  });

  it("a single mark that is not followed by exactly three digits is a decimal mark", () => {
    const notThree = digits(1, 8).filter((fraction) => fraction.length !== 3);
    fc.assert(
      fc.property(sign, digits(1, 10), notThree, fc.constantFrom(...MARKS), (minus, integer, fraction, mark) => {
        const expected = valueOf(minus === "-", integer, fraction);
        for (const separator of SEPARATORS) {
          expect(readValue(`${minus}${integer}${mark}${fraction}`, separator)).toBe(expected);
        }
      })
    );
  });

  it("three digits after the mark do not make it a group unless 1–3 digits without a leading zero precede it", () => {
    // «0,500», «01.500», «1234.500» and «.500» cannot be a thousands group, so they are decimals.
    const notAHead = fc.oneof(
      fc.constant(""),
      fc.tuple(fc.constant("0"), digits(0, 5)).map(([zero, rest]) => `${zero}${rest}`),
      fc.tuple(leadDigit, digits(3, 8)).map(([lead, rest]) => `${lead}${rest}`)
    );
    fc.assert(
      fc.property(sign, notAHead, digits(3, 3), fc.constantFrom(...MARKS), (minus, head, fraction, mark) => {
        const expected = valueOf(minus === "-", head === "" ? "0" : head, fraction);
        for (const separator of SEPARATORS) {
          expect(readValue(`${minus}${head}${mark}${fraction}`, separator)).toBe(expected);
        }
      })
    );
  });

  it("surrounding whitespace is ignored and an empty field is no value", () => {
    fc.assert(
      fc.property(fc.constantFrom(...SEPARATORS), fc.array(fc.constantFrom(" ", "\t", "\n"), { maxLength: 4 }), (separator, blanks) => {
        const padding = blanks.join("");
        expect(parseNumberInput(padding, separator)).toEqual({ ok: true, value: null });
        expect(parseNumberInput(`${padding}1.234,5${padding}`, separator)).toEqual({ ok: true, value: 1234.5 });
      })
    );
  });
});

describe("parseNumberInput: the one ambiguous shape is decided by the setting", () => {
  it("a single mark and exactly three digits after 1–3 digits: thousands group or decimal mark by the preference", () => {
    fc.assert(
      fc.property(sign, groupHead, digits(3, 3), fc.constantFrom(...MARKS), fc.constantFrom(...SEPARATORS), (minus, head, tail, mark, separator) => {
        const decimalMark = separator === "period" ? "." : ",";
        const text = `${minus}${head}${mark}${tail}`;
        const expected =
          mark === decimalMark
            ? valueOf(minus === "-", head, tail) // the mark is the decimal point: «1.500» = 1,5 with period decimals
            : valueOf(minus === "-", `${head}${tail}`, ""); // the mark groups thousands: «1.500» = 1500 with comma decimals
        expect(readValue(text, separator)).toBe(expected);
      })
    );
  });

  it("the two settings disagree on every such text, and by the factor of 1000", () => {
    fc.assert(
      fc.property(groupHead, digits(3, 3), fc.constantFrom(...MARKS), (head, tail, mark) => {
        const asComma = parseNumberInput(`${head}${mark}${tail}`, "comma");
        const asPeriod = parseNumberInput(`${head}${mark}${tail}`, "period");
        if (!asComma.ok || !asPeriod.ok || asComma.value == null || asPeriod.value == null) {
          throw new Error(`«${head}${mark}${tail}» was rejected`);
        }
        const [grouped, decimal] = mark === "." ? [asComma.value, asPeriod.value] : [asPeriod.value, asComma.value];
        expect(grouped).toBe(Number(`${head}${tail}`));
        expect(decimal).toBe(Number(`${head}.${tail}`));
        expect(grouped).not.toBe(decimal);
      })
    );
  });
});

describe("parseNumberInput rejects what fits no convention", () => {
  const NOT_NUMBER_CHARACTER = fc
    .string({ unit: "grapheme", minLength: 1, maxLength: 3 })
    .filter((s) => /[^\d.,\-\s]/u.test(s));

  it("text with a character other than digits, marks and a leading minus is rejected, never thrown on", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 8 }),
        NOT_NUMBER_CHARACTER,
        fc.string({ maxLength: 8 }),
        fc.constantFrom(...SEPARATORS),
        (before, stray, after, separator) => {
          const parsed = parseNumberInput(`${before}${stray}${after}`, separator);
          expect(parsed.ok).toBe(false);
          if (!parsed.ok) expect(parsed.message).toContain(`${before}${stray}${after}`.trim());
        }
      )
    );
  });

  it("an inner space or a minus anywhere but the front is rejected", () => {
    fc.assert(
      fc.property(
        digits(1, 4),
        fc.constantFrom(" ", "-", "--", "+"),
        digits(1, 4),
        fc.constantFrom(...SEPARATORS),
        (left, glue, right, separator) => {
          expect(parseNumberInput(`${left}${glue}${right}`, separator).ok).toBe(false);
          // A trailing sign is no number either; only a trailing blank is trimmed away.
          expect(parseNumberInput(`${left}${glue}`, separator).ok).toBe(glue === " ");
        }
      )
    );
  });

  it("marks and signs without a digit are rejected", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(".", ",", "-"), { minLength: 1, maxLength: 6 }),
        fc.constantFrom(...SEPARATORS),
        (chars, separator) => {
          expect(parseNumberInput(chars.join(""), separator).ok).toBe(false);
        }
      )
    );
  });

  it("a broken thousands group is rejected: «1.50.000», «1,2,3», «1234.567.890»", () => {
    const brokenGroups = fc
      .tuple(digits(1, 5), fc.array(digits(1, 5), { minLength: 1, maxLength: 3 }), fc.constantFrom(...MARKS))
      .filter(([head, groups]) => !(/^[1-9]\d{0,2}$/.test(head) && groups.every((g) => g.length === 3)))
      // A single mark with a plain tail is a decimal («1234.5»); a repeated mark has no decimal reading.
      .filter(([, groups]) => groups.length >= 2)
      .map(([head, groups, mark]) => ({ head, groups, mark }));
    fc.assert(
      fc.property(brokenGroups, fc.constantFrom(...SEPARATORS), ({ head, groups, mark }, separator) => {
        expect(parseNumberInput([head, ...groups].join(mark), separator).ok).toBe(false);
      })
    );
  });

  it("two decimal points, or a decimal part that is grouped, are rejected", () => {
    fc.assert(
      fc.property(
        groupHead,
        fc.array(digits(3, 3), { minLength: 1, maxLength: 2 }),
        digits(1, 4),
        digits(1, 4),
        fc.constantFrom(...MARKS),
        fc.constantFrom(...SEPARATORS),
        (head, groups, fractionA, fractionB, groupMark, separator) => {
          const decimalMark = otherMark(groupMark);
          const integer = [head, ...groups].join(groupMark);
          // «1.234,5,6»: a second decimal point.
          expect(parseNumberInput(`${integer}${decimalMark}${fractionA}${decimalMark}${fractionB}`, separator).ok).toBe(false);
          // «1.234,5.6»: the decimal part holds the other mark again.
          expect(parseNumberInput(`${integer}${decimalMark}${fractionA}${groupMark}${fractionB}`, separator).ok).toBe(false);
        }
      )
    );
  });

  it("any string at all: a non-empty read is a finite number, the empty one is null, and nothing throws", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 24 }), fc.constantFrom(...SEPARATORS), (raw, separator) => {
        const parsed = parseNumberInput(raw, separator);
        if (!parsed.ok) {
          expect(parsed.message.length).toBeGreaterThan(0);
          expect(() => parseNumberInputOrThrow(raw)).toThrow();
          return;
        }
        if (raw.trim() === "") expect(parsed.value).toBeNull();
        else {
          expect(Number.isFinite(parsed.value)).toBe(true);
          expect(Object.is(parsed.value, -0)).toBe(false);
          // Whatever was accepted is only digits, marks and one leading minus.
          expect(raw.trim()).toMatch(/^-?[\d.,]*\d[\d.,]*$/);
        }
      })
    );
  });

  it("the throwing variant gives the value on success and the rejection's message on failure", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 16 }), (raw) => {
        setDecimalSeparatorForFormatting("period");
        const parsed = parseNumberInput(raw);
        if (parsed.ok) expect(parseNumberInputOrThrow(raw)).toBe(parsed.value);
        else expect(() => parseNumberInputOrThrow(raw)).toThrow(parsed.message);
      })
    );
  });
});

describe("parseNumberInput signs", () => {
  it("a leading minus negates the value of the same text, and a negative zero never comes out", () => {
    const text = fc
      .tuple(groupHead, fc.array(digits(3, 3), { maxLength: 3 }), fc.option(digits(1, 6), { nil: undefined }), fc.constantFrom(...MARKS))
      .map(([head, groups, fraction, groupMark]) => {
        const integer = [head, ...groups].join(groups.length > 0 ? groupMark : "");
        return fraction === undefined ? integer : `${integer}${otherMark(groupMark)}${fraction}`;
      });
    fc.assert(
      fc.property(text, fc.constantFrom(...SEPARATORS), (body, separator) => {
        const positive = parseNumberInput(body, separator);
        const negative = parseNumberInput(`-${body}`, separator);
        if (!positive.ok || !negative.ok || positive.value == null || negative.value == null) {
          throw new Error(`«${body}» was rejected`);
        }
        expect(negative.value).toBe(-positive.value);
      })
    );
  });

  it("minus zero in any spelling reads as plain 0", () => {
    fc.assert(
      fc.property(fc.constantFrom(...SEPARATORS), fc.integer({ min: 1, max: 8 }), fc.constantFrom(...MARKS), (separator, zeros, mark) => {
        const fraction = "0".repeat(zeros);
        for (const text of ["-0", `-0${mark}${fraction}`]) {
          const parsed = parseNumberInput(text, separator);
          expect(parsed.ok && Object.is(parsed.value, 0)).toBe(true);
        }
      })
    );
  });
});
