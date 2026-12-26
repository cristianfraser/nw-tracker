import { describe, expect, it } from "vitest";
import { capitalReturnOffers, type OfferedCredit, type OfferedWithdrawal } from "./capitalReturnOffers.js";

const out = (over: Partial<OfferedWithdrawal> = {}): OfferedWithdrawal => ({
  movement_id: 1, amount_clp: 100, from: "1812-03-10", to: "1812-04-10", institution: "fund", unplaced: false, account_id: null, ...over,
});
const credit = (movement_id: number, over: Partial<OfferedCredit> = {}): OfferedCredit => ({
  movement_id, account_id: 7, occurred_on: "1812-03-20", amount_clp: 100, named: null, ...over,
});
const offers = (w: OfferedWithdrawal, credits: OfferedCredit[], refused: (a: number, b: number) => boolean = () => false) =>
  capitalReturnOffers([w], credits, refused).get(w.movement_id) ?? [];

describe("capitalReturnOffers", () => {
  it("offers every credit of the pesos inside the days, the nearest first", () => {
    const credits = [credit(12, { occurred_on: "1812-04-10" }), credit(11), credit(13, { occurred_on: "1812-04-11" }), credit(14, { occurred_on: "1812-03-09" }), credit(15, { amount_clp: 101 })];
    expect(offers(out(), credits)).toEqual([[11], [12]]);
  });

  it("offers parts of one account and day only", () => {
    const parts = [credit(21, { amount_clp: 60 }), credit(22, { amount_clp: 40 })];
    expect(offers(out(), parts)).toEqual([[21, 22]]);
    expect(offers(out(), [parts[0]!, credit(22, { amount_clp: 40, account_id: 8 })])).toEqual([]);
    expect(offers(out(), [parts[0]!, credit(22, { amount_clp: 40, occurred_on: "1812-03-21" })])).toEqual([]);
  });

  it("leaves out a credit that names another institution, unless the withdrawal's account is at none known", () => {
    const named = [credit(31, { named: "other" })];
    expect(offers(out(), named)).toEqual([]);
    expect(offers(out({ unplaced: true }), named)).toEqual([[31]]);
    expect(offers(out({ institution: "other" }), named)).toEqual([[31]]);
  });

  it("leaves out a refused credit, also as a part, and one on another account than the wire's", () => {
    const refused = (w: number, c: number) => w === 1 && c === 41;
    expect(offers(out(), [credit(41), credit(42)], refused)).toEqual([[42]]);
    expect(offers(out(), [credit(41, { amount_clp: 60 }), credit(42, { amount_clp: 40 })], refused)).toEqual([]);
    expect(offers(out({ account_id: 8 }), [credit(41)])).toEqual([]);
  });
});
