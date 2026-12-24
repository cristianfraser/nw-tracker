import { describe, expect, it } from "vitest";
import { DEFAULT_PALETTE_RGB } from "nw-tracker-contracts/defaultPalette";
import { assignVgaColors, dataColorHex, dataFill } from "./dataColors";

const assign = (...lists: string[][]) => assignVgaColors(lists);
const fill = (map: ReturnType<typeof assign>, hex: string) => map.get(hex)?.fill;
const one = (hex: string) => assign([hex]).get(hex);

describe("assignVgaColors", () => {
  it("keeps the hue of a lone colour: red stays red, gold gold, violet purple", () => {
    for (const [own, vga] of [
      ["8f1818", "#ff0000"], // liabilities: red, not maroon
      ["5b28bd", "#800080"], // real estate
      ["2424bf", "#0000ff"], // brokerage
      ["1aab13", "#008000"], // retirement
      ["f59e0b", "#808000"], // investments: no orange in the palette
      ["eab308", "#ffff00"], // crypto
      ["ec4899", "#ff00ff"],
      ["64748b", "#808080"],
      ["839d89", "#008000"], // a sage is a green, a slate a grey
    ] as const) {
      expect(one(own)?.fill, own).toBe(vga);
    }
  });

  it("paints a bright fill's lines and text in its dark step", () => {
    expect(one("eab308")).toEqual({ fill: "#ffff00", line: "#808000" });
    expect(one("a0dae8")).toEqual({ fill: "#00ffff", line: "#008080" });
    expect(one("1aab13")).toEqual({ fill: "#008000", line: "#008000" });
  });

  it("tells two siblings of one hue apart by lightness, whichever comes first", () => {
    for (const list of [["3b5ece", "2563eb"], ["2563eb", "3b5ece"]]) {
      const map = assign(list);
      expect([fill(map, "3b5ece"), fill(map, "2563eb")]).toEqual(["#000080", "#0000ff"]);
    }
  });

  it("sends a third blue to a neighbouring hue, and a third red nowhere", () => {
    expect(new Set([...assign(["3b5ece", "2563eb", "1d4ed8"]).values()].map((p) => p.fill))).toContain("#008080");
    const reds = assign(["dc2626", "ef4444", "a10b1d"]);
    for (const p of reds.values()) expect(["#ff0000", "#800000"]).toContain(p.fill);
  });

  it("gives the yellow to the gold, not to a tan or an orange beside it", () => {
    const map = assign(["d9bfa3", "f59e0b", "eab308"]);
    expect(fill(map, "eab308")).toBe("#ffff00");
    expect(fill(map, "d9bfa3")).toBe("#808000");
  });

  it("repeats a step, never beside itself, once neighbours are taken too", () => {
    const list = ["3b5ece", "1d9aa8", "2563eb", "9de3f5", "3c6ec8"];
    const map = assign(list);
    list.slice(1).forEach((c, i) => expect(fill(map, c)).not.toBe(fill(map, list[i]!)));
    expect(["#0000ff", "#000080"]).toContain(fill(map, "3c6ec8"));
  });

  it("keeps a palette colour as it is", () => {
    for (const hex of ["ff0000", "800000", "ffff00", "000080", "808080"]) expect(one(hex)?.fill).toBe(`#${hex}`);
  });

  it("keeps a colour the same in every list, and is the same whatever is painted later", () => {
    const base = assign(["1aab13", "2424bf"]);
    const more = assign(["1aab13", "2424bf"], ["1aab13", "20a020"], ["ff8800"]);
    for (const [hex, p] of base) expect(more.get(hex)).toEqual(p);
    expect(fill(more, "20a020")).not.toBe(fill(more, "1aab13"));
  });
});

describe("dataFill", () => {
  it("turns a data colour into its fill and leaves the rest", () => {
    expect(dataFill("var(--data-0102ff, rgb(1,2,255))")).toBe("var(--data-fill-0102ff, rgb(1,2,255))");
    expect(dataFill("var(--data-fill-0102ff, red)")).toBe("var(--data-fill-0102ff, red)");
    expect(dataFill("var(--series-cash, red)")).toBe("var(--series-cash, red)");
  });
});

describe("dataColorHex", () => {
  it("reads both stored shapes and refuses the rest", () => {
    expect([dataColorHex("1, 2,255"), dataColorHex("#ABCDEF")]).toEqual(["0102ff", "abcdef"]);
    for (const bad of ["1,2", "1,2,256", "red", ""]) expect(() => dataColorHex(bad)).toThrow("data colour");
  });
});

describe("the default palette under the 16 colours", () => {
  it("draws each net-worth bucket, and the mortgage and the cards, in a colour of its own", () => {
    for (const slugs of [
      ["cash_eqs", "liabilities", "real_estate", "inversiones", "brokerage", "retirement"],
      ["liabilities_mortgage", "liabilities_credit_card"],
    ]) {
      const colors = slugs.map((slug) => dataColorHex(DEFAULT_PALETTE_RGB[slug] ?? ""));
      const paints = assignVgaColors([colors]);
      expect(new Set(colors.map((c) => paints.get(c)?.line)).size).toBe(slugs.length);
    }
  });
});
