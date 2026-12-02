import { describe, expect, it } from "vitest";
import { isPendingAuthorizationOf } from "./ccTruncatedMerchantDedupe.js";

describe("isPendingAuthorizationOf", () => {
  it("matches the six pending → settled pairs found on 2026-09-05", () => {
    expect(isPendingAuthorizationOf("SUPERCOOP F", "SUPERCOOP F 5067")).toBe(true);
    expect(isPendingAuthorizationOf("CHANA", "CHANA 7142")).toBe(true);
    expect(isPendingAuthorizationOf("TRGS", "TRGS 4551")).toBe(true);
    expect(isPendingAuthorizationOf("EMOVA SUBTE", "EMOVA SUBTE 4042")).toBe(true);
    // The clearing name may carry extra words before the code.
    expect(isPendingAuthorizationOf("BISONTE PALACE", "BISONTE PALACE HOTEL 4995")).toBe(true);
  });

  it("is case- and whitespace-insensitive", () => {
    expect(isPendingAuthorizationOf("chana", "CHANA  7142")).toBe(true);
    expect(isPendingAuthorizationOf(" EMOVA SUBTE ", "EMOVA SUBTE 4042")).toBe(true);
  });

  it("does not match identical merchants", () => {
    // The feed's APPLE.COM/BILL pending rows restate with the SAME merchant a day later — that
    // pair is deliberately not ours (it self-resolves at the facturación).
    expect(isPendingAuthorizationOf("APPLE.COM/BILL", "APPLE.COM/BILL")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA 7142", "CHANA 7142")).toBe(false);
  });

  it("requires the settled row to end in a spaced 4-digit terminal code", () => {
    expect(isPendingAuthorizationOf("CHANA", "CHANA")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA", "CHANA 714")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA", "CHANA 71425")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA", "CHANA 7142 X")).toBe(false);
    // Glued code (bank's 25-char overflow) — that name was cut at 15 pending, i.e. rule 1.
    expect(isPendingAuthorizationOf("LA GUITARRITA", "LA GUITARRITA CABALLI5080")).toBe(false);
    // A short name that merely prefixes a longer merchant without a code is real spending.
    expect(isPendingAuthorizationOf("APPLE.COM", "APPLE.COM/BILL")).toBe(false);
    expect(isPendingAuthorizationOf("OCULTO", "OCULTO BEERGARDEN")).toBe(false);
  });

  it("requires the pending name to be the settled core or a whole-word prefix of it", () => {
    expect(isPendingAuthorizationOf("BISONTE PAL", "BISONTE PALACE HOTEL 4995")).toBe(false);
    expect(isPendingAuthorizationOf("CHAN", "CHANA 7142")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA", "CHANAX 7142")).toBe(false);
    expect(isPendingAuthorizationOf("TRGS", "TRGSA 4551")).toBe(false);
  });

  it("leaves names at or past the truncation width to the cut rule", () => {
    // Exactly 15 — the 15-character cut's domain (`merchantsSame`).
    expect(isPendingAuthorizationOf("FARMACITY LA PL", "FARMACITY LA PL 4584")).toBe(false);
    // Wider than the cut is never a pending rendering.
    expect(isPendingAuthorizationOf("BISONTE PALACE HOTEL", "BISONTE PALACE HOTEL 4995")).toBe(
      false
    );
  });

  it("tolerates blank merchants without matching", () => {
    expect(isPendingAuthorizationOf("", "CHANA 7142")).toBe(false);
    expect(isPendingAuthorizationOf("CHANA", "")).toBe(false);
  });
});
