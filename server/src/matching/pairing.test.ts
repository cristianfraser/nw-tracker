import { describe, expect, it } from "vitest";
import { pairOneToOne, rankByDistance } from "./pairing.js";

type Rec = { id: string; day: number; amount: number };
const rec = (id: string, day: number, amount = 100): Rec => ({ id, day, amount });
const base = {
  accepts: (l: Rec, r: Rec) => l.amount === r.amount && Math.abs(l.day - r.day) <= 3,
  distance: (l: Rec, r: Rec) => Math.abs(l.day - r.day),
};

describe("pairOneToOne — nearest", () => {
  it("pairs each left with the nearest day and uses a right once", () => {
    const lefts = [rec("a", 10), rec("b", 11)];
    const rights = [rec("x", 12), rec("y", 10)];
    const out = pairOneToOne(lefts, rights, { ...base, strategy: "nearest" });
    expect(out.pairs.map((p) => [p.left.id, p.right.id])).toEqual([["a", "y"], ["b", "x"]]);
    expect(out.unclaimed).toEqual([]);
  });

  it("reports two rights equally near instead of choosing", () => {
    const out = pairOneToOne([rec("a", 10)], [rec("x", 9), rec("y", 11)], { ...base, strategy: "nearest" });
    expect(out.pairs).toEqual([]);
    expect(out.ambiguous).toHaveLength(1);
    expect(out.ambiguous[0]!.rights.map((r) => r.id)).toEqual(["x", "y"]);
    expect(out.unpaired).toEqual([]);
  });

  it("pairs identical twins in input order", () => {
    const twins = (a: Rec, b: Rec) => a.day === b.day && a.amount === b.amount;
    const out = pairOneToOne([rec("a", 10), rec("b", 10)], [rec("x", 9), rec("y", 9)], { ...base, strategy: "nearest", twins });
    expect(out.pairs.map((p) => [p.left.id, p.right.id])).toEqual([["a", "x"], ["b", "y"]]);
    expect(out.ambiguous).toEqual([]);
  });

  it("leaves a left with nothing in the window unpaired", () => {
    const out = pairOneToOne([rec("a", 10)], [rec("x", 20)], { ...base, strategy: "nearest" });
    expect(out.unpaired.map((l) => l.id)).toEqual(["a"]);
    expect(out.unclaimed.map((r) => r.id)).toEqual(["x"]);
  });
});

describe("pairOneToOne — first", () => {
  it("takes the first acceptable right in input order, not the nearest", () => {
    const out = pairOneToOne([rec("a", 10)], [rec("x", 13), rec("y", 10)], { ...base, strategy: "first" });
    expect(out.pairs.map((p) => p.right.id)).toEqual(["x"]);
    expect(out.ambiguous).toEqual([]);
  });
});

describe("pairOneToOne — unique", () => {
  it("reports several candidates as ambiguous whatever their distance", () => {
    const out = pairOneToOne([rec("a", 10)], [rec("x", 10), rec("y", 12)], { ...base, strategy: "unique" });
    expect(out.pairs).toEqual([]);
    expect(out.ambiguous).toHaveLength(1);
  });

  it("claims a right once: the second left finds none left", () => {
    const out = pairOneToOne([rec("a", 10), rec("b", 10)], [rec("x", 10)], { ...base, strategy: "unique" });
    expect(out.pairs.map((p) => p.left.id)).toEqual(["a"]);
    expect(out.unpaired.map((l) => l.id)).toEqual(["b"]);
  });
});

