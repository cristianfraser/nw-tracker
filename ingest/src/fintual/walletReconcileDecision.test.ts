import { describe, expect, it } from "vitest";
import { walletListNeeded } from "./walletReconcileDecision.js";

describe("walletListNeeded", () => {
  it("reads the list for a difference no list was compared for, and only then", () => {
    expect(walletListNeeded([])).toBe(false);
    expect(walletListNeeded([{ status: "ok", list_compared: true }])).toBe(false);
    expect(walletListNeeded([{ status: "mismatch", list_compared: true }])).toBe(false);
    expect(walletListNeeded([{ status: "ok", list_compared: true }, { status: "mismatch", list_compared: false }])).toBe(true);
  });
});
