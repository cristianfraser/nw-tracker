/**
 * Properties of the shared format rules: what holds for every input, not for the listed cases.
 * Seed and run count come from `src/testSetup/fastCheck.ts`.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addBusinessDaysIso,
  addDaysIso,
  calendarDateIso,
  cartolaMovementDateIso,
  dayWithinWindow,
  daysBetweenIso,
  ddMmYyyyFromIso,
  isIsoDate,
  isoDayNumber,
  parseDdMmYyToIso,
} from "./dates.js";
import { normalizeAccountNumber, normalizeCheckDigitId, rutDigitsWithoutVerifier, rutVerifierHolds } from "./identifiers.js";
import { isWebPasteCutOf, normalizeMerchantText, WEB_PASTE_MERCHANT_TRUNCATION_WIDTH } from "./merchant.js";
import {
  addCalendarMonths,
  expandYearMonthsInclusive,
  isLastCalendarDayOfMonth,
  monthEndsBetweenInclusive,
  monthEndUtcYmd,
  monthFromSpanishName,
  monthKeyFromYmd,
  parseYearMonth,
  SPANISH_MONTH_NAMES,
  spanishMonthName,
  ymCompare,
} from "./months.js";
import {
  hasAtMostCents,
  isChileanNumber,
  parseChileanInteger,
  parseChileanNumber,
  parseOptionalChileanInteger,
  parseUsNumber,
} from "./numbers.js";
import { fromMinor, isWholeCoin, roundToMinor, toMinor } from "./money.js";
import { collapseSpaces, decodeHtmlEntities, foldAccents, foldUpper } from "./text.js";

/** A real calendar day, years 1000–9999 (the statements, receipts and ledgers carry days from 2015 on; `isIsoDate` refuses years 0000–0099 on purpose). */
const isoDay = fc
  .date({ min: new Date("1000-01-01T00:00:00Z"), max: new Date("9999-12-31T00:00:00Z"), noInvalidDate: true })
  .map((d) => d.toISOString().slice(0, 10));

/** A day in the years the statements print (1990–2038, where dd/mm/yyyy is read as written). */
const statementDay = fc
  .date({ min: new Date("1990-01-01T00:00:00Z"), max: new Date("2038-12-31T00:00:00Z"), noInvalidDate: true })
  .map((d) => d.toISOString().slice(0, 10));

/** Near the range ends the shifted day must stay inside years 1000–9999. */
const midDay = fc
  .date({ min: new Date("1500-01-01T00:00:00Z"), max: new Date("8500-12-31T00:00:00Z"), noInvalidDate: true })
  .map((d) => d.toISOString().slice(0, 10));

const dayShift = fc.integer({ min: -100_000, max: 100_000 });

