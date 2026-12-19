/**
 * The Lider receipt incident of 2026-12-01 end to end through the BCI listing (docs/history/listing-restate-plan.md
 * «Why», wave 2): a grocery receipt plants its card line under the branch's bank name; the site then
 * lists the charge under the acquirer's legal name, beside an earlier purchase at the same branch at
 * another amount. The purchase must stay the line the receipt wrote — its flow, its arrival — whether
 * the listing proves itself complete by the cupo identity (the planner restates the line in place) or
 * not (no merchant link, no proof: the row is written, reported, and the cupo gap folds the receipt's
 * line into it, the earlier arrival winning). Synthetic card, merchants and amounts.
 */
import { minorAmountSql } from "./moneySql.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import { insertLines } from "./cards/lineWrites.js";
import { judgeLatestBankCupoCapture } from "./ccBankCupoCheck.js";
import { flowArrival, recordCardLineFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { listAnnulledPurchases } from "./ccAnnulledPurchases.js";
import { applyListing, balanceRow, listing, listingCard, listingLine } from "./test/cardListingPayloads.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import { ccOwedByCurrency, owedStreamIn } from "./ccOwedByCurrency.js";

const restoreDerivedCardState = snapshotTables(["valuations", "cc_owed_anchors", "cc_billing_month_metrics"]);

const LAST4 = "9853";
const REF = "vitest-lider-receipt";
const AUG = 812_400;
const BRANCH = "EXPRESS VITEST, SANTIAGO";
const ACQUIRER = "SUPERMERCADO PLAZA VITEST LTDA.";
const EARLIER = 9_000;
const RECEIPT = 17_616;

let cardId = 0;
let seq = 0;

/** A BCI listing (no close) with the site's cupo utilizado; judged right after, as the nightly does. */
function bciListing(rows: ReturnType<typeof listingLine>[], used: number, observedAt: string) {
  const result = applyListing(
    listing([listingCard(LAST4, rows, null, "bci")], { status: "observed", observed_at: observedAt, rows: [balanceRow(LAST4, LAST4, "clp", 3_000_000, used, 3_000_000 - used, "bci")] }, observedAt),
    `${REF}-${++seq}.json`
  ).accounts[0]!;
  judgeLatestBankCupoCapture({ issuer: "bci" });
  return result;
}

const linesOf = (amount: number) =>
  db
    .prepare(`SELECT l.id, l.merchant, l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND ${minorAmountSql("l.amount_minor", "l.currency")} = ?`)
    .all(cardId, amount) as { id: number; merchant: string; flow_id: number }[];
const stamps = () => (db.prepare(`SELECT COUNT(*) AS n FROM flow_first_seen`).get() as { n: number }).n;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-20T15:00:00Z"));
  cardId = createTempCardMaster({ issuer: "bci", last4: LAST4, key: REF });
  // The August facturación on record: the close the identity reads its facturado from.
  db.prepare(
    `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency, monto_facturado_minor, next_period_from, next_period_to)
     VALUES (?, 'BCI', 'vitest lider 2026-08-25 clp.pdf', '25/08/2026', '26/07/2026', '25/08/2026', ?, 'compact', 'clp', ?, '26/08/2026', '25/09/2026')`
  ).run(cardId, LAST4, AUG);
});

