import { describe, expect, it } from "vitest";
import { chileDayOfSqliteUtc, dateFromSqliteUtc, sqliteUtcText } from "./sqliteUtc.js";

describe("SQLite UTC timestamps", () => {
  it("writes the instant in UTC and reads it back", () => {
    const at = new Date("2026-07-02T03:59:30.900Z");
    expect(sqliteUtcText(at)).toBe("2026-07-02 03:59:30");
    expect(dateFromSqliteUtc("2026-07-02 03:59:30").toISOString()).toBe("2026-07-02T03:59:30.000Z");
  });

  it("gives the Chile day, not the UTC one", () => {
    expect(chileDayOfSqliteUtc("2026-07-02 03:59:30")).toBe("2026-07-01");
    expect(chileDayOfSqliteUtc("2026-07-02 04:00:00")).toBe("2026-07-02");
  });

  it("throws on any other text", () => {
    for (const bad of ["2026-07-02", "2026-07-02T03:59:30Z", "2026-13-02 00:00:00", ""]) expect(() => dateFromSqliteUtc(bad)).toThrow();
  });
});