describe("day arithmetic", () => {
  it("adding n days and then -n days is the identity", () => {
    fc.assert(fc.property(midDay, dayShift, (d, n) => addDaysIso(addDaysIso(d, n), -n) === d));
  });

  it("the distance from a day to the day n later is n", () => {
    fc.assert(fc.property(midDay, dayShift, (d, n) => daysBetweenIso(d, addDaysIso(d, n)) === n));
  });

  it("moving by a and then b is moving by a + b", () => {
    fc.assert(fc.property(midDay, dayShift, dayShift, (d, a, b) => addDaysIso(addDaysIso(d, a), b) === addDaysIso(d, a + b)));
  });

  it("the distance is antisymmetric and the day string order is the day number order", () => {
    fc.assert(
      fc.property(isoDay, isoDay, (a, b) => {
        expect(daysBetweenIso(a, b) + daysBetweenIso(b, a)).toBe(0);
        expect(a < b).toBe(isoDayNumber(a) < isoDayNumber(b));
        expect(a === b).toBe(isoDayNumber(a) === isoDayNumber(b));
      })
    );
  });

  it("a shifted day is a real day and sorts on the side of the shift", () => {
    fc.assert(
      fc.property(midDay, dayShift, (d, n) => {
        const moved = addDaysIso(d, n);
        expect(isIsoDate(moved)).toBe(true);
        expect(Math.sign(moved < d ? -1 : moved > d ? 1 : 0)).toBe(Math.sign(n));
      })
    );
  });

  it("consecutive days cross month and year ends without a gap", () => {
    fc.assert(
      fc.property(midDay, (d) => {
        const next = addDaysIso(d, 1);
        const sameMonth = monthKeyFromYmd(next) === monthKeyFromYmd(d);
        // Either the next day is in the same month, or `d` closed its month and `next` opens the following one.
        expect(sameMonth || (isLastCalendarDayOfMonth(d) && next.endsWith("-01"))).toBe(true);
        expect(sameMonth || monthKeyFromYmd(next) === addCalendarMonths(monthKeyFromYmd(d), 1)).toBe(true);
      })
    );
  });

  it("a window holds a day exactly when its distance from the anchor is inside the bounds", () => {
    fc.assert(
      fc.property(midDay, fc.integer({ min: -400, max: 400 }), fc.nat(60), fc.nat(60), (anchor, offset, before, after) => {
        const candidate = addDaysIso(anchor, offset);
        expect(dayWithinWindow(anchor, candidate, { daysBefore: before, daysAfter: after })).toBe(offset >= -before && offset <= after);
      })
    );
  });

  it("with every day a business day, n business days are n days", () => {
    fc.assert(fc.property(midDay, fc.nat(60), (d, n) => addBusinessDaysIso(d, n, () => true) === addDaysIso(d, n)));
  });

  it("n business days later lands on a business day, at least n days on, and never skips one", () => {
    const weekday = (ymd: string) => {
      const dow = (isoDayNumber(ymd) + 4) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
      return dow !== 0 && dow !== 6;
    };
    fc.assert(
      fc.property(midDay, fc.integer({ min: 1, max: 40 }), (d, n) => {
        const later = addBusinessDaysIso(d, n, weekday);
        expect(weekday(later)).toBe(true);
        expect(daysBetweenIso(d, later)).toBeGreaterThanOrEqual(n);
        let counted = 0;
        for (let cur = addDaysIso(d, 1); cur <= later; cur = addDaysIso(cur, 1)) if (weekday(cur)) counted++;
        expect(counted).toBe(n);
      })
    );
  });
});

describe("calendarDateIso / isIsoDate", () => {
  it("a day it returns is a real day that reads back as the same year, month and day", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1000, max: 9999 }), fc.integer({ min: -2, max: 14 }), fc.integer({ min: -2, max: 34 }), (y, m, d) => {
        const iso = calendarDateIso(y, m, d);
        if (iso === null) return;
        expect(isIsoDate(iso)).toBe(true);
        expect([Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), Number(iso.slice(8, 10))]).toEqual([y, m, d]);
      })
    );
  });

  it("refuses exactly the day numbers past the month's end", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1000, max: 9999 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 40 }), (y, m, d) => {
        const lastDay = Number(monthEndUtcYmd(`${y}-${String(m).padStart(2, "0")}`).slice(8, 10));
        expect(calendarDateIso(y, m, d) !== null).toBe(d <= lastDay);
      })
    );
  });
});

