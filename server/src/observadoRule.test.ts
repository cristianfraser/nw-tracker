/** Which row answers a day and a year's end, on synthetic series in memory. 2 January 2031 is a Thursday. */
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { observadoAtYearEnd, observadoBook, observadoInForce, ObservadoMissingError } from "./observadoRule.js";

const HOLIDAYS = new Set(["2030-12-25", "2030-12-31", "2031-01-01"]);
const isBankDay = (ymd: string) => ![0, 6].includes(new Date(`${ymd}T00:00:00Z`).getUTCDay()) && !HOLIDAYS.has(ymd);

function bookWith(rows: Record<string, number>, calendarFromYear = 2015) {
  const handle = new Database(":memory:");
  handle.exec(`CREATE TABLE fx_daily_bcentral (date TEXT PRIMARY KEY, clp_per_usd REAL NOT NULL)`);
  for (const [date, clp] of Object.entries(rows)) handle.prepare(`INSERT INTO fx_daily_bcentral VALUES (?, ?)`).run(date, clp);
  return observadoBook(handle, "usd", { isBankDay, calendarFromYear: () => calendarFromYear });
}

const DECEMBER = { "2030-12-26": 901, "2030-12-27": 902, "2030-12-30": 903 };
const JANUARY = { "2031-01-02": 910, "2031-01-03": 911 };

describe("a year's closing rate", () => {
  it("is the first January row", () => {
    expect(observadoAtYearEnd(bookWith({ ...DECEMBER, ...JANUARY }), 2030, "2031-06-01")).toEqual({ date: "2031-01-02", clp: 910, pending: false });
  });

  it("ignores rows filled in on 31 December and 1 January", () => {
    const filled = bookWith({ ...DECEMBER, "2030-12-31": 777, "2031-01-01": 778, ...JANUARY });
    expect(observadoAtYearEnd(filled, 2030, "2031-06-01").clp).toBe(910);
  });

  it("throws for a closed year with no January row, whether January is empty or only its first day is missing", () => {
    expect(() => observadoAtYearEnd(bookWith(DECEMBER), 2030, "2031-01-10")).toThrow(ObservadoMissingError);
    expect(() => observadoAtYearEnd(bookWith({ ...DECEMBER, "2031-01-03": 911 }), 2030, "2031-01-03")).toThrow(/2031-01-02, the closing rate of 2030/);
  });

  it("is the latest published one, pending, while the year is open and until January's first row is out", () => {
    const december = bookWith({ ...DECEMBER, "2030-12-31": 777 });
    for (const today of ["2030-12-30", "2030-12-31", "2031-01-01", "2031-01-02", "2031-01-09"]) {
      expect(observadoAtYearEnd(december, 2030, today), today).toEqual({ date: "2030-12-30", clp: 903, pending: true });
    }
    expect(() => observadoAtYearEnd(bookWith({ "2030-11-04": 900 }), 2030, "2030-12-16")).toThrow(ObservadoMissingError);
  });

  it("before the holiday calendar starts, is the first row of January's first week but 1 January's", () => {
    expect(observadoAtYearEnd(bookWith({ ...DECEMBER, "2030-12-31": 777, "2031-01-01": 778, "2031-01-03": 911 }, 2035), 2030, "2031-06-01").clp).toBe(911);
    expect(() => observadoAtYearEnd(bookWith({ ...DECEMBER, "2031-01-20": 912 }, 2035), 2030, "2031-06-01")).toThrow(ObservadoMissingError);
  });
});

describe("the observado of a day", () => {
  it("is the last bank day's on a weekend and on a holiday, whatever was filled in there", () => {
    const book = bookWith({ ...DECEMBER, "2030-12-28": 1, "2030-12-31": 777, ...JANUARY });
    expect(observadoInForce(book, "2030-12-29")).toEqual({ date: "2030-12-27", clp: 902 });
    expect(observadoInForce(book, "2030-12-31")).toEqual({ date: "2030-12-30", clp: 903 });
    expect(observadoInForce(book, "2031-01-01").clp).toBe(903);
  });

  it("throws on a bank day missing inside the series, and on a weekend after one", () => {
    const book = bookWith({ "2030-12-26": 901, "2030-12-30": 903 });
    expect(() => observadoInForce(book, "2030-12-27")).toThrow(ObservadoMissingError);
    expect(() => observadoInForce(book, "2030-12-29")).toThrow(/2030-12-27, a bank day inside the stored series/);
  });

  it("carries the newest row to a day not published yet, for a week", () => {
    expect(observadoInForce(bookWith(DECEMBER), "2031-01-06").clp).toBe(903);
    expect(() => observadoInForce(bookWith(DECEMBER), "2031-01-07")).toThrow(/the latest is 2030-12-30, 8 days earlier/);
  });
});
