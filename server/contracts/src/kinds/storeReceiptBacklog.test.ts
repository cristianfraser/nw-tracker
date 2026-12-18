import { describe, expect, it } from "vitest";
import { readCaseFile } from "../formats/caseFile.js";
import { GROCERY_RECEIPT_FAILURE_CODES, storeReceiptBacklogKind } from "./storeReceiptBacklog.js";

const read_at = "2036-05-10T12:00:00-04:00";
const failed = { root: "generic", dir: "2036-05-01-photo-abc", state: "failed", since: null, error: "no items parsed", last_outcome: null } as const;
const waiting = { root: "lider_email", dir: "2036-05-02-m1", state: "waiting", since: "2036-05-02T10:00:00-04:00", error: null, last_outcome: "awaiting_card_line" } as const;
const parse = (document: object) => storeReceiptBacklogKind.payload.safeParse({ read_at, documents: [document] });

describe("store.receipt_backlog facts", () => {
  it("lists the failure codes the Python parsers raise", () => {
    expect([...GROCERY_RECEIPT_FAILURE_CODES]).toEqual(readCaseFile<string[]>("groceryReceiptFailureCodes.json"));
  });

  it("still takes a payload from a feeder that sends none of the new fields", () => {
    expect(parse(failed).success).toBe(true);
    expect(parse(waiting).success).toBe(true);
  });

  it("takes a failure code, or null for a record written before the code", () => {
    expect(parse({ ...failed, failure_code: "impossible_date" }).success).toBe(true);
    expect(parse({ ...failed, failure_code: null }).success).toBe(true);
    expect(parse({ ...failed, failure_code: "bad_luck" }).success).toBe(false);
  });

  it("takes the facts of a parsed waiting receipt", () => {
    const facts = { purchased_at: "2036-05-01 17:04:00", chain: "lider", paid_amount: 9000, paid_with: "card" };
    expect(parse({ ...waiting, ...facts }).success).toBe(true);
    expect(parse({ ...waiting, ...facts, purchased_at: null }).success).toBe(true);
    expect(parse({ ...waiting, ...facts, paid_with: "card_1234" }).success).toBe(false);
    expect(parse({ ...waiting, ...facts, paid_amount: 90.5 }).success).toBe(false);
    expect(parse({ ...waiting, ...facts, purchased_at: "2036-05-71 17:04:00" }).success).toBe(false);
  });

  it("refuses facts on the wrong state or only some of them", () => {
    expect(parse({ ...waiting, failure_code: "other" }).success).toBe(false);
    expect(parse({ ...failed, chain: "lider", purchased_at: null, paid_amount: 1, paid_with: "cash" }).success).toBe(false);
    expect(parse({ ...waiting, chain: "lider" }).success).toBe(false);
  });
});