describe("dd/mm/yyyy ↔ ISO", () => {
  it("printing a day as dd/mm/yyyy and reading it back is the identity (years 1990–2038)", () => {
    fc.assert(fc.property(statementDay, (d) => parseDdMmYyToIso(ddMmYyyyFromIso(d)) === d));
  });

  it("an ISO day is read as is", () => {
    fc.assert(fc.property(isoDay, (d) => parseDdMmYyToIso(d) === d));
  });

  it("surrounding spaces never change the reading", () => {
    fc.assert(
      fc.property(statementDay, fc.stringMatching(/^[ \t]{0,3}$/), fc.stringMatching(/^[ \t]{0,3}$/), (d, a, b) => {
        expect(parseDdMmYyToIso(`${a}${ddMmYyyyFromIso(d)}${b}`)).toBe(d);
      })
    );
  });

  it("a two-digit year reads as 1970–2069 and agrees with the four-digit form", () => {
    fc.assert(
      fc.property(statementDay, (d) => {
        const [y, m, day] = [d.slice(0, 4), d.slice(5, 7), d.slice(8, 10)];
        const short = parseDdMmYyToIso(`${day}/${m}/${y.slice(2)}`);
        expect(short).not.toBeNull();
        const year = Number(short?.slice(0, 4));
        expect(year >= 1970 && year <= 2069).toBe(true);
        expect(year % 100).toBe(Number(y) % 100);
      })
    );
  });

  it("a four-digit year outside 1990–2038 is a token jammed on the date: it reads as its first two digits", () => {
    const jammedYear = fc.oneof(fc.integer({ min: 1000, max: 1989 }), fc.integer({ min: 2039, max: 9999 }));
    fc.assert(
      fc.property(statementDay, jammedYear, (d, jammed) => {
        const read = parseDdMmYyToIso(`${d.slice(8, 10)}/${d.slice(5, 7)}/${jammed}`);
        const twoDigits = parseDdMmYyToIso(`${d.slice(8, 10)}/${d.slice(5, 7)}/${String(jammed).slice(0, 2)}`);
        expect(read).toBe(twoDigits);
      })
    );
  });

  it("a day the month does not have is refused, a real one is read", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1990, max: 2038 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 40 }), (y, m, d) => {
        const printed = `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${y}`;
        const lastDay = Number(monthEndUtcYmd(`${y}-${String(m).padStart(2, "0")}`).slice(8, 10));
        expect(parseDdMmYyToIso(printed) !== null).toBe(d <= lastDay);
      })
    );
  });

  it("whatever it accepts is shaped YYYY-MM-DD and is a real day", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9/ -]{0,14}$/), (raw) => {
        const iso = parseDdMmYyToIso(raw);
        if (iso !== null) expect(isIsoDate(iso)).toBe(true);
      })
    );
  });

  it("ddMmYyyyFromIso refuses anything that is not YYYY-MM-DD", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !/^(\d{4})-(\d{2})-(\d{2})$/.test(s)),
        (raw) => {
          expect(() => ddMmYyyyFromIso(raw)).toThrow();
        }
      )
    );
  });
});

describe("cartolaMovementDateIso", () => {
  it("finds the one day a dd/mm has inside a period shorter than a year", () => {
    fc.assert(
      fc.property(statementDay, fc.integer({ min: 0, max: 363 }), fc.integer({ min: 0, max: 363 }), (desde, length, at) => {
        const hasta = addDaysIso(desde, length);
        const target = addDaysIso(desde, Math.min(at, length));
        const found = cartolaMovementDateIso(Number(target.slice(8, 10)), Number(target.slice(5, 7)), { desde, hasta });
        expect(found).toBe(target);
      })
    );
  });
});

