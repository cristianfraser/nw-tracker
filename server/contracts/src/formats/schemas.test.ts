import { describe, expect, it } from "vitest";
import { chileMinuteSchema, chileSecondSchema } from "./schemas.js";

describe("Chile wall-clock schemas", () => {
  it("take a real day and time", () => {
    expect(chileSecondSchema.safeParse("2026-12-17 13:45:00").success).toBe(true);
    expect(chileSecondSchema.safeParse("2028-02-29 23:59:59").success).toBe(true);
    expect(chileMinuteSchema.safeParse("2026-12-17 13:45").success).toBe(true);
  });

  it("refuse a day or time that does not exist", () => {
    // An OCR misread of a printed «04/01/37» as «04/71/37» must not reach the import as month 71.
    expect(chileSecondSchema.safeParse("2037-71-04 13:45:00").success).toBe(false);
    expect(chileSecondSchema.safeParse("2027-02-29 10:00:00").success).toBe(false);
    expect(chileSecondSchema.safeParse("2026-12-17 24:00:00").success).toBe(false);
    expect(chileMinuteSchema.safeParse("2026-04-31 10:00").success).toBe(false);
    expect(chileMinuteSchema.safeParse("2026-12-17 10:60").success).toBe(false);
  });
});
