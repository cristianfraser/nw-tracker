import { describe, expect, it } from "vitest";
import { mountOrderAfter } from "./stableChartInputs";

describe("mountOrderAfter", () => {
  it("a series that appears between two others is held last", () => {
    expect(mountOrderAfter(["a", "c"], ["a", "b", "c"])).toEqual(["a", "c", "b"]);
  });

  it("series leaving, or joining at the end, keep the children's order", () => {
    expect(mountOrderAfter(["a", "b", "c"], ["a", "c", "d"])).toEqual(["a", "c", "d"]);
  });

  it("series that swap places stay where they were", () => {
    expect(mountOrderAfter(["a", "b"], ["b", "a"])).toEqual(["a", "b"]);
  });
});