describe("year-month arithmetic", () => {
  const yearMonth = fc
    .tuple(fc.integer({ min: 1100, max: 8800 }), fc.integer({ min: 1, max: 12 }))
    .map(([y, m]) => `${y}-${String(m).padStart(2, "0")}`);
  const monthShift = fc.integer({ min: -1200, max: 1200 });

  it("adding n months and then -n months is the identity", () => {
    fc.assert(fc.property(yearMonth, monthShift, (ym, n) => addCalendarMonths(addCalendarMonths(ym, n), -n) === ym));
  });

  it("moving by a and then b is moving by a + b", () => {
    fc.assert(
      fc.property(yearMonth, monthShift, monthShift, (ym, a, b) => addCalendarMonths(addCalendarMonths(ym, a), b) === addCalendarMonths(ym, a + b))
    );
  });

  it("a shifted month is a valid YYYY-MM that sorts on the side of the shift", () => {
    fc.assert(
      fc.property(yearMonth, monthShift, (ym, n) => {
        const moved = addCalendarMonths(ym, n);
        expect(/^\d{4}-(0[1-9]|1[0-2])$/.test(moved)).toBe(true);
        expect(ymCompare(moved, ym)).toBe(Math.sign(n));
      })
    );
  });

  it("twelve months is one year on the same month", () => {
    fc.assert(
      fc.property(yearMonth, (ym) => {
        expect(addCalendarMonths(ym, 12)).toBe(`${Number(ym.slice(0, 4)) + 1}${ym.slice(4)}`);
      })
    );
  });

  it("ymCompare is antisymmetric and agrees with string order", () => {
    fc.assert(
      fc.property(yearMonth, yearMonth, (a, b) => {
        expect(ymCompare(a, b) + ymCompare(b, a)).toBe(0);
        expect(ymCompare(a, b) < 0).toBe(a < b);
      })
    );
  });

  it("expanding a range lists every month once, in order, one step apart", () => {
    fc.assert(
      fc.property(yearMonth, fc.integer({ min: 0, max: 300 }), (min, span) => {
        const max = addCalendarMonths(min, span);
        const months = expandYearMonthsInclusive(min, max);
        expect(months).toHaveLength(span + 1);
        expect(months[0]).toBe(min);
        expect(months.at(-1)).toBe(max);
        months.slice(1).forEach((ym, i) => expect(ym).toBe(addCalendarMonths(months[i] ?? "", 1)));
      })
    );
  });

  it("a range whose end precedes its start is empty", () => {
    fc.assert(
      fc.property(yearMonth, fc.integer({ min: 1, max: 300 }), (min, back) => {
        expect(expandYearMonthsInclusive(min, addCalendarMonths(min, -back))).toEqual([]);
      })
    );
  });

  it("the month end of a month is its last day, inside it, and the day after opens the next month", () => {
    fc.assert(
      fc.property(yearMonth, (ym) => {
        const end = monthEndUtcYmd(ym);
        expect(monthKeyFromYmd(end)).toBe(ym);
        expect(isLastCalendarDayOfMonth(end)).toBe(true);
        expect(addDaysIso(end, 1)).toBe(`${addCalendarMonths(ym, 1)}-01`);
      })
    );
  });

  it("a day is the last of its month exactly when the next day opens another month", () => {
    fc.assert(
      fc.property(midDay, (d) => {
        expect(isLastCalendarDayOfMonth(d)).toBe(monthKeyFromYmd(addDaysIso(d, 1)) !== monthKeyFromYmd(d));
      })
    );
  });

  it("month ends between two days: one per month, each a month's last day", () => {
    fc.assert(
      fc.property(midDay, fc.integer({ min: 0, max: 1500 }), (min, span) => {
        const max = addDaysIso(min, span);
        const ends = monthEndsBetweenInclusive(min, max);
        expect(ends).toHaveLength(expandYearMonthsInclusive(monthKeyFromYmd(min), monthKeyFromYmd(max)).length);
        ends.forEach((e) => expect(isLastCalendarDayOfMonth(e)).toBe(true));
      })
    );
  });

  it("parseYearMonth keeps a valid month in 1990–2100 and is idempotent", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1990, max: 2100 }), fc.integer({ min: 1, max: 12 }), (y, m) => {
        const ym = `${y}-${String(m).padStart(2, "0")}`;
        expect(parseYearMonth(ym)).toBe(ym);
        expect(parseYearMonth(` ${ym}\n`)).toBe(ym);
      })
    );
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const once = parseYearMonth(raw);
        if (once !== null) expect(parseYearMonth(once)).toBe(once);
      })
    );
  });

  it("a Spanish month name reads back as its number, in any case, accented or not, or as its three letters", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 12 }), fc.constantFrom("same", "upper", "folded", "short", "short-dot"), (month, style) => {
        const name = spanishMonthName(month);
        expect(SPANISH_MONTH_NAMES[month - 1]).toBe(name);
        const printed =
          style === "upper" ? name.toUpperCase() : style === "folded" ? foldAccents(name) : style === "short" ? name.slice(0, 3) : style === "short-dot" ? `${name.slice(0, 3).toUpperCase()}.` : name;
        expect(monthFromSpanishName(printed)).toBe(month);
      })
    );
  });
});

