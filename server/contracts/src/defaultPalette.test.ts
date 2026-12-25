import { describe, expect, it } from "vitest";
import { contrastOnDarkSurface, DEFAULT_PALETTE_RGB, defaultPaletteFamilyRgb, defaultPaletteHex, paletteShadeRgb } from "./defaultPalette.js";

const distance = (a: string, b: string): number => {
  const [x, y] = [a, b].map((c) => c.split(",").map(Number)) as [number[], number[]];
  return Math.hypot(...x.map((v, i) => v - (y[i] ?? 0)));
};

describe("default palette", () => {
  it("reads on the dark surface, every entry and every shade handed out", () => {
    for (const [slug, rgb] of Object.entries(DEFAULT_PALETTE_RGB)) {
      expect(contrastOnDarkSurface(rgb), slug).toBeGreaterThanOrEqual(3);
      for (let n = 1; n <= 12; n++) expect(contrastOnDarkSurface(paletteShadeRgb(rgb, n)), `${slug} shade ${n}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("gives a bucket's first twelve members colours that are told apart", () => {
    for (const slug of ["cash_eqs", "brokerage", "retirement", "real_estate", "liabilities_credit_card", "liabilities_mortgage"]) {
      const shades = Array.from({ length: 12 }, (_, n) => paletteShadeRgb(DEFAULT_PALETTE_RGB[slug] ?? "", n));
      for (let i = 0; i < shades.length; i++) {
        for (let j = i + 1; j < shades.length; j++) expect(distance(shades[i] ?? "", shades[j] ?? ""), `${slug} ${i}/${j}`).toBeGreaterThan(12);
      }
    }
  });

  it("shades any colour a person may pick, far down the sequence and readable", () => {
    for (const base of ["0,0,0", "128,128,128", "200,200,200", "0,0,91", "128,128,255", "255,0,40", "255,240,200"]) {
      const shades = Array.from({ length: 96 }, (_, n) => paletteShadeRgb(base, n));
      for (const shade of shades.slice(1)) expect(contrastOnDarkSurface(shade), `${base} ${shade}`).toBeGreaterThanOrEqual(3);
      expect(new Set(shades).size, base).toBeGreaterThanOrEqual(24);
    }
  });

  it("keeps the net-worth buckets apart from each other", () => {
    const buckets = ["cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"].map((s) => DEFAULT_PALETTE_RGB[s] ?? "");
    for (let i = 0; i < buckets.length; i++) {
      for (let j = i + 1; j < buckets.length; j++) expect(distance(buckets[i] ?? "", buckets[j] ?? "")).toBeGreaterThan(35);
    }
  });

  it("is a pure function of the colour and the position", () => {
    expect(paletteShadeRgb("160, 218, 232", 0)).toBe("160,218,232");
    expect(paletteShadeRgb("125,211,252", 3)).toBe(paletteShadeRgb("125,211,252", 3));
    expect(() => paletteShadeRgb("125,211", 1)).toThrow(/not r,g,b/);
    expect(() => paletteShadeRgb("125,211,252", -1)).toThrow(/shade -1/);
  });

  it("finds a slug's entry through its ancestors, and refuses a slug it does not name", () => {
    expect(defaultPaletteFamilyRgb(["cash_eqs__dap", "cash_eqs__cash_savings", "cash_eqs"])).toBe(DEFAULT_PALETTE_RGB.cash_eqs);
    expect(defaultPaletteFamilyRgb(["brokerage_crypto__bitcoin", "brokerage_crypto", "brokerage"])).toBe(DEFAULT_PALETTE_RGB.brokerage_crypto);
    expect(defaultPaletteFamilyRgb(["flows_income", "flows"])).toBeNull();
    expect(defaultPaletteHex("liabilities")).toBe("#c62121");
    expect(() => defaultPaletteHex("flows")).toThrow(/no colour/);
  });
});
