import { describe, expect, it } from "vitest";
import { assignVgaColors, dataColorHex, VGA_DATA_COLORS } from "./dataColors";

const assign = (...families: string[][]) => assignVgaColors(families);

describe("assignVgaColors", () => {
  it("gives a lone colour its nearest by hue, pale or dark", () => {
    const one = (hex: string) => assign([hex]).get(hex);
    expect(one("a0dae8")).toBe("#008080");
    expect(one("1aab13")).toBe("#008000");
    expect(one("8f1818")).toBe("#800000");
    expect(one("ef4444")).toBe("#ff0000");
    expect(one("64748b")).toBe("#808080");
  });

  it("gives a violet beside a blue the purple, whichever comes first", () => {
    for (const family of [["5b28bd", "2424bf"], ["2424bf", "5b28bd"]]) {
      expect(["2424bf", "5b28bd"].map((c) => assign(family).get(c))).toEqual(["#0000ff", "#800080"]);
    }
  });

  it("keeps a palette colour as it is", () => {
    for (const c of VGA_DATA_COLORS) expect(assign([c.slice(1)]).get(c.slice(1))).toBe(c);
  });

  it("never gives two members of a family one colour while the palette lasts", () => {
    const greens = ["22c55e", "16a34a", "15803d", "4ade80", "86efac", "10b981", "14532d", "166534", "34d399", "2e9228"];
    expect(new Set(assign(greens).values()).size).toBe(VGA_DATA_COLORS.length);
  });

  it("past the palette keeps neighbours apart", () => {
    const family = Array.from({ length: 24 }, (_, i) => (0x204060 + i * 0x0a0703).toString(16).padStart(6, "0"));
    const map = assign(family);
    family.slice(1).forEach((c, i) => expect(map.get(c)).not.toBe(map.get(family[i]!)));
  });

  it("keeps a colour the same in every family, and later siblings away from it", () => {
    const map = assign(["1aab13", "2424bf"], ["1aab13", "20a020"]);
    expect(map.get("1aab13")).toBe(assign(["1aab13", "2424bf"]).get("1aab13"));
    expect(map.get("20a020")).not.toBe(map.get("1aab13"));
  });

  it("is the same whatever is painted later", () => {
    const base = assign(["1aab13", "2424bf"]);
    const more = assign(["1aab13", "2424bf"], ["ff8800"], ["123456"]);
    for (const [hex, vga] of base) expect(more.get(hex)).toBe(vga);
  });
});

describe("dataColorHex", () => {
  it("reads both stored shapes and refuses the rest", () => {
    expect([dataColorHex("1, 2,255"), dataColorHex("#ABCDEF")]).toEqual(["0102ff", "abcdef"]);
    for (const bad of ["1,2", "1,2,256", "red", ""]) expect(() => dataColorHex(bad)).toThrow("data colour");
  });
});