describe("text normalizers are idempotent", () => {
  it("collapseSpaces leaves no run of whitespace and nothing to trim", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (s) => {
        const once = collapseSpaces(s);
        expect(collapseSpaces(once)).toBe(once);
        expect(/\s{2}|^\s|\s$/.test(once)).toBe(false);
      })
    );
  });

  it("foldAccents: folding twice is folding once, and nothing combining is left", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (s) => {
        const once = foldAccents(s);
        expect(foldAccents(once)).toBe(once);
        expect(/\p{M}/u.test(once)).toBe(false);
      })
    );
  });

  it("foldAccents: folding twice is folding once (any code point)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (s) => {
        const once = foldAccents(s);
        expect(foldAccents(once)).toBe(once);
      })
    );
  });

  it("foldUpper and normalizeMerchantText: normalizing twice is normalizing once", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (s) => {
        const folded = foldUpper(s);
        expect(foldUpper(folded)).toBe(folded);
        const merchant = normalizeMerchantText(s);
        expect(normalizeMerchantText(merchant)).toBe(merchant);
      })
    );
  });

  it("the merchant text compared by ignores case and spacing differences", () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[A-Za-z0-9*.]{1,8}$/), { minLength: 1, maxLength: 5 }), fc.constantFrom(" ", "  ", "\t"), (words, gap) => {
        expect(normalizeMerchantText(` ${words.join(gap)} `.toLowerCase())).toBe(normalizeMerchantText(words.join(" ").toUpperCase()));
      })
    );
  });

  it("decodeHtmlEntities undoes the escaping of the five named characters, and leaves text without an ampersand alone", () => {
    const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    fc.assert(fc.property(fc.string({ unit: "grapheme" }), (s) => decodeHtmlEntities(escapeHtml(s)) === s));
    fc.assert(fc.property(fc.string({ unit: "binary" }).filter((s) => !s.includes("&")), (s) => decodeHtmlEntities(s) === s));
  });

  it("decodeHtmlEntities reads decimal and hexadecimal references of the same code point alike (valid code points)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0x10ffff }), fc.boolean(), (cp, upperX) => {
        const hex = `&#${upperX ? "X" : "x"}${cp.toString(16)};`;
        expect(decodeHtmlEntities(`&#${cp};`)).toBe(String.fromCodePoint(cp));
        expect(decodeHtmlEntities(hex)).toBe(String.fromCodePoint(cp));
      })
    );
  });

  it("a numeric reference past U+10FFFF stays as printed", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0x110000, max: 999_999_999_999 }), fc.boolean(), (cp, hex) => {
        const ref = hex ? `&#x${cp.toString(16)};` : `&#${cp};`;
        expect(decodeHtmlEntities(`a${ref}b`)).toBe(`a${ref}b`);
      })
    );
  });

  it("a web-paste cut is recognized exactly for the cut width of a longer merchant", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 40 }), (long) => {
        const cut = long.slice(0, WEB_PASTE_MERCHANT_TRUNCATION_WIDTH);
        expect(isWebPasteCutOf(cut, long)).toBe(long.length > WEB_PASTE_MERCHANT_TRUNCATION_WIDTH);
      })
    );
  });
});

