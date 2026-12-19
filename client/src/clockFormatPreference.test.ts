import { describe, expect, it } from "vitest";
import { clockFormatFromTimeZone } from "./clockFormatPreference";

describe("clock format seed", () => {
  it("is 12-hour in United States zones only", () => {
    expect(clockFormatFromTimeZone("America/New_York")).toBe("12h");
    expect(clockFormatFromTimeZone("America/Indiana/Indianapolis")).toBe("12h");
    expect(clockFormatFromTimeZone("Pacific/Honolulu")).toBe("12h");
    expect(clockFormatFromTimeZone("America/Toronto")).toBe("24h");
    expect(clockFormatFromTimeZone("Europe/London")).toBe("24h");
    expect(clockFormatFromTimeZone("America/Santiago")).toBe("24h");
    expect(clockFormatFromTimeZone(null)).toBe("24h");
  });
});