afterEach(() => {
  vi.useRealTimers();
  db.prepare(`DELETE FROM cc_bank_cupo_captures WHERE source_file LIKE ?`).run(`${REF}%`);
  db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${cardId},%`);
  db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(cardId, cardId);
  deleteTempCardMaster(cardId);
  restoreDerivedCardState();
});

describe("the Lider receipt incident through the BCI listing", () => {
  for (const proved of [true, false]) {
    // 120: a stable difference the app does not model (the card's cuota rounding): the identity fails.
    const residual = proved ? 0 : 120;
    it(`the receipt's line stays the purchase (${proved ? "the cupo identity holds: restated in place" : "the identity does not hold: folded by the cupo gap"})`, () => {
      // The site lists an earlier purchase at the branch; the app writes it.
      const first = bciListing([listingLine("2026-09-16", BRANCH, EARLIER)], AUG + EARLIER + residual, "2026-09-19T12:00:00.000Z");
      expect(first.inserted).toBe(1);
      expect(first.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", holds: proved, fault: false })]);
      const [earlier] = linesOf(EARLIER);

      // The receipt plants its line under the branch's bank name, before the bank counts the purchase.
      const planted = insertLines(cardId, { lines: [{ transaction_date: "2026-09-19", merchant: BRANCH, currency: "clp", amount: RECEIPT, raw_line: "boleta|vitest" }], errors: [] }, "cc_lider_boleta");
      expect(planted.inserted).toBe(1);
      const [receipt] = linesOf(RECEIPT);
      recordCardLineFlowFirstSeen(receipt!.id, "2026-09-19");
      const arrival = flowArrival(receipt!.flow_id);
      expect(arrival.kind).toBe("stamped");
      expect(db.prepare(`SELECT source FROM cc_planted_charge_lines WHERE line_id = ?`).get(receipt!.id)).toEqual({ source: "cc_lider_boleta" });
      const stampsBefore = stamps();

      // The site lists it under the acquirer's legal name, beside the earlier branch purchase.
      const second = bciListing(
        [listingLine("2026-09-16", BRANCH, EARLIER), listingLine("2026-09-19", ACQUIRER, RECEIPT)],
        AUG + EARLIER + RECEIPT + residual,
        "2026-09-20T12:00:00.000Z"
      );
      // The earlier purchase is its own row's line, untouched.
      expect(linesOf(EARLIER)).toEqual([earlier]);
      // One line of the receipt's amount, under the bank's wording, with the receipt's arrival.
      const kept = linesOf(RECEIPT);
      expect(kept.map((l) => l.merchant)).toEqual([ACQUIRER]);
      expect(flowArrival(kept[0]!.flow_id)).toEqual(arrival);
      expect(listAnnulledPurchases(cardId)).toEqual([]);
      if (proved) {
        // The planner's cross-name pass (a proved currency): the receipt's line, its id and flow kept; no new arrival.
        expect(kept[0]).toEqual({ ...receipt, merchant: ACQUIRER });
        expect(second.inserted).toBe(0);
        expect(stamps()).toBe(stampsBefore);
        expect(second.listing_plan?.restated).toEqual([expect.objectContaining({ line_id: receipt!.id, rule: "restatement" })]);
        expect(second.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", holds: true, diff_after: 0, fault: false })]);
        expect(second.cupo_gap).toEqual([]);
      } else {
        // No merchant link, no proof: the row is written beside the receipt's line and reported; the
        // cupo gap (the bank's figure moved by exactly that line since it last agreed) folds the
        // receipt's line into the bank's, the earlier arrival winning.
        expect(second.inserted).toBe(1);
        expect(second.listing_plan?.unproved_same_amount).toEqual([{ row_key: expect.any(String), line_ids: [receipt!.id] }]);
        expect(second.cupo_gap).toEqual([expect.objectContaining({ currency: "clp", delta: RECEIPT, candidates: 1, outcome: "restatement_folded" })]);
        expect(second.cupo_identity).toEqual([expect.objectContaining({ holds: false })]);
      }
      // The next listing is the same list: nothing changes.
      const again = bciListing(
        [listingLine("2026-09-16", BRANCH, EARLIER), listingLine("2026-09-19", ACQUIRER, RECEIPT)],
        AUG + EARLIER + RECEIPT + residual,
        "2026-09-20T13:00:00.000Z"
      );
      expect(again.inserted).toBe(0);
      expect(linesOf(RECEIPT)).toEqual(kept);
    });
  }

  describe("the site listing one purchase under two names", () => {
    // The first listing shows the purchase under the acquirer's name; the app writes it.
    const firstListing = () => {
      const first = bciListing([listingLine("2026-09-19", ACQUIRER, RECEIPT)], AUG + RECEIPT, "2026-09-19T12:00:00.000Z");
      expect(first.inserted).toBe(1);
      return linesOf(RECEIPT);
    };
    const bothNames = [listingLine("2026-09-19", ACQUIRER, RECEIPT), listingLine("2026-09-19", BRANCH, RECEIPT)];

    it("the bank's cupo counting it once: the second name is a listed-twice skip and the listing proves itself", () => {
      const before = firstListing();
      const second = bciListing(bothNames, AUG + RECEIPT, "2026-09-20T12:00:00.000Z");
      expect(second.inserted).toBe(0);
      expect(second.listing_plan?.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ reason: "listed_twice", line_id: null })]));
      expect(second.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", holds: true, diff_after: 0, fault: false })]);
      expect(linesOf(RECEIPT)).toEqual(before);
      expect(listAnnulledPurchases(cardId)).toEqual([]);
      // Listed the same way again, nothing changes.
      expect(bciListing(bothNames, AUG + RECEIPT, "2026-09-20T13:00:00.000Z").inserted).toBe(0);
      expect(linesOf(RECEIPT)).toEqual(before);
    });

    it("the bank's cupo counting both: a second purchase, written", () => {
      firstListing();
      const second = bciListing(bothNames, AUG + 2 * RECEIPT, "2026-09-20T12:00:00.000Z");
      expect(second.inserted).toBe(1);
      expect(second.listing_plan?.skipped ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ reason: "listed_twice" })]));
      expect(second.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", holds: true, fault: false })]);
      expect(linesOf(RECEIPT).map((l) => l.merchant).sort()).toEqual([ACQUIRER, BRANCH].sort());
    });
  });

  it("a receipt over the bank's line already on file writes nothing and keeps the bank's wording", () => {
    bciListing([listingLine("2026-09-19", BRANCH, RECEIPT)], AUG + RECEIPT, "2026-09-19T12:00:00.000Z");
    const [bank] = linesOf(RECEIPT);
    const r = insertLines(cardId, { lines: [{ transaction_date: "2026-09-19", merchant: "EXPRESS VITEST", currency: "clp", amount: RECEIPT, raw_line: "boleta|vitest" }], errors: [] }, "cc_lider_boleta");
    expect(r.inserted).toBe(0);
    expect(r.listing_plan?.skipped).toEqual([expect.objectContaining({ reason: "held_by_line", line_id: bank!.id })]);
    expect(linesOf(RECEIPT)).toEqual([bank]);
  });

  it("the cupo identity counts the rows as the app will: a plan's cuota the site re-lists at its purchase day is the plan's remainder, not a second charge", () => {
    createManualCcInstallmentPurchase(cardId, { purchase_date: "2026-07-10", total_amount: 120_000, cuotas_totales: 4, merchant: "VITEST TIENDA CUOTAS", currency: "clp" });
    const stream = owedStreamIn(ccOwedByCurrency(cardId, "2026-09-19"), "clp");
    expect(stream.installment_remainder).toBeGreaterThan(0);
    const base = stream.facturado + stream.installment_remainder;
    const rows = [listingLine("2026-09-16", BRANCH, EARLIER), listingLine("2026-07-10", "VITEST TIENDA CUOTAS", 30_000)];
    // A genuine extra charge in the bank's figure (here: the re-listed cuota counted again): the identity does not hold.
    const off = bciListing(rows, base + EARLIER + 30_000, "2026-09-19T11:00:00.000Z");
    expect(off.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", listed: EARLIER, holds: false })]);
    expect(off.mirror).toBeNull();
    // The bank's figure as the app counts it: the identity holds, the re-listed cuota is the plan's purchase.
    const held = bciListing(rows, base + EARLIER, "2026-09-19T12:00:00.000Z");
    expect(held.listing_plan?.skipped).toEqual([expect.objectContaining({ reason: "plan_on_file" })]);
    expect(held.cupo_identity).toEqual([expect.objectContaining({ currency: "clp", listed: EARLIER, holds: true, diff_after: 0, fault: false })]);
    expect(held.mirror).toEqual(expect.objectContaining({ currencies: ["clp"], removed: [], annulled: [] }));
    expect(linesOf(EARLIER)).toHaveLength(1);
    expect(linesOf(30_000)).toEqual([]);
  });

  it("a receipt's line the site does not list yet, inside the planted-charge window, is no dropped purchase", () => {
    bciListing([listingLine("2026-09-16", BRANCH, EARLIER)], AUG + EARLIER, "2026-09-19T12:00:00.000Z");
    insertLines(cardId, { lines: [{ transaction_date: "2026-09-19", merchant: BRANCH, currency: "clp", amount: RECEIPT, raw_line: "boleta|vitest" }], errors: [] }, "cc_lider_boleta");
    const [receipt] = linesOf(RECEIPT);
    // The site neither lists nor counts it yet: the identity holds and the mirror runs.
    const early = bciListing([listingLine("2026-09-16", BRANCH, EARLIER)], AUG + EARLIER, "2026-09-19T13:00:00.000Z");
    expect(early.cupo_identity).toEqual([expect.objectContaining({ holds: true })]);
    expect(early.mirror).toEqual(expect.objectContaining({ removed: [], annulled: [] }));
    expect(linesOf(RECEIPT)).toEqual([receipt]);
    expect(listAnnulledPurchases(cardId)).toEqual([]);
    // Listed the next day under the acquirer's name: the receipt's line, restated.
    bciListing([listingLine("2026-09-16", BRANCH, EARLIER), listingLine("2026-09-19", ACQUIRER, RECEIPT)], AUG + EARLIER + RECEIPT, "2026-09-20T12:00:00.000Z");
    expect(linesOf(RECEIPT)).toEqual([{ ...receipt, merchant: ACQUIRER }]);
  });
});
