import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { bankMerchantForBranchMap, learnedBranchMerchant, receiptCardLineRawLinePrefix, relearnGroceryBranches, resolveBranchMerchant } from "./groceryBranchLearning.js";
import { rolledBack } from "./ingestReceiver.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/** Learning reads any card a receipt names, so a synthetic chain and card stand in for the Lider ones. */
const CHAIN = "vitest-chain";

describe("the bank's name of a store", () => {
  let card = 0;
  let seq = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: "7098", key: "vitest-branch-learning" });
  });
  afterAll(() => deleteTempCardMaster(card));

  function receipt(branch: string, day: string, clp: number): void {
    const number = `vitest-branch-${(seq += 1)}`;
    db.prepare(
      `INSERT INTO grocery_receipts
         (receipt_key, source, source_key, receipt_number, store_chain, branch, city, purchased_at, total_clp, payments_json, card_paid_clp, card_line_status, card_line_account_id)
       VALUES (?, 'email', ?, ?, ?, ?, 'VITEST - SANTIAGO', ?, ?, '[]', ?, 'pending_branch', ?)`
    ).run(`${CHAIN}|${number}|${day}`, `<${number}@vitest>`, number, CHAIN, branch, `${day} 19:02:11`, clp, clp, card);
  }

  function statement(kind: "statement_pdf" | "listing_open"): number {
    const source = kind === "statement_pdf" ? "vitest-branch.pdf" : "import:web-paste|open|2037-01|clp";
    const on = db.prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND source_pdf = ?`).get(card, source) as { id: number } | undefined;
    return on?.id ?? Number(
      db
        .prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency) VALUES (?, 'santander', ?, '26/01/2037', '7098', 'compact', 'clp')`)
        .run(card, source).lastInsertRowid
    );
  }

  function line(merchant: string, day: string, clp: number, opts: { raw?: string; kind?: "statement_pdf" | "listing_open" } = {}): void {
    const key = `vitest-branch|${(seq += 1)}`;
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount_minor, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
       VALUES (?, ?, ?, ?, 'clp', 0, ?, ?, ?)`
    ).run(statement(opts.kind ?? "statement_pdf"), day.split("-").reverse().join("/"), merchant, clp, key, key, opts.raw ?? "vitest");
  }

  /** What is learned of «VITEST SUC» once every step is taken, learning after each. */
  function learned(...steps: (() => void)[]): string | null {
    return rolledBack(() => {
      for (const step of steps) {
        step();
        relearnGroceryBranches(CHAIN, {});
      }
      return learnedBranchMerchant(CHAIN, "VITEST SUC")?.merchant ?? null;
    });
  }
  /** The same documents one way and the other. */
  function bothWays(...steps: (() => void)[]): string | null {
    const end = learned(...steps);
    expect(learned(...[...steps].reverse())).toBe(end);
    return end;
  }

  const DAY = "2037-01-06";
  const theReceipt = () => receipt("VITEST SUC", DAY, 64_170);
  const itsLine = () => line("VITEST HIPER, SANTIAGO (T)", DAY, 64_170);

  it("the raw-line prefix and the merchant normalisation match the Lider conventions", () => {
    expect(receiptCardLineRawLinePrefix("lider")).toBe("lider-boleta");
    expect(bankMerchantForBranchMap("HIPER FICTICIO., SANTIAGO (T)")).toBe("HIPER FICTICIO., SANTIAGO");
  });

  it("is what the bank's line of a receipt's day and pesos prints, whichever came first", () => {
    expect(bothWays(theReceipt, itsLine)).toBe("VITEST HIPER, SANTIAGO");
    expect(bothWays(theReceipt, () => line("VITEST OTHER DAY", "2037-01-05", 64_170), () => line("VITEST OTHER AMOUNT", DAY, 64_171))).toBeNull();
  });

  it("is not told by a line written from a receipt", () => {
    expect(bothWays(theReceipt, () => line("VITEST HIPER, SANTIAGO", DAY, 64_170, { raw: `${CHAIN}-boleta|1|${DAY}|64170` }))).toBeNull();
  });

  it("is not told by a receipt two lines, or two receipts one line, could be", () => {
    expect(bothWays(theReceipt, itsLine, () => line("VITEST CAFE", DAY, 64_170))).toBeNull();
    // The bank may list it days later: the line of its own day could be another purchase.
    expect(bothWays(theReceipt, itsLine, () => line("VITEST CAFE", "2037-01-08", 64_170))).toBeNull();
    expect(bothWays(theReceipt, itsLine, () => receipt("VITEST OTRA SUC", DAY, 64_170))).toBeNull();
  });

  it("is the statement's wording over a listing's, and none when receipts disagree", () => {
    const another = () => receipt("VITEST SUC", "2037-01-12", 5_010);
    expect(bothWays(theReceipt, () => line("VITEST COMERCIAL LTDA", DAY, 64_170, { kind: "listing_open" }), another, () => line("VITEST HIPER, SANTIAGO (T)", "2037-01-12", 5_010))).toBe("VITEST HIPER, SANTIAGO");
    expect(bothWays(theReceipt, itsLine, another, () => line("VITEST FARMACIA", "2037-01-12", 5_010))).toBeNull();
  });

  it("goes with the line that told it, when the bank takes that back", () => {
    const voided = () => void db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`).run(card);
    expect(learned(theReceipt, itsLine, voided)).toBeNull();
    expect(learned(itsLine, voided, theReceipt)).toBeNull();
  });

  it("the registry's name stands, and one that disagrees with it is an error", () => {
    rolledBack(() => {
      theReceipt();
      itsLine();
      relearnGroceryBranches(CHAIN, { "VITEST SUC": "VITEST DECLARED" });
      expect(learnedBranchMerchant(CHAIN, "VITEST SUC")).toBeNull();
      relearnGroceryBranches(CHAIN, {});
      expect(resolveBranchMerchant(CHAIN, "VITEST SUC", {})).toBe("VITEST HIPER, SANTIAGO");
      expect(resolveBranchMerchant(CHAIN, "VITEST SUC", { "VITEST SUC": "VITEST HIPER, SANTIAGO" })).toBe("VITEST HIPER, SANTIAGO");
      expect(() => resolveBranchMerchant(CHAIN, "VITEST SUC", { "VITEST SUC": "SOMETHING ELSE" })).toThrow(/maps to «SOMETHING ELSE»/);
    });
  });
});
