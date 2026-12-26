import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assignCapitalReturns, type CapitalCredit, type CapitalOutflow, type CapitalOutflowDating } from "./capitalReturns.js";

const out = (key: string, day: string, over: Partial<CapitalOutflow> = {}): CapitalOutflow => ({
  key,
  institution: "north",
  unplaced: false,
  occurred_on: day,
  amount_clp: 500,
  dating: "dated",
  ...over,
});
const credit = (id: number, day: string, over: Partial<CapitalCredit> = {}): CapitalCredit => ({
  movement_ids: [id],
  occurred_on: day,
  amount_clp: 500,
  named: null,
  accepts: new Set<CapitalOutflowDating>(["dated"]),
  rank: 1,
  ...over,
});
/** Each credit's withdrawal and, for the ones that wait, the withdrawals they fit. */
const run = (credits: CapitalCredit[], outflows: CapitalOutflow[]) => {
  const r = assignCapitalReturns(credits, outflows);
  return {
    taken: Object.fromEntries([...r.byCredit].map(([id, o]) => [id, o.key])),
    waiting: Object.fromEntries([...r.waiting].map(([id, os]) => [id, os.map((o) => o.key).sort()])),
  };
};

describe("assignCapitalReturns", () => {
  it("uses a withdrawal up: of two credits only the nearest is its return", () => {
    expect(run([credit(1, "1812-03-14"), credit(2, "1812-03-11")], [out("a", "1812-03-10")])).toEqual({ taken: { 2: "a" }, waiting: {} });
  });

  it("takes the nearest of one institution's equal withdrawals", () => {
    expect(run([credit(1, "1812-03-12")], [out("a", "1812-03-02"), out("b", "1812-03-11")])).toEqual({ taken: { 1: "b" }, waiting: {} });
  });

  it("leaves a credit that fits two institutions to a person, however near one is", () => {
    const outflows = [out("a", "1812-03-02"), out("b", "1812-03-12", { institution: "south" })];
    expect(run([credit(1, "1812-03-12")], outflows)).toEqual({ taken: {}, waiting: { 1: ["a", "b"] } });
  });

  it("takes only the withdrawals of the institution the bank names", () => {
    const outflows = [out("a", "1812-03-02"), out("b", "1812-03-12", { institution: "south" })];
    expect(run([credit(1, "1812-03-12", { named: "north" })], outflows).taken).toEqual({ 1: "a" });
    expect(run([credit(1, "1812-03-12", { named: "east" })], outflows)).toEqual({ taken: {}, waiting: {} });
  });

  it("takes a withdrawal from an unplaced account for a named credit only when the named institution has none", () => {
    const unplaced = (key: string, account: string) => out(key, "1812-03-11", { institution: account, unplaced: true });
    const c = credit(1, "1812-03-12", { named: "north" });
    expect(run([c], [unplaced("x", "account:1"), out("a", "1812-03-02")]).taken).toEqual({ 1: "a" });
    expect(run([c], [unplaced("x", "account:1")]).taken).toEqual({ 1: "x" });
    expect(run([c], [unplaced("x", "account:1"), unplaced("y", "account:2")])).toEqual({ taken: {}, waiting: { 1: ["x", "y"] } });
    expect(run([c], [out("s", "1812-03-11", { institution: "account:3" })])).toEqual({ taken: {}, waiting: {} });
  });

  it("shares one institution's withdrawals out so that no return is left as income by the order", () => {
    // Credit 1 is nearest to «b», the only one credit 2 fits.
    expect(run([credit(1, "1812-03-12"), credit(2, "1812-03-25")], [out("a", "1812-03-10"), out("b", "1812-03-12")]).taken).toEqual({ 1: "a", 2: "b" });
  });

  it("settles a tie once another credit has taken one side", () => {
    const outflows = [out("a", "1812-03-10"), out("b", "1812-03-10", { institution: "south" })];
    expect(run([credit(1, "1812-03-10"), credit(2, "1812-03-12", { named: "south" })], outflows)).toEqual({ taken: { 1: "a", 2: "b" }, waiting: {} });
  });

  it("lets a named credit choose before a nearer one that names nobody", () => {
    expect(run([credit(1, "1812-03-10"), credit(2, "1812-03-12", { named: "north" })], [out("a", "1812-03-10")]).taken).toEqual({ 2: "a" });
  });

  it("gives one withdrawal to a wire printed in parts, and then to none of its parts", () => {
    const whole = credit(1, "1812-03-11", { movement_ids: [1, 2], amount_clp: 500, rank: 0 });
    const parts = [credit(1, "1812-03-11", { amount_clp: 200 }), credit(2, "1812-03-11", { amount_clp: 300 })];
    expect(run([whole, ...parts], [out("a", "1812-03-10"), out("b", "1812-03-10", { amount_clp: 200 })]).taken).toEqual({ 1: "a", 2: "a" });
  });

  it.each<[CapitalOutflowDating, string, string, boolean]>([
    ["dated", "1812-03-10", "1812-03-10", true],
    ["dated", "1812-03-10", "1812-03-24", true],
    ["dated", "1812-03-10", "1812-03-25", false],
    ["dated", "1812-03-10", "1812-03-09", false],
    ["month", "1812-03-31", "1812-03-02", true],
    ["month", "1812-03-31", "1812-04-01", false],
    ["afp", "1812-03-31", "1812-03-02", true],
    ["afp", "1812-03-31", "1812-05-02", false],
  ])("a %s withdrawal of %s and a credit of %s: %s", (dating, left, arrived, matched) => {
    const c = credit(1, arrived, { accepts: new Set([dating]) });
    expect(run([c], [out("a", left, { dating })]).taken).toEqual(matched ? { 1: "a" } : {});
  });

  describe("on any credits and withdrawals", () => {
    const day = fc.integer({ min: 1, max: 28 }).map((d) => `1812-03-${String(d).padStart(2, "0")}`);
    const pesos = fc.integer({ min: 1, max: 2 });
    const place = fc.constantFrom("north", "south");
    const withdrawals = (places: fc.Arbitrary<string>) =>
      fc
        .array(fc.record({ occurred_on: day, amount_clp: pesos, institution: places }), { maxLength: 7 })
        .map((rows) => rows.map((r, i) => out(`o${i}`, r.occurred_on, r)));
    /** Some are one wire in two parts. */
    const arrivals = (names: fc.Arbitrary<string | null>) =>
      fc
        .array(fc.record({ occurred_on: day, amount_clp: pesos, named: names, rank: fc.constantFrom(1, 2), parts: fc.constantFrom(1, 1, 2) }), { maxLength: 7 })
        .map((rows) => rows.map(({ parts, ...r }, i) => credit(10 * i, r.occurred_on, { ...r, movement_ids: parts === 1 ? [10 * i] : [10 * i, 10 * i + 1] })));
    const reaches = (c: CapitalCredit, o: CapitalOutflow) => assignCapitalReturns([c], [o]).byCredit.size > 0;

    it("never gives one withdrawal to two credits, and only what several institutions fit waits", () => {
      fc.assert(
        fc.property(arrivals(fc.option(place, { nil: null })), withdrawals(place), (cs, os) => {
          const { byCredit, waiting } = assignCapitalReturns(cs, os);
          const used = cs.flatMap((c) => {
            const keys = new Set(c.movement_ids.map((id) => byCredit.get(id)?.key));
            expect(keys.size).toBe(1);
            return [...keys].filter((k) => k != null);
          });
          expect(new Set(used).size).toBe(used.length);
          for (const c of cs) {
            const [id] = c.movement_ids;
            const left = os.filter((o) => !used.includes(o.key) && reaches(c, o));
            if (id == null || byCredit.has(id)) continue;
            expect(waiting.get(id)?.map((o) => o.key).sort() ?? []).toEqual(left.map((o) => o.key).sort());
            if (left.length > 0) expect(new Set(left.map((o) => o.institution)).size).toBeGreaterThan(1);
          }
        })
      );
    });

    it("answers the same in any order", () => {
      const both = fc.tuple(arrivals(fc.option(place, { nil: null })), withdrawals(place));
      fc.assert(
        fc.property(
          both.chain(([cs, os]) =>
            fc.tuple(fc.constant([cs, os] as const), fc.shuffledSubarray(cs, { minLength: cs.length }), fc.shuffledSubarray(os, { minLength: os.length }))
          ),
          ([[cs, os], cs2, os2]) => {
            expect(run(cs2, os2)).toEqual(run(cs, os));
          }
        )
      );
    });

    it("explains as many credits as one institution's withdrawals can", () => {
      const most = (cs: readonly CapitalCredit[], os: readonly CapitalOutflow[]): number => {
        const [c, ...rest] = cs;
        if (c == null) return 0;
        return Math.max(most(rest, os), ...os.filter((o) => reaches(c, o)).map((o) => 1 + most(rest, os.filter((x) => x !== o))));
      };
      fc.assert(
        fc.property(arrivals(fc.constant(null)), withdrawals(fc.constant("north")), (cs, os) => {
          const small = cs.slice(0, 5);
          const { byCredit } = assignCapitalReturns(small, os);
          expect(small.filter((c) => c.movement_ids.some((id) => byCredit.has(id)))).toHaveLength(most(small, os));
        })
      );
    });
  });
});
