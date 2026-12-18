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
});
