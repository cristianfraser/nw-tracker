import { describe, expect, it } from "vitest";
import { contrastOnDarkSurface, DEFAULT_PALETTE_RGB, defaultPaletteFamilyRgb, defaultPaletteHex, harmonyColors, mutedToneOf } from "./defaultPalette.js";

const distance = (a: string, b: string): number => {
  const [x, y] = [a, b].map((c) => c.split(",").map(Number)) as [number[], number[]];
  return Math.hypot(...x.map((v, i) => v - (y[i] ?? 0)));
};

describe("default palette", () => {
  it("reads on the dark surface, every entry and its muted tone", () => {
    for (const [slug, rgb] of Object.entries(DEFAULT_PALETTE_RGB)) {
      expect(contrastOnDarkSurface(rgb), slug).toBeGreaterThanOrEqual(3);
      expect(contrastOnDarkSurface(mutedToneOf(rgb)), slug).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps the net-worth buckets apart from each other", () => {
    const buckets = ["cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"].map((s) => DEFAULT_PALETTE_RGB[s] ?? "");
    for (let i = 0; i < buckets.length; i++) {
      for (let j = i + 1; j < buckets.length; j++) expect(distance(buckets[i] ?? "", buckets[j] ?? "")).toBeGreaterThan(35);
    }
  });

  it("refuses a colour that is not r,g,b", () => {
    expect(() => harmonyColors({ id: "b", rgb: "125,211", accounts: [], groups: [], foreign: [], manyHues: false })).toThrow(/not r,g,b/);
  });

  it("finds a slug's entry through its ancestors, and refuses a slug it does not name", () => {
    expect(defaultPaletteFamilyRgb(["cash_eqs__dap", "cash_eqs__cash_savings", "cash_eqs"])).toBe(DEFAULT_PALETTE_RGB.cash_eqs);
    expect(defaultPaletteFamilyRgb(["brokerage_crypto__bitcoin", "brokerage_crypto", "brokerage"])).toBe(DEFAULT_PALETTE_RGB.brokerage_crypto);
    expect(defaultPaletteFamilyRgb(["flows_income", "flows"])).toBeNull();
    expect(defaultPaletteHex("liabilities")).toBe("#c62121");
    expect(() => defaultPaletteHex("flows")).toThrow(/no colour/);
  });
});
