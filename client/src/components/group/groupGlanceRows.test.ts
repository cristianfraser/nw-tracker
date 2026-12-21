import { describe, expect, it } from "vitest";
import { moneyRoundsToZero, openByDefault, rowKey } from "./groupGlanceRows";

const group = { kind: "group" } as const;
const account = { kind: "account" } as const;
const liquidated = { kind: "liquidated" } as const;
const others = { kind: "others" } as const;

describe("openByDefault", () => {
  it("opens a held group of groups, the ones it has liquidated included", () => {
    expect(openByDefault({ held: true, members: [group, group] })).toBe(true);
    expect(openByDefault({ held: true, members: [group, { ...liquidated, members: [group, group] }] })).toBe(true);
  });

  it("keeps closed a group holding accounts, folded or not, and a sold-out one", () => {
    expect(openByDefault({ held: true, members: [group, account] })).toBe(false);
    expect(openByDefault({ held: true, members: [group, { ...liquidated, members: [account, account] }] })).toBe(false);
    expect(openByDefault({ held: false, members: [group, group] })).toBe(false);
    expect(openByDefault({ held: true, members: [] })).toBe(false);
  });

  it("counts the others row's members as listed, and starts the others row itself closed", () => {
    expect(openByDefault({ held: true, members: [group, { ...others, members: [group, group] }] })).toBe(true);
    expect(openByDefault({ held: true, members: [group, { ...others, members: [account] }] })).toBe(false);
    expect(openByDefault({ kind: "others", held: true, members: [group, group] })).toBe(false);
  });
});

describe("rowKey", () => {
  it("tells a group from the liquidated row of the same group", () => {
    expect(rowKey({ kind: "group", slug: "acciones", account_id: null })).toBe("g:acciones");
    expect(rowKey({ kind: "liquidated", slug: "acciones", account_id: null })).toBe("l:acciones");
    expect(rowKey({ kind: "others", slug: "acciones", account_id: null })).toBe("o:acciones");
    expect(rowKey({ kind: "account", slug: null, account_id: 7 })).toBe("a:7");
  });
});

describe("moneyRoundsToZero", () => {
  it("reads a sold position's day as a move only on the day of the sale", () => {
    expect(moneyRoundsToZero({ value: -343203.8, currency: "clp" })).toBe(false);
    expect(moneyRoundsToZero({ value: 0, currency: "clp" })).toBe(true);
    expect(moneyRoundsToZero(null)).toBe(true);
  });

  it("counts a figure under half a coin of its currency as zero", () => {
    expect(moneyRoundsToZero({ value: 0.4, currency: "clp" })).toBe(true);
    expect(moneyRoundsToZero({ value: 0.4, currency: "usd" })).toBe(false);
    expect(moneyRoundsToZero({ value: -0.004, currency: "usd" })).toBe(true);
  });
});