describe("identifiers", () => {
  const digits = (min: number, max: number) => fc.stringMatching(new RegExp(`^[1-9][0-9]{${min - 1},${max - 1}}$`));

  it("normalizeCheckDigitId and normalizeAccountNumber are idempotent", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (s) => {
        const id = normalizeCheckDigitId(s);
        expect(normalizeCheckDigitId(id)).toBe(id);
        const account = normalizeAccountNumber(s);
        expect(normalizeAccountNumber(account)).toBe(account);
        expect(/^[1-9]\d*$|^$/.test(account)).toBe(true);
      })
    );
  });

  it("an account number compares equal however it is printed: zeros in front, dots, dashes, spaces", () => {
    fc.assert(
      fc.property(digits(1, 12), fc.nat(5), fc.constantFrom("", "-", ".", " "), (n, zeros, sep) => {
        const printed = `${"0".repeat(zeros)}${n.split("").join(sep)}`;
        expect(normalizeAccountNumber(printed)).toBe(n);
      })
    );
  });

  it("a RUT body has exactly one verifier that holds", () => {
    fc.assert(
      fc.property(digits(6, 9), (body) => {
        const holding = [..."0123456789K"].filter((v) => rutVerifierHolds(`${body}-${v}`));
        expect(holding).toHaveLength(1);
      })
    );
  });

  it("a RUT with its verifier holds however it is printed, and its digits read back", () => {
    fc.assert(
      fc.property(digits(6, 9), fc.constantFrom("plain", "dots", "lower", "padded"), (body, style) => {
        const verifier = [..."0123456789K"].find((v) => rutVerifierHolds(`${body}-${v}`));
        expect(verifier).toBeDefined();
        const dotted = body.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
        const printed =
          style === "dots" ? `${dotted}-${verifier}` : style === "lower" ? `${dotted}-${verifier?.toLowerCase()}` : style === "padded" ? `00${body}-${verifier}` : `${body}${verifier}`;
        expect(rutVerifierHolds(printed)).toBe(true);
        expect(rutDigitsWithoutVerifier(printed)).toBe(body);
      })
    );
  });

  it("changing the verifier of a RUT that holds makes it fail", () => {
    fc.assert(
      fc.property(digits(6, 9), fc.integer({ min: 1, max: 10 }), (body, shift) => {
        const verifiers = [..."0123456789K"];
        const good = verifiers.findIndex((v) => rutVerifierHolds(`${body}-${v}`));
        expect(rutVerifierHolds(`${body}-${verifiers[(good + shift) % 11]}`)).toBe(false);
      })
    );
  });
});

