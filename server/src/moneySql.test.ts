import { describe, expect, it } from "vitest";
import { db } from "./db.js";

describe("currencies.minor_digits is fixed (migration 441)", () => {
  const digits = (code: string) => (db.prepare(`SELECT minor_digits FROM currencies WHERE code = ?`).get(code) as { minor_digits: number }).minor_digits;

  it("refuses a change of a currency's digits and leaves them as they were", () => {
    const before = digits("usd");
    expect(() => db.prepare(`UPDATE currencies SET minor_digits = ? WHERE code = 'usd'`).run(before + 1)).toThrow(/minor_digits is fixed/);
    expect(digits("usd")).toBe(before);
  });

  it("lets a write that keeps the digits through", () => {
    const before = digits("clp");
    expect(() => db.prepare(`UPDATE currencies SET minor_digits = minor_digits WHERE code = 'clp'`).run()).not.toThrow();
    expect(digits("clp")).toBe(before);
  });
});
