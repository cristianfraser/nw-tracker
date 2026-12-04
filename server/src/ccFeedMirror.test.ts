/**
 * `classifyUnlistedLines` (pure): what a bucket line the listing no longer shows became. Restatement
 * (same amount under another name) is tested before re-settlement (same shop, another amount), and
 * only a row whose paired line arrived after the unlisted line counts for either.
 */
import { describe, expect, it } from "vitest";
import { classifyUnlistedLines, feedMirrorCurrencies } from "./ccFeedMirror.js";
import type { CcOpenBucketLine } from "./ccFeedCuotaPurchases.js";
import type { CcListingLine } from "./ccWebPasteParse.js";

const bucketLine = (id: number, ddmmyyyy: string, merchant: string, amount: number): CcOpenBucketLine => ({
  id,
  kind: null,
  transaction_date: ddmmyyyy,
  posting_date: null,
  merchant,
  currency: "clp",
  amount,
  installment_flag: 0,
  cuota_purchase_kind: null,
  source_pdf: "import:web-paste|open|2026-09|clp",
  bucket_currency: "clp",
  under_plan: 0,
  flow_id: null,
  planted_charge: 0,
});
const row = (date: string, merchant: string, amount: number): CcListingLine => ({
  transaction_date: date,
  merchant,
  currency: "clp",
  amount,
  raw_line: merchant,
});

/** Arrival order = line id order (the unit tests give the lines ids in the order they arrived). */
const byId = (a: CcOpenBucketLine, b: CcOpenBucketLine): boolean => a.id > b.id;
const order = (pairs: [CcListingLine, CcOpenBucketLine][]) => ({ listedAs: new Map(pairs), arrivedAfter: byId });

describe("classifyUnlistedLines", () => {
  // A receipt's line, the bank's acquirer row at the same amount, and an earlier purchase at the same shop.
  const earlierLine = bucketLine(5, "16/09/2026", "EXPRESS VITEST, SANTIAGO", 9_000);
  const planted = bucketLine(10, "19/09/2026", "EXPRESS VITEST, SANTIAGO", 17_000);
  const acquirerLine = bucketLine(12, "19/09/2026", "SUPERMERCADO PLAZA VITEST LTDA.", 17_000);
  const acquirer = row("2026-09-19", "SUPERMERCADO PLAZA VITEST LTDA.", 17_000);
  const earlier = row("2026-09-16", "EXPRESS VITEST, SANTIAGO", 9_000);

  it("the Lider case: a same-amount row under another name is a restatement even when the shop has an earlier row at another amount", () => {
    const [c] = classifyUnlistedLines([planted], [earlier, acquirer], order([[earlier, earlierLine], [acquirer, acquirerLine]]));
    expect(c).toMatchObject({ kind: "restatement", listedAs: acquirer });
  });

  it("a same-shop row at another amount whose line arrived before the unlisted one never makes a re-settlement", () => {
    const [c] = classifyUnlistedLines([planted], [earlier], order([[earlier, earlierLine]]));
    expect(c!.kind).toBe("dropped");
  });

  it("a same-shop row at another amount whose line arrived after is a re-settlement, which never carries", () => {
    const preAuth = bucketLine(11, "08/09/2026", "SUPERMERCADO VITEST", 10_000);
    const settled = row("2026-09-09", "SUPERMERCADO VITEST", 10_500);
    const [c] = classifyUnlistedLines([preAuth], [settled], order([[settled, bucketLine(13, "09/09/2026", "SUPERMERCADO VITEST", 10_500)]]));
    expect(c).toMatchObject({ kind: "re_settlement" });
    expect(c!.listedAs).toBeUndefined();
  });

  it("an unrelated same-amount row whose line predates the unlisted line is no restatement, and names no carry", () => {
    const voided = bucketLine(20, "10/09/2026", "VITEST VOIDED STORE", 71_000);
    const oldRow = row("2026-09-11", "OTRO NOMBRE SPA", 71_000);
    const [c] = classifyUnlistedLines([voided], [oldRow], order([[oldRow, bucketLine(3, "11/09/2026", "OTRO NOMBRE SPA", 71_000)]]));
    expect(c).toEqual({ line: voided, kind: "dropped" });
  });

  it("with a real restatement next to an older same-amount row, only the newer row is the restatement", () => {
    const voided = bucketLine(20, "10/09/2026", "VITEST VOIDED STORE", 71_000);
    const oldRow = row("2026-09-11", "OTRO NOMBRE SPA", 71_000);
    const newRow = row("2026-09-11", "NUEVO NOMBRE SPA", 71_000);
    const [c] = classifyUnlistedLines(
      [voided],
      [oldRow, newRow],
      order([[oldRow, bucketLine(3, "11/09/2026", "OTRO NOMBRE SPA", 71_000)], [newRow, bucketLine(25, "11/09/2026", "NUEVO NOMBRE SPA", 71_000)]])
    );
    expect(c).toMatchObject({ kind: "restatement", listedAs: newRow });
  });

  it("a row with no paired line is no candidate", () => {
    const [c] = classifyUnlistedLines([planted], [acquirer], order([]));
    expect(c!.kind).toBe("dropped");
  });
});

describe("feedMirrorCurrencies: a (card, currency) the feed did not read", () => {
  const close = { saldo_inicial: { clp: 100_000, usd: 0 } };

  it("is not proved when its slide stated no SALDO INICIAL and the bank reported no cupo for it: nothing is annulled there", () => {
    const proof = feedMirrorCurrencies({ stated: new Set(["clp"]), closeOnRecord: close, lines: [], bankUsed: { clp: 100_000 } });
    expect(proof).toEqual({ clp: "saldo_inicial" });
    expect(proof.usd).toBeUndefined();
  });

  it("is proved only by the bank's own zero cupo agreeing with the close", () => {
    const proof = feedMirrorCurrencies({ stated: new Set(["clp"]), closeOnRecord: close, lines: [], bankUsed: { clp: 100_000, usd: 0 } });
    expect(proof.usd).toBe("cupo_identity");
    const off = feedMirrorCurrencies({ stated: new Set(["clp"]), closeOnRecord: close, lines: [], bankUsed: { clp: 100_000, usd: 5 } });
    expect(off.usd).toBeUndefined();
  });
});
