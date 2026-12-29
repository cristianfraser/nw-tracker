import { describe, expect, it } from "vitest";
import { walletListNeeded, walletListUse } from "./walletReconcileDecision.js";

describe("walletListNeeded", () => {
  it("reads the list for a difference no list was compared for, and only then", () => {
    expect(walletListNeeded([])).toBe(false);
    expect(walletListNeeded([{ status: "ok", list_compared: true }])).toBe(false);
    expect(walletListNeeded([{ status: "mismatch", list_compared: true }])).toBe(false);
    expect(walletListNeeded([{ status: "ok", list_compared: true }, { status: "mismatch", list_compared: false }])).toBe(true);
  });
});

describe("walletListUse", () => {
  const agrees = { verdicts: [{ status: "ok" as const, list_compared: true }], force: false, stored: false, tradesWanted: false };
  it("reads the list for a waiting trade mail without comparing it, and not at all when nothing asks", () => {
    expect(walletListUse(agrees)).toEqual({ read: false, compare: false });
    expect(walletListUse({ ...agrees, tradesWanted: true })).toEqual({ read: true, compare: false });
    expect(walletListUse({ ...agrees, stored: true })).toEqual({ read: true, compare: false });
    expect(walletListUse({ ...agrees, force: true })).toEqual({ read: true, compare: true });
    expect(walletListUse({ ...agrees, verdicts: [{ status: "mismatch", list_compared: false }] })).toEqual({ read: true, compare: true });
  });
});