describe("number styles", () => {
  const cents = fc.integer({ min: -100_000_000_000, max: 100_000_000_000 });
  const groupThousands = (whole: string, mark: string) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, mark);
  /** `cents` printed as the two styles print an amount: [Chilean, US]. */
  const printed = (c: number, withDecimals: boolean): [string, string] => {
    const abs = Math.abs(c);
    const whole = String(Math.trunc(abs / 100));
    const frac = String(abs % 100).padStart(2, "0");
    const sign = c < 0 ? "-" : "";
    return [
      `${sign}${groupThousands(whole, ".")}${withDecimals ? `,${frac}` : ""}`,
      `${sign}${groupThousands(whole, ",")}${withDecimals ? `.${frac}` : ""}`,
    ];
  };

  it("an amount printed in either style reads back as the same amount", () => {
    fc.assert(
      fc.property(cents, (c) => {
        const [chilean, us] = printed(c, true);
        expect(roundToMinor(parseChileanNumber(chilean), 2)).toBe(c);
        expect(roundToMinor(parseUsNumber(us), 2)).toBe(c);
        expect(parseChileanNumber(chilean)).toBe(parseUsNumber(us));
      })
    );
  });

  it("a whole amount reads as a whole number, and parseChileanInteger agrees", () => {
    fc.assert(
      fc.property(fc.integer({ min: -10_000_000_000, max: 10_000_000_000 }), (n) => {
        const [chilean, us] = printed(n * 100, false);
        expect(parseChileanNumber(chilean)).toBe(n);
        expect(parseUsNumber(us)).toBe(n);
        expect(parseChileanInteger(chilean)).toBe(n);
        expect(parseOptionalChileanInteger(chilean)).toBe(n);
      })
    );
  });

  it("whitespace anywhere in a printed amount changes nothing", () => {
    fc.assert(
      fc.property(cents, fc.nat(), (c, at) => {
        const [chilean] = printed(c, true);
        const cut = at % (chilean.length + 1);
        expect(parseChileanNumber(`${chilean.slice(0, cut)} ${chilean.slice(cut)}`)).toBe(parseChileanNumber(chilean));
      })
    );
  });

  it("a decimal part makes parseChileanInteger throw, and parseOptionalChileanInteger truncates toward zero, never to -0", () => {
    fc.assert(
      fc.property(cents, (c) => {
        const [chilean] = printed(c, true);
        const whole = Math.trunc(c / 100);
        if (c % 100 === 0) expect(parseChileanInteger(chilean)).toBe(whole);
        else expect(() => parseChileanInteger(chilean)).toThrow();
        expect(Object.is(parseOptionalChileanInteger(chilean), whole + 0)).toBe(true);
      })
    );
  });

  it("isChileanNumber says exactly whether parseChileanNumber reads the text", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9.,\- a]{0,12}$/), (raw) => {
        let reads = true;
        try {
          parseChileanNumber(raw);
        } catch {
          reads = false;
        }
        expect(isChileanNumber(raw)).toBe(reads);
      })
    );
  });

  it("an amount in cents is within the cents and compares by its cents, at any size up to 1e12", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100_000_000_000_000, max: 100_000_000_000_000 }), (c) => {
        expect(hasAtMostCents(c / 100)).toBe(true);
        expect(roundToMinor(c / 100, 2)).toBe(c);
      })
    );
  });

  it("a count of coins goes to an amount and back unchanged, in any currency's digits", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100_000_000_000_000, max: 100_000_000_000_000 }), fc.constantFrom(0, 2, 4), (m, d) => {
        const amount = fromMinor(m, d);
        expect(isWholeCoin(amount, d)).toBe(true);
        expect(toMinor(amount, d)).toBe(m);
      })
    );
  });

  it("the coins of a sum of a few coin amounts are the sum of their coins", () => {
    const coins = fc.integer({ min: -1_000_000_000_00, max: 1_000_000_000_00 });
    fc.assert(
      fc.property(fc.array(coins, { minLength: 1, maxLength: 10 }), fc.constantFrom(0, 2, 4), (ms, d) => {
        const sum = ms.reduce((s, m) => s + fromMinor(m, d), 0);
        expect(toMinor(sum, d)).toBe(ms.reduce((s, m) => s + m, 0));
      })
    );
  });

  it("a sum or a difference of two cent amounts is within the cents", () => {
    const cents = fc.integer({ min: -100_000_000_00, max: 100_000_000_00 }).map((c) => c / 100);
    fc.assert(
      fc.property(cents, cents, (a, b) => {
        expect(hasAtMostCents(a + b)).toBe(true);
        expect(hasAtMostCents(a - b)).toBe(true);
      })
    );
    expect(hasAtMostCents(100.1 - 99.95)).toBe(true);
  });

  it("a third decimal is never within the cents", () => {
    fc.assert(
      fc.property(fc.integer({ min: -100_000_000_000_000, max: 100_000_000_000_000 }), fc.integer({ min: 1, max: 9 }), (c, thousandth) => {
        const mills = c * 10 + (c < 0 ? -thousandth : thousandth);
        expect(hasAtMostCents(mills / 1000)).toBe(false);
      })
    );
  });

  it("hasAtMostCents refuses what is not a finite number", () => {
    for (const x of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) expect(hasAtMostCents(x)).toBe(false);
  });
});
