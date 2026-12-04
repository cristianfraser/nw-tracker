import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import master from "./i18n/master.json";

/** The name keys the server's holiday calendars use (`server/contracts/data/holidayKeys.json`). */
const { keys: serverKeys } = JSON.parse(
  readFileSync(new URL("../../server/contracts/data/holidayKeys.json", import.meta.url), "utf-8")
) as { keys: string[] };

describe("calendar holiday names", () => {
  it("names every holiday key the server lists, in both languages", () => {
    const names = (master as unknown as { calendar: { holidays: Record<string, { en: string; es: string }> } }).calendar.holidays;
    const keys = [...new Set(serverKeys)].sort();
    expect(keys.filter((k) => !names[k]?.en || !names[k]?.es)).toEqual([]);
    expect(Object.keys(names).sort()).toEqual(keys);
  });
});
