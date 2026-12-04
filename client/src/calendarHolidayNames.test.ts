import { HOLIDAY_KEYS } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import master from "./i18n/master.json";

describe("calendar holiday names", () => {
  it("names every holiday key the server lists, in both languages", () => {
    const names = (master as unknown as { calendar: { holidays: Record<string, { en: string; es: string }> } }).calendar.holidays;
    const keys = [...HOLIDAY_KEYS].sort();
    expect(keys.filter((k) => !names[k]?.en || !names[k]?.es)).toEqual([]);
    expect(Object.keys(names).sort()).toEqual(keys);
  });
});
