import { describe, expect, it } from "vitest";
import { nearestReferenceKey } from "./chartReferenceLines";

const keys = ["a", "b", "c"];
const rows = (last: Record<string, number | null>) => [{ net: 1, a: 1, b: 1, c: 1 }, last];

describe("nearestReferenceKey", () => {
  it("picks the line closest to the anchor's last value among the visible ones", () => {
    expect(nearestReferenceKey(rows({ net: 260, a: 50, b: 250, c: 400 }), "net", keys, [0, 500])).toBe("b");
  });

  it("takes the second nearest when the nearest is outside the domain", () => {
    expect(nearestReferenceKey(rows({ net: 480, a: 100, b: 250, c: 510 }), "net", keys, [0, 500])).toBe("b");
  });

  it("picks none when no line is inside the domain", () => {
    expect(nearestReferenceKey(rows({ net: 10, a: 50, b: 250, c: 400 }), "net", keys, [0, 20])).toBeNull();
  });

  it("breaks a tie toward the lower line, whatever the order", () => {
    expect(nearestReferenceKey(rows({ net: 150, a: 200, b: 100, c: 400 }), "net", keys, [0, 500])).toBe("b");
  });

  it("reads the last row where the anchor has a value", () => {
    const trailing = [{ net: 260, a: 50, b: 250 }, { net: null, a: 500, b: null }];
    expect(nearestReferenceKey(trailing, "net", ["a", "b"], [0, 500])).toBe("b");
  });

  it("picks none when the anchor has no value anywhere", () => {
    expect(nearestReferenceKey([{ net: null, a: 1 }], "net", ["a"], [0, 5])).toBeNull();
  });
});
