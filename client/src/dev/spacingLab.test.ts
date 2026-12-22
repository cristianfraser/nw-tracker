import { describe, expect, it } from "vitest";
import {
  activePresetId,
  cssBlock,
  declarations,
  parseQueryValue,
  parseStoredState,
  scaleValues,
  SPACING_GROUP as group,
} from "./spacingLab";

const list = [1, 2, 2, 4, 6, 8, 10, 12, 16, 16];

describe("parseQueryValue", () => {
  it("reads a preset id", () => {
    expect(parseQueryValue(group, "powers")).toEqual({ px: [2, 2, 2, 4, 4, 8, 8, 16, 16, 32], scale: 1 });
    expect(parseQueryValue(group, "default")).toEqual({ px: null, scale: 1 });
  });
  it("reads ten px values, zero and one decimal included", () => {
    expect(parseQueryValue(group, list.join(","))).toEqual({ px: list, scale: 1 });
    expect(parseQueryValue(group, "0,1.5,2,4,6,8,10,12,16,16")?.px?.slice(0, 2)).toEqual([0, 1.5]);
  });
  it.each([
    "",
    "cozy",
    "1,2,3",
    "1,2,2,4,6,8,10,12,16,16,20",
    "1,2,2,4,6,8,10,12,16,x",
    "1,2,2,4,6,8,10,12,16,",
    "1,2,2,4,6,8,10,12,16,-16",
    "1,2,2,4,6,8,10,12,16,1.25",
    "1,2,2,4,6,8,10,12,16,1e2",
  ])("refuses %j", (raw) => {
    expect(parseQueryValue(group, raw)).toBeNull();
  });
});

describe("parseStoredState", () => {
  it("reads back what the lab stores", () => {
    for (const state of [{ px: list, scale: 1.35 }, { px: null, scale: 0.5 }]) {
      expect(parseStoredState(group, JSON.stringify(state))).toEqual(state);
    }
  });
  it.each([
    "{",
    "null",
    '{"px":null}',
    '{"px":null,"scale":3}',
    '{"px":[1,2],"scale":1}',
    '{"px":[1,2,2,4,6,8,10,12,16,-1],"scale":1}',
    '{"px":[1,2,2,4,6,8,10,12,16,"16"],"scale":1}',
  ])("refuses %j", (text) => {
    expect(parseStoredState(group, text)).toBeNull();
  });
});

describe("scaleValues", () => {
  it("multiplies and rounds to one decimal, halves up", () => {
    expect(scaleValues([2, 3, 1, 7, 32], 1.15)).toEqual([2.3, 3.5, 1.2, 8.1, 36.8]);
    expect(scaleValues([1.5], 0.5)).toEqual([0.8]);
    expect(scaleValues(list, 1)).toEqual(list);
  });
});

describe("activePresetId", () => {
  it("names the preset, or nothing for a custom or scaled state", () => {
    expect(activePresetId(group, { px: null, scale: 1 })).toBe("default");
    expect(activePresetId(group, { px: group.defaults, scale: 1 })).toBe("default");
    expect(activePresetId(group, { px: list, scale: 1 })).toBe("flat-small");
    expect(activePresetId(group, { px: list, scale: 1.05 })).toBeNull();
    expect(activePresetId(group, { px: [3, ...list.slice(1)], scale: 1 })).toBeNull();
  });
});

describe("declarations", () => {
  it("writes each token in rem", () => {
    const out = declarations(group, [0.5, 1, 1.3, 3, 6, 8, 10, 12, 16, 32]);
    expect(out.slice(0, 4)).toEqual([
      ["--space-1", "0.03125rem"],
      ["--space-2", "0.0625rem"],
      ["--space-3", "0.08125rem"],
      ["--space-4", "0.1875rem"],
    ]);
    expect(out.at(-1)).toEqual(["--space-10", "2rem"]);
  });
  it("refuses a wrong number of values", () => {
    expect(() => declarations(group, [1, 2])).toThrow("2 values for 10 tokens");
  });
  it("builds the :root block", () => {
    const css = cssBlock(group, group.defaults);
    expect(css.startsWith(":root {\n  --space-1: 0.125rem;\n")).toBe(true);
    expect(css.endsWith("  --space-10: 2rem;\n}\n")).toBe(true);
  });
});
