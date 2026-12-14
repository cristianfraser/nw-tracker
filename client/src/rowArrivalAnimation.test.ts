import { describe, expect, it } from "vitest";
import { arrivalShifts, nextSeenKeys } from "./rowArrivalAnimation";

const rows = (...spec: [string, number][]) => spec.map(([key, height]) => ({ key, height }));

describe("arrivalShifts", () => {
  it("moves the rows below a new one by its height, and none above it", () => {
    const shifts = arrivalShifts(rows(["a", 40], ["new", 52], ["b", 40], ["c", 40]), new Set(["new"]));
    expect([...shifts]).toEqual([
      ["b", 52],
      ["c", 52],
    ]);
  });
  it("adds up every new row above", () => {
    const shifts = arrivalShifts(rows(["n1", 40], ["a", 40], ["n2", 60], ["b", 40]), new Set(["n1", "n2"]));
    expect([...shifts]).toEqual([
      ["a", 40],
      ["b", 100],
    ]);
  });
  it("moves nothing when nothing arrived (the list growing or the page moving)", () => {
    expect(arrivalShifts(rows(["a", 40], ["b", 40]), new Set()).size).toBe(0);
  });
});

describe("nextSeenKeys", () => {
  it("takes the first non-empty list as the baseline", () => {
    expect(nextSeenKeys(null, []).seen).toBeNull();
    const first = nextSeenKeys(null, ["a", "b"]);
    expect(first.arrived.size).toBe(0);
    expect([...first.seen!]).toEqual(["a", "b"]);
  });
  it("reports only keys never shown, and keeps those that fell off", () => {
    const r = nextSeenKeys(new Set(["a", "b"]), ["n", "a"]);
    expect([...r.arrived]).toEqual(["n"]);
    expect([...r.seen!].sort()).toEqual(["a", "b", "n"]);
  });
  it("takes rows added after the last one seen as the list growing, not arrivals", () => {
    const r = nextSeenKeys(new Set(["a", "b"]), ["n", "a", "b", "c", "d"]);
    expect([...r.arrived]).toEqual(["n"]);
    expect([...r.seen!].sort()).toEqual(["a", "b", "c", "d", "n"]);
    // The grown rows are seen: a row arriving above them later is the only arrival.
    expect([...nextSeenKeys(r.seen, ["m", "n", "a", "b", "c", "d"]).arrived]).toEqual(["m"]);
  });
  it("takes a batch of new rows that fills the whole list as arrivals", () => {
    expect([...nextSeenKeys(new Set(["a", "b"]), ["x", "y"]).arrived]).toEqual(["x", "y"]);
  });
});
