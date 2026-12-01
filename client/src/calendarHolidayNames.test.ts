import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import master from "./i18n/master.json";

/** The server's one Chile holiday list (`server/contracts/data/chileHolidays.json`). */
const holidays = JSON.parse(
  readFileSync(new URL("../../server/contracts/data/chileHolidays.json", import.meta.url), "utf-8")
) as { holidays: { date: string; key: string }[] };

describe("calendar holiday names", () => {
  it("names every holiday the server lists, in both languages", () => {
    const names = (master as unknown as { calendar: { holidays: Record<string, { en: string; es: string }> } }).calendar.holidays;
    const keys = [...new Set(holidays.holidays.map((h) => h.key))].sort();
    expect(keys.filter((k) => !names[k]?.en || !names[k]?.es)).toEqual([]);
    expect(Object.keys(names).sort()).toEqual(keys);
  });
});
