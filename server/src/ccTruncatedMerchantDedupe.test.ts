import { describe, expect, it } from "vitest";
import { isPendingAuthorizationOf } from "./ccTruncatedMerchantDedupe.js";

describe("isPendingAuthorizationOf", () => {
  it("matches a pending name with its settled one, terminal code added", () => {
    expect(isPendingAuthorizationOf("SUPERNORT F", "SUPERNORT F 5120")).toBe(true);
    expect(isPendingAuthorizationOf("ZORBA", "ZORBA 7204")).toBe(true);
    expect(isPendingAuthorizationOf("QLMS", "QLMS 4505")).toBe(true);
    expect(isPendingAuthorizationOf("NORVA METRO", "NORVA METRO 4018")).toBe(true);
    // The clearing name may carry extra words before the code.
    expect(isPendingAuthorizationOf("CABALLO PALACE", "CABALLO PALACE HOTEL 4760")).toBe(true);
  });

  it("is case- and whitespace-insensitive", () => {
    expect(isPendingAuthorizationOf("zorba", "ZORBA  7204")).toBe(true);
    expect(isPendingAuthorizationOf(" NORVA METRO ", "NORVA METRO 4018")).toBe(true);
  });

  it("does not match identical merchants", () => {
    // The feed's APPLE.COM/BILL pending rows restate with the SAME merchant a day later — that
    // pair is deliberately not ours (it self-resolves at the facturación).
    expect(isPendingAuthorizationOf("APPLE.COM/BILL", "APPLE.COM/BILL")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA 7204", "ZORBA 7204")).toBe(false);
  });

  it("requires the settled row to end in a spaced 4-digit terminal code", () => {
    expect(isPendingAuthorizationOf("ZORBA", "ZORBA")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA", "ZORBA 720")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA", "ZORBA 72045")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA", "ZORBA 7204 X")).toBe(false);
    // Glued code (bank's 25-char overflow) — that name was cut at 15 pending, i.e. rule 1.
    expect(isPendingAuthorizationOf("LA CAMPANILLA", "LA CAMPANILLA NORTENI5190")).toBe(false);
    // A short name that merely prefixes a longer merchant without a code is real spending.
    expect(isPendingAuthorizationOf("APPLE.COM", "APPLE.COM/BILL")).toBe(false);
    expect(isPendingAuthorizationOf("LEJANO", "LEJANO BEERGARDEN")).toBe(false);
  });

  it("requires the pending name to be the settled core or a whole-word prefix of it", () => {
    expect(isPendingAuthorizationOf("CABALLO PAL", "CABALLO PALACE HOTEL 4760")).toBe(false);
    expect(isPendingAuthorizationOf("ZORB", "ZORBA 7204")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA", "ZORBAX 7204")).toBe(false);
    expect(isPendingAuthorizationOf("QLMS", "QLMSA 4440")).toBe(false);
  });

  it("leaves names at or past the truncation width to the cut rule", () => {
    // Exactly 15 — the 15-character cut's domain (`merchantsSame`).
    expect(isPendingAuthorizationOf("FARMANORT EL PR", "FARMANORT EL PR 4582")).toBe(false);
    // Wider than the cut is never a pending rendering.
    expect(isPendingAuthorizationOf("CABALLO PALACE HOTEL", "CABALLO PALACE HOTEL 4760")).toBe(
      false
    );
  });

  it("tolerates blank merchants without matching", () => {
    expect(isPendingAuthorizationOf("", "ZORBA 7204")).toBe(false);
    expect(isPendingAuthorizationOf("ZORBA", "")).toBe(false);
  });
});
