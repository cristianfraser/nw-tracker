import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { pairOnlyWay } from "./onlyWay.js";

type Pair = readonly [number, number];
const has = (pairs: readonly Pair[], l: number, r: number) => pairs.some((p) => p[0] === l && p[1] === r);
const run = (lefts: readonly number[], rights: readonly number[], edges: readonly Pair[], named: readonly Pair[] = [], decided = false) => {
  const found = pairOnlyWay(lefts, {
    fits: (l) => rights.filter((r) => has(edges, l, r)),
    names: (l, r) => has(named, l, r),
    compareLefts: (a, b) => a - b,
    compareRights: (a, b) => a - b,
    decided: () => decided,
  });
  const sorted = (xs: readonly number[]) => [...xs].sort((a, b) => a - b);
  return {
    pairs: found.pairs.map((p) => [p.left, p.right] as const).sort((a, b) => a[0] - b[0]),
    open: found.open.map((g) => [sorted(g.lefts), sorted(g.rights)]).sort((a, b) => (a[0]?.[0] ?? 0) - (b[0]?.[0] ?? 0)),
  };
};

describe("pairing only where there is one way", () => {
  it("pairs one with one, and leaves two for one", () => {
    expect(run([1], [1], [[1, 1]])).toEqual({ pairs: [[1, 1]], open: [] });
    expect(run([1, 2], [1], [[1, 1], [2, 1]])).toEqual({ pairs: [], open: [[[1, 2], [1]]] });
  });

  it("follows the row that has one partner", () => {
    expect(run([1, 2], [1, 2], [[1, 1], [1, 2], [2, 2]]).pairs).toEqual([[1, 1], [2, 2]]);
  });

  it("a named pair goes before those nothing names, and two named for one stay open", () => {
    expect(run([1, 2], [1], [[1, 1], [2, 1]], [[2, 1]])).toEqual({ pairs: [[2, 1]], open: [] });
    expect(run([1, 2], [1], [[1, 1], [2, 1]], [[1, 1], [2, 1]]).pairs).toEqual([]);
  });

  it("twins are paired in order only when exchanging them changes nothing", () => {
    const twins: Pair[] = [[1, 1], [1, 2], [2, 1], [2, 2]];
    expect(run([1, 2], [1, 2], twins).pairs).toEqual([]);
    expect(run([1, 2], [1, 2], twins, [], true).pairs).toEqual([[1, 1], [2, 2]]);
  });

  it("of more rows than partners, takes the first when they are all alike", () => {
    const three = (alike: boolean, edges: readonly Pair[]) =>
      pairOnlyWay([3, 1, 2], {
        fits: (l) => [1, 2].filter((r) => has(edges, l, r)),
        compareLefts: (a, b) => a - b,
        compareRights: (a, b) => a - b,
        decided: () => false,
        alikeLefts: () => alike,
      });
    const all: Pair[] = [1, 2, 3].flatMap((l) => [[l, 1], [l, 2]] as Pair[]);
    expect(three(true, all)).toEqual({ pairs: [{ left: 1, right: 1 }, { left: 2, right: 2 }], open: [] });
    expect(three(false, all).pairs).toEqual([]);
    expect(three(true, all.slice(1)).pairs).toEqual([]);
  });

  it("answers the same whatever order the rows come in, one to one, and without names never where another way exists", () => {
    const ids = [1, 2, 3, 4];
    const cells = ids.flatMap((l) => ids.map((r): Pair => [l, r]));
    fc.assert(
      fc.property(
        fc.subarray(cells),
        fc.subarray(cells),
        fc.boolean(),
        fc.shuffledSubarray(ids, { minLength: 4 }),
        fc.shuffledSubarray(ids, { minLength: 4 }),
        (edges, names, decided, lefts, rights) => {
          const found = run(ids, ids, edges, names, decided);
          expect(run(lefts, rights, edges, names, decided)).toEqual(found);
          expect(new Set(found.pairs.map((p) => p[0])).size).toBe(found.pairs.length);
          expect(new Set(found.pairs.map((p) => p[1])).size).toBe(found.pairs.length);
          expect(found.pairs.every(([l, r]) => has(edges, l, r))).toBe(true);
          const plain = run(ids, ids, edges).pairs;
          const swaps = plain.some(([l, r]) => plain.some(([l2, r2]) => l !== l2 && has(edges, l, r2) && has(edges, l2, r)));
          expect(swaps).toBe(false);
        }
      )
    );
  });
});
