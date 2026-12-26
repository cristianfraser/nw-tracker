import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assignCapitalReturns, type CapitalCredit, type CapitalOutflow, type CapitalOutflowDating } from "./capitalReturns.js";

const out = (key: string, day: string, over: Partial<CapitalOutflow> = {}): CapitalOutflow => ({
  key,
  institution: "north",
  may_be: new Set(),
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
    const unplaced = (key: string, account: string) => out(key, "1812-03-11", { institution: account, may_be: new Set(["north"]) });
    const c = credit(1, "1812-03-12", { named: "north" });
    expect(run([c], [unplaced("x", "account:1"), out("a", "1812-03-02")]).taken).toEqual({ 1: "a" });
    expect(run([c], [unplaced("x", "account:1")]).taken).toEqual({ 1: "x" });
    expect(run([c], [unplaced("x", "account:1"), unplaced("y", "account:2")])).toEqual({ taken: {}, waiting: { 1: ["x", "y"] } });
    expect(run([credit(1, "1812-03-12", { named: "south" })], [unplaced("x", "account:1")]).taken).toEqual({});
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

  it("never gives one withdrawal to two credits, and leaves no single-institution match undone", () => {
    const day = fc.integer({ min: 1, max: 28 }).map((d) => `1812-03-${String(d).padStart(2, "0")}`);
    const pesos = fc.integer({ min: 1, max: 3 });
    const place = fc.constantFrom("north", "south");
    const outflows = fc
      .array(fc.record({ occurred_on: day, amount_clp: pesos, institution: place }), { maxLength: 8 })
      .map((rows) => rows.map((r, i) => out(`o${i}`, r.occurred_on, r)));
    const credits = fc
      .array(fc.record({ occurred_on: day, amount_clp: pesos, named: fc.option(place, { nil: null }), rank: fc.constantFrom(1, 2) }), { maxLength: 8 })
      .map((rows) => rows.map((r, i) => credit(i + 1, r.occurred_on, r)));
    fc.assert(
      fc.property(credits, outflows, (cs, os) => {
        const { byCredit, waiting } = assignCapitalReturns(cs, os);
        const used = [...byCredit.values()].map((o) => o.key);
        expect(new Set(used).size).toBe(used.length);
        for (const [id, left] of waiting) {
          expect(byCredit.has(id)).toBe(false);
          expect(new Set(left.map((o) => o.institution)).size).toBeGreaterThan(1);
          for (const o of left) expect(used).not.toContain(o.key);
        }
        for (const c of cs) {
          const id = c.movement_ids[0]!;
          if (byCredit.has(id) || waiting.has(id)) continue;
          // Nothing free fits it: alone with what is left, it takes nothing.
          expect(assignCapitalReturns([c], os.filter((o) => !used.includes(o.key))).byCredit.size).toBe(0);
        }
      })
    );
  });
});
