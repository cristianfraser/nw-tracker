import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { StoreReceiptBacklogPayload } from "nw-tracker-contracts";
import { resolveAppMessagesByHand } from "./appMessages.js";
import { db } from "./db.js";
import { RECEIPT_WAITING_BOUND_DAYS, applyStoreReceiptBacklog, groceryReceiptConditionKey } from "./storeReceiptBacklog.js";

type Doc = StoreReceiptBacklogPayload["documents"][number];

const READ_AT = "2037-01-20T12:00:00.000Z";
const failed: Doc = { root: "generic", dir: "vitest-backlog-failed", state: "failed", since: "2037-01-19T10:00:00.000Z", error: "jumbo: purchase date is not a real date and time", last_outcome: null };
const waitingFresh: Doc = { root: "generic", dir: "vitest-backlog-fresh", state: "waiting", since: "2037-01-19T10:00:00.000Z", error: null, last_outcome: "awaiting_card_line" };
const waitingOld: Doc = { root: "lider_email", dir: "vitest-backlog-old", state: "waiting", since: "2037-01-01T10:00:00.000Z", error: null, last_outcome: "awaiting_card_line" };
const waitingUndated: Doc = { root: "generic", dir: "vitest-backlog-undated", state: "waiting", since: null, error: null, last_outcome: null };

function read(documents: Doc[], readAt = READ_AT) {
  return applyStoreReceiptBacklog({ read_at: readAt, documents });
}

function openCount(d: Doc): number {
  return (
    db
      .prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`)
      .get(groceryReceiptConditionKey(d)) as { n: number }
  ).n;
}

function cleanUp() {
  db.prepare(`DELETE FROM app_messages WHERE condition_key LIKE 'grocery-receipt:%vitest-backlog-%'`).run();
  db.prepare(`DELETE FROM store_receipt_backlog_findings WHERE document LIKE '%vitest-backlog-%'`).run();
}

type Facts = {
  failure_code: string | null;
  purchased_at: string | null;
  chain: string | null;
  paid_amount_minor: number | null;
  paid_currency: string | null;
  paid_with: string | null;
};

function factsOf(d: Doc): Facts | undefined {
  return db
    .prepare(
      `SELECT failure_code, purchased_at, chain, paid_amount_minor, paid_currency, paid_with
       FROM store_receipt_backlog_findings WHERE document = ?`
    )
    .get(groceryReceiptConditionKey(d).slice("grocery-receipt:".length)) as Facts | undefined;
}

describe("store.receipt_backlog", () => {
  beforeEach(cleanUp);
  afterAll(cleanUp);

  it("notifies a failed receipt at once and a waiting one only past the bound (or with no staging time)", () => {
    const d = read([failed, waitingFresh, waitingOld, waitingUndated]);
    expect(d.listed).toBe(4);
    expect(d.notified.sort()).toEqual([failed, waitingOld, waitingUndated].map(groceryReceiptConditionKey).sort());
    expect(openCount(waitingFresh)).toBe(0);
    expect(RECEIPT_WAITING_BOUND_DAYS).toBeLessThan(45);
  });

  it("notifies once per finding, and again only when the finding changes", () => {
    read([failed]);
    expect(read([failed]).notified).toEqual([]);
    expect(openCount(failed)).toBe(1);
    const changed = { ...failed, error: "jumbo: SUB TOTAL prints 4.590, items add up to 4.580" };
    expect(read([changed]).notified).toEqual([groceryReceiptConditionKey(failed)]);
  });

  it("a condition resolved by hand stays resolved while the finding stands", () => {
    read([failed]);
    resolveAppMessagesByHand(groceryReceiptConditionKey(failed));
    expect(read([failed]).notified).toEqual([]);
    expect(openCount(failed)).toBe(0);
  });

  it("a document no longer listed resolves its condition and forgets the finding", () => {
    read([failed, waitingOld]);
    const d = read([waitingOld]);
    expect(d.resolved).toEqual([groceryReceiptConditionKey(failed)]);
    expect(openCount(failed)).toBe(0);
    expect(openCount(waitingOld)).toBe(1);
    // Stuck again later: a new episode.
    expect(read([failed, waitingOld]).notified).toEqual([groceryReceiptConditionKey(failed)]);
  });

  it("keeps the failure code and the facts of a parsed waiting receipt, and updates them when they change", () => {
    const coded: Doc = { ...failed, failure_code: "impossible_date" };
    const parsedOld: Doc = { ...waitingOld, purchased_at: "2037-01-01 17:04:00", chain: "lider", paid_amount: 9000, paid_with: "card" };
    read([coded, parsedOld, waitingUndated]);
    expect(factsOf(coded)).toEqual({ failure_code: "impossible_date", purchased_at: null, chain: null, paid_amount_minor: null, paid_currency: null, paid_with: null });
    // Pesos are whole coins: the column holds the peso count.
    expect(factsOf(parsedOld)).toEqual({ failure_code: null, purchased_at: "2037-01-01 17:04:00", chain: "lider", paid_amount_minor: 9000, paid_currency: "clp", paid_with: "card" });
    expect(factsOf(waitingUndated)).toEqual({ failure_code: null, purchased_at: null, chain: null, paid_amount_minor: null, paid_currency: null, paid_with: null });

    // The same finding with other facts notifies nothing and rewrites the row.
    const reparsed: Doc = { ...parsedOld, purchased_at: null, paid_amount: 4500, paid_with: "other_card" };
    expect(read([coded, reparsed]).notified).toEqual([]);
    expect(factsOf(reparsed)).toMatchObject({ purchased_at: null, paid_amount_minor: 4500, paid_with: "other_card" });
    // A feeder that tells nothing (a record from before the code) clears them.
    read([{ ...coded, failure_code: null }, reparsed]);
    expect(factsOf(coded)?.failure_code).toBeNull();
  });

  it("keeps the card-line status the server answered, never a refusal's text", () => {
    const status = (d: Doc) =>
      (
        db.prepare(`SELECT last_movement_status FROM store_receipt_backlog_findings WHERE document = ?`).get(groceryReceiptConditionKey(d).slice("grocery-receipt:".length)) as
          | { last_movement_status: string | null }
          | undefined
      )?.last_movement_status;
    const pending: Doc = { ...waitingUndated, last_outcome: "pending_branch" };
    const refused: Doc = { ...waitingUndated, dir: "vitest-backlog-refused", last_outcome: "refused: the receipt names no branch" };
    read([waitingOld, pending, refused]);
    expect(status(waitingOld)).toBe("awaiting_card_line");
    expect(status(pending)).toBe("pending_branch");
    expect(status(refused)).toBeNull();
    // Not sent this run: the finding changes, and the status goes with it.
    read([{ ...waitingOld, last_outcome: null }]);
    expect(status(waitingOld)).toBeNull();
  });
});
