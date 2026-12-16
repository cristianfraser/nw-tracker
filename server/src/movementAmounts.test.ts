import { toMinorIn } from "./displayUnits.js";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import {
  isMovementCurrency,
  movementClpLegOrZero,
  movementCurrencyChoices,
  movementLeg,
  MOVEMENT_CLP_LEG_SQL,
  MOVEMENT_USD_LEG_SQL,
  movementUsdLeg,
  requireMovementClp,
  type MovementAmountFields,
} from "./movementAmounts.js";

const row = (over: Partial<MovementAmountFields>): MovementAmountFields => ({
  amount: 100,
  currency: "clp",
  counter_amount: null,
  counter_currency: null,
  ...over,
});

const clpToUsd = row({ amount: 90_000, currency: "clp", counter_amount: 95, counter_currency: "usd" });
const eurOnly = row({ amount: 7, currency: "eur" });

describe("movement legs", () => {
  it("a leg is the row's own amount, or the counter leg of a conversion, or null", () => {
    expect(movementLeg(clpToUsd, "clp")).toBe(90_000);
    expect(movementLeg(clpToUsd, "usd")).toBe(95);
    expect(movementLeg(clpToUsd, "eur")).toBeNull();
    expect(movementLeg(eurOnly, "usd")).toBeNull();
    expect(movementLeg(eurOnly, "eur")).toBe(7);
  });

  it("the CLP leg is 0 when absent, the USD leg null", () => {
    expect(movementClpLegOrZero(clpToUsd)).toBe(90_000);
    expect(movementClpLegOrZero(row({ amount: 5, currency: "usd", counter_amount: 4_000, counter_currency: "clp" }))).toBe(4_000);
    expect(movementClpLegOrZero(eurOnly)).toBe(0);
    expect(movementUsdLeg(clpToUsd)).toBe(95);
    expect(movementUsdLeg(row({ amount: 5, currency: "usd" }))).toBe(5);
    expect(movementUsdLeg(eurOnly)).toBeNull();
  });
});

describe("requireMovementClp", () => {
  it("returns a CLP row's amount (a conversion's CLP from-leg too) and throws on any other currency, naming id and context", () => {
    expect(requireMovementClp(row({ amount: -250 }))).toBe(-250);
    expect(requireMovementClp(clpToUsd)).toBe(90_000);
    expect(() => requireMovementClp({ ...eurOnly, id: 42 }, "cartola")).toThrow(
      "Movement 42 is eur-denominated on a CLP-only surface (cartola)"
    );
    expect(() => requireMovementClp(eurOnly)).toThrow(/^Movement is eur-denominated on a CLP-only surface$/);
    expect(() => requireMovementClp({ ...eurOnly, id: null })).toThrow(/^Movement is eur/);
  });
});

describe("currency validation", () => {
  it("accepts only the core currencies of the currencies table", () => {
    expect(isMovementCurrency("clp")).toBe(true);
    expect(isMovementCurrency("usd")).toBe(true);
    expect(isMovementCurrency("zzz")).toBe(false);
    expect(isMovementCurrency("uf")).toBe(false);
    expect(isMovementCurrency("CLP")).toBe(false);
    expect(isMovementCurrency(5)).toBe(false);
    expect(isMovementCurrency(null)).toBe(false);
  });

  it("lists the codes upper case, slash separated", () => {
    const choices = movementCurrencyChoices();
    expect(choices).toMatch(/^[A-Z]{3}(\/[A-Z]{3})+$/);
    expect(choices.split("/")).toEqual(expect.arrayContaining(["CLP", "USD"]));
  });
});

describe("movement leg SQL fragments", () => {
  const mem = new Database(":memory:");
  afterAll(() => mem.close());
  mem.exec(`CREATE TABLE currencies (code TEXT PRIMARY KEY, minor_digits INTEGER NOT NULL);
    INSERT INTO currencies VALUES ('clp', 0), ('usd', 2), ('eur', 2);
    CREATE TABLE movements (id INTEGER PRIMARY KEY, amount_minor INTEGER, currency TEXT, counter_amount_minor INTEGER, counter_currency TEXT)`);
  const insMinor = mem.prepare(`INSERT INTO movements (amount_minor, currency, counter_amount_minor, counter_currency) VALUES (?, ?, ?, ?)`);
  const ins = {
    run: (amount: number, currency: string, counterAmount: number | null, counterCurrency: string | null) =>
      insMinor.run(toMinorIn(amount, currency), currency, counterAmount == null ? null : toMinorIn(counterAmount, counterCurrency!), counterCurrency),
  };
  const rows = [clpToUsd, row({ amount: 5, currency: "usd" }), row({ amount: 4_000, currency: "usd", counter_amount: 4_000, counter_currency: "clp" }), eurOnly, row({ amount: 12, currency: "clp" })];
  for (const r of rows) ins.run(r.amount, r.currency, r.counter_amount, r.counter_currency);

  it("agree with the TypeScript readers on every row shape", () => {
    const out = mem.prepare(`SELECT ${MOVEMENT_CLP_LEG_SQL} AS clp, ${MOVEMENT_USD_LEG_SQL} AS usd FROM movements ORDER BY id`).all() as {
      clp: number;
      usd: number | null;
    }[];
    expect(out).toEqual(rows.map((r) => ({ clp: movementClpLegOrZero(r), usd: movementUsdLeg(r) })));
  });
});
