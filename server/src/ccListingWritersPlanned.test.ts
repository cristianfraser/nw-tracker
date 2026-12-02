/**
 * Every `insertLines` writer goes through the listing line planner (docs/listing-restate-plan.md
 * wave 2): a hand paste, a planting source (a receipt's charge) and an annulment undone by hand. A
 * re-listed or reworded row restates its line (a bank's listing) or is held by it (a planting
 * source); a repeat writes nothing; three identical rows are three lines. Synthetic card,
 * merchants and amounts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { insertLines } from "./cards/lineWrites.js";
import { markAnnulledPurchaseManually, undoManualAnnulledPurchase } from "./ccAnnulledPurchaseManual.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

const DAY = chileCalendarAddDays(chileCalendarTodayYmd(), -2);
const row = (merchant: string, amount: number, raw = merchant): CcListingLine => ({ transaction_date: DAY, merchant, currency: "clp", amount, raw_line: raw });

let cardId = 0;
const lines = () =>
  db
    .prepare(`SELECT l.id, l.merchant, l.amount, l.flow_id, l.raw_line FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.id`)
    .all(cardId) as { id: number; merchant: string; amount: number; flow_id: number; raw_line: string }[];

beforeEach(() => {
  cardId = createTempCardMaster({ issuer: "santander", last4: "8862", key: "vitest-listing-writers" });
});
afterEach(() => {
  db.prepare(`DELETE FROM import_batches WHERE raw_text LIKE ?`).run(`%"account_id":${cardId},%`);
  db.prepare(`DELETE FROM flows WHERE from_account_id = ? OR to_account_id = ?`).run(cardId, cardId);
  deleteTempCardMaster(cardId);
});

describe("a hand paste through the planner", () => {
  const paste = (rows: CcListingLine[]) => insertLines(cardId, { lines: rows, errors: [] }, "cc_web_paste", { paste: true });

  it("the fuller wording restates the cut line in place; a repeat writes nothing", () => {
    paste([row("VITESTWRITERS A", 4_200)]);
    const [cut] = lines();
    const r = paste([row("VITESTWRITERS ALAMEDA 1234", 4_200)]);
    expect(r.inserted).toBe(0);
    expect(r.listing_plan?.restated).toEqual([expect.objectContaining({ line_id: cut!.id, rule: "reworded" })]);
    expect(lines()).toEqual([expect.objectContaining({ id: cut!.id, flow_id: cut!.flow_id, merchant: "VITESTWRITERS ALAMEDA 1234" })]);
    expect(paste([row("VITESTWRITERS ALAMEDA 1234", 4_200)]).inserted).toBe(0);
    expect(lines()).toHaveLength(1);
  });

  it("a cut row over a line holding the full name restates nothing (the next feed would flip it back)", () => {
    paste([row("VITESTWRITERS ALAMEDA 1234", 4_300)]);
    const [full] = lines();
    const r = paste([row("VITESTWRITERS A", 4_300)]);
    expect(r.inserted).toBe(0);
    expect(r.listing_plan?.skipped).toEqual([expect.objectContaining({ reason: "paste_cut_of_fuller", line_id: full!.id })]);
    expect(lines()).toEqual([full]);
  });

  it("three identical rows are three lines, and the same three again are still three", () => {
    const three = [row("VITEST TRIPLE", 1_500), row("VITEST TRIPLE", 1_500), row("VITEST TRIPLE", 1_500)];
    expect(paste(three).inserted).toBe(3);
    expect(paste(three).inserted).toBe(0);
    expect(lines()).toHaveLength(3);
  });
});

describe("a planting source (a receipt's charge) through the planner", () => {
  const plant = (rows: CcListingLine[]) => insertLines(cardId, { lines: rows, errors: [] }, "cc_lender_receipt");

  it("a receipt over the bank's reworded line is held by it: nothing written, the bank's wording kept", () => {
    insertLines(cardId, { lines: [row("TOKU *VITEST HIPOTECAR,SANTIAGO", 753_000, "bank row")], errors: [] }, "cc_santander_fetch");
    const [bank] = lines();
    const r = plant([row("TOKU *VITEST HIPOTE", 753_000, "receipt")]);
    expect(r.inserted).toBe(0);
    expect(r.listing_plan?.skipped).toEqual([expect.objectContaining({ reason: "held_by_line", line_id: bank!.id })]);
    expect(lines()).toEqual([bank]);
  });

  it("a repeat writes nothing; three identical rows are three lines", () => {
    expect(plant([row("VITEST RECEIPT", 2_000), row("VITEST RECEIPT", 2_000), row("VITEST RECEIPT", 2_000)]).inserted).toBe(3);
    expect(plant([row("VITEST RECEIPT", 2_000)]).inserted).toBe(0);
    expect(lines()).toHaveLength(3);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM cc_planted_charge_lines WHERE account_id = ?`).get(cardId) as { n: number }).n).toBe(3);
  });
});

describe("an annulment undone by hand through the planner", () => {
  it("re-lists the purchase as its own line on the annulment's flow; its twin siblings stay as the bank wrote them", () => {
    insertLines(cardId, { lines: [row("VITEST UNDO TWIN", 3_100, "bank 1"), row("VITEST UNDO TWIN", 3_100, "bank 2")], errors: [] }, "cc_santander_fetch");
    const [first, second] = lines();
    const annulment = markAnnulledPurchaseManually(cardId, second!.id, chileCalendarTodayYmd());
    expect(lines()).toEqual([first]);
    undoManualAnnulledPurchase(cardId, annulment.id);
    const after = lines();
    expect(after).toHaveLength(2);
    // The sibling is held by its line (`held_by_line`), never restated: its bank text stays.
    expect(after[0]).toEqual(first);
    // The re-listed line stands on the annulment's flow.
    expect(after[1]!.flow_id).toBe(annulment.flow_id);
    expect(db.prepare(`SELECT 1 FROM cc_annulled_purchases WHERE id = ?`).get(annulment.id)).toBeUndefined();
  });
});