describe("pairOneToOne — mutual_unique", () => {
  it("pairs a left and a right that only fit each other", () => {
    const out = pairOneToOne([rec("a", 10), rec("b", 20)], [rec("x", 11), rec("y", 21)], { ...base, strategy: "mutual_unique" });
    expect(out.pairs.map((p) => [p.left.id, p.right.id])).toEqual([["a", "x"], ["b", "y"]]);
    expect(out.ambiguous).toEqual([]);
  });

  it("two lefts wanting one right are both reported, where `unique` would pair the first", () => {
    const out = pairOneToOne([rec("a", 10), rec("b", 10)], [rec("x", 10)], { ...base, strategy: "mutual_unique" });
    expect(out.pairs).toEqual([]);
    expect(out.ambiguous.map((a) => [a.left.id, a.rights.map((r) => r.id)])).toEqual([["a", ["x"]], ["b", ["x"]]]);
    expect(out.unpaired).toEqual([]);
    expect(out.unclaimed.map((r) => r.id)).toEqual(["x"]);
  });

  it("a left with two rights is reported with both, and a left with none is unpaired", () => {
    const out = pairOneToOne([rec("a", 10), rec("b", 50)], [rec("x", 10), rec("y", 12)], { ...base, strategy: "mutual_unique" });
    expect(out.pairs).toEqual([]);
    expect(out.ambiguous.map((a) => [a.left.id, a.rights.map((r) => r.id)])).toEqual([["a", ["x", "y"]]]);
    expect(out.unpaired.map((l) => l.id)).toEqual(["b"]);
  });

  it("a crowded right does not stop an unrelated pair", () => {
    // a and b both want x; c and y only fit each other.
    const out = pairOneToOne([rec("a", 10), rec("b", 10), rec("c", 30)], [rec("x", 10), rec("y", 30)], {
      ...base,
      strategy: "mutual_unique",
    });
    expect(out.pairs.map((p) => [p.left.id, p.right.id])).toEqual([["c", "y"]]);
    expect(out.ambiguous.map((a) => a.left.id)).toEqual(["a", "b"]);
  });
});

describe("pairOneToOne — nearest_global", () => {
  it("closest pairs claim first so same-amount peers do not strand each other", () => {
    // Left order would give a→x (gap 3) and strand b; globally b→x (gap 0) and a→y (gap 2).
    const out = pairOneToOne([rec("a", 10), rec("b", 13)], [rec("x", 13), rec("y", 12)], { ...base, strategy: "nearest_global" });
    expect(out.pairs.map((p) => [p.left.id, p.right.id]).sort()).toEqual([["a", "y"], ["b", "x"]]);
    expect(out.tied).toBe(0);
  });

  it("pairs a tie in the declared order and counts it", () => {
    const out = pairOneToOne([rec("a", 10)], [rec("x", 9), rec("y", 11)], {
      ...base,
      strategy: "nearest_global",
      tieBreak: (p, q) => q.right.day - p.right.day,
    });
    expect(out.pairs.map((p) => p.right.id)).toEqual(["y"]);
    expect(out.tied).toBe(1);
  });
});

describe("rankByDistance", () => {
  it("orders nearest first, stable, and flags a tie at the top", () => {
    const r = rankByDistance(["a", "b", "c"], (c) => ({ a: 2, b: 1, c: 1 })[c as "a"]!);
    expect(r.ranked.map((x) => x.item)).toEqual(["b", "c", "a"]);
    expect(r.tiedAtTop).toBe(true);
    expect(rankByDistance(["a"], () => 0).tiedAtTop).toBe(false);
  });
});

describe("pairOneToOne — only_answer", () => {
  const same = (a: Rec, b: Rec) => a.day === b.day && a.amount === b.amount;
  const pair = (lefts: Rec[], rights: Rec[]) => {
    const out = pairOneToOne(lefts, rights, { ...base, strategy: "only_answer", twins: same, twinLefts: same });
    return { pairs: out.pairs.map((p) => [p.left.id, p.right.id]), ambiguous: out.ambiguous.map((a) => a.left.id) };
  };

  it("pairs the only answer, and twins in input order", () => {
    expect(pair([rec("a", 10)], [rec("x", 12)])).toEqual({ pairs: [["a", "x"]], ambiguous: [] });
    expect(pair([rec("a", 10), rec("b", 10)], [rec("x", 11), rec("y", 12)])).toEqual({ pairs: [["a", "x"], ["b", "y"]], ambiguous: [] });
  });

  it("reports every record of a group in which it matters which takes which", () => {
    expect(pair([rec("a", 10)], [rec("x", 10), rec("y", 12)])).toEqual({ pairs: [], ambiguous: ["a"] });
    expect(pair([rec("a", 10), rec("b", 11)], [rec("x", 12)])).toEqual({ pairs: [], ambiguous: ["a", "b"] });
    expect(pair([rec("a", 10), rec("b", 14)], [rec("x", 11), rec("y", 13)])).toEqual({ pairs: [], ambiguous: ["a", "b"] });
  });

  it("does not hold one group's doubt against another", () => {
    expect(pair([rec("a", 10), rec("b", 11), rec("c", 30)], [rec("x", 12), rec("y", 30)])).toEqual({ pairs: [["c", "y"]], ambiguous: ["a", "b"] });
  });
});
