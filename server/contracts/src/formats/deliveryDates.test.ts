import { describe, expect, it } from "vitest";
import { readCaseFile } from "./caseFile.js";
import { isoWeekdayOf, readDeliveryDate, weekdayFromSpanishName, type ReadDeliveryDate, type StatedDeliveryDate } from "./deliveryDates.js";

type Case = { name: string; mail_day: string; stated: StatedDeliveryDate; expect?: ReadDeliveryDate; throws?: string };

describe("delivery dates (data/deliveryDateCases.json)", () => {
  for (const c of readCaseFile<Case[]>("deliveryDateCases.json")) {
    it(c.name, () => {
      if (c.throws) expect(() => readDeliveryDate(c.stated, c.mail_day)).toThrow(c.throws);
      else expect(readDeliveryDate(c.stated, c.mail_day)).toEqual(c.expect);
    });
  }

  it("reads Spanish weekdays as printed", () => {
    expect(weekdayFromSpanishName("Mié")).toBe(3);
    expect(weekdayFromSpanishName("sáb.")).toBe(6);
    expect(weekdayFromSpanishName("Domingo")).toBe(7);
    expect(weekdayFromSpanishName("Dic")).toBeNull();
    expect(isoWeekdayOf("2026-12-02")).toBe(3);
  });
});
