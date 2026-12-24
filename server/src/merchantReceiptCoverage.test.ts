import { afterAll, describe, expect, it } from "vitest";
import type { MerchantPurchaseDocument } from "nw-tracker-contracts";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
import { db } from "./db.js";
import { APP_STORE_MERCHANT } from "./merchantExpenseNotes.js";
import { applyMerchantPurchaseDocument } from "./merchantPurchaseDocumentApply.js";
import { receiptCoverage } from "./merchantReceiptCoverage.js";
import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * Receipts no statement on file can bill, through the real receipt apply and the real statement
 * import: a test-owned card (·7391) with synthetic dollar statements, and receipts under this
 * file's own source refs. The settle rewrites the whole table, so the table is put back after.
 */
const CARD = "7391";
const UNKNOWN_CARD = "7392";
const REF = (n: number) => `<vitest-coverage-${n}@appstore>`;
const restoreCoverage = snapshotTables(["merchant_receipt_coverage"]);

const receipt = (issuedOn: string, cardLast4: string | null): MerchantPurchaseDocument => ({
  type: "receipt",
  issued_on: issuedOn,
  order_id: null,
  card_last4: cardLast4,
  total: { amount: 4990, currency: "clp" },
  items: [{ app: "Example Notes", product: null, amount: 4990, renews: false, period: null, icon_url: null }],
});

/** One dollar statement of the card closing the 22nd of `ym`, its period printed, with one line on the 5th. */
function statement(ym: string): ParsedRecord[] {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const mm = String(m).padStart(2, "0");
  const document = `vitest-coverage ${ym}-22 estado de cuenta tarjeta usd.pdf`;
  return [
    {
      card_group: "INTL",
      source_pdf: document,
      statement_date: `22/${mm}/${y}`,
      period_from: `23/${String(m - 1).padStart(2, "0")}/${y}`,
      period_to: `22/${mm}/${y}`,
      transaction_date: `05/${mm}/${y}`,
      merchant: "SYNTHETIC SHOP",
      amount_usd: "5,00",
      installment_flag: "false",
      dedupe_key: `vitest-coverage-${ym}`,
      row_id: `vitest-coverage-${ym}-r0`,
      currency: "usd",
      parser_layout: "international_usd",
    },
  ];
}

const stored = (n: number) =>
  db
    .prepare(
      `SELECT c.state, c.reason, c.covered_from FROM merchant_receipts r JOIN merchant_document_sources s ON s.id = r.source_id
       LEFT JOIN merchant_receipt_coverage c ON c.receipt_id = r.id WHERE s.source_ref = ?`
    )
    .get(REF(n)) as { state: string | null; reason: string | null; covered_from: string | null };

describe("a receipt no card statement on file can bill", () => {
  let accountId = 0;
  afterAll(() => {
    db.prepare(`DELETE FROM merchant_document_sources WHERE source_ref LIKE '<vitest-coverage-%'`).run();
    if (accountId) deleteTempCardMaster(accountId);
    restoreCoverage();
  });

  it("judges by the last day the charge can be dated against the first day the statements reach back to", () => {
    const card = { accountId: 1, coverFrom: "2037-05-23" };
    // The charge may be dated up to five days after the receipt.
    expect(receiptCoverage("2037-05-17", card)).toEqual({ reason: "before_first_statement", covered_from: "2037-05-23" });
    expect(receiptCoverage("2037-05-18", card)).toBeNull();
    expect(receiptCoverage("2037-05-17", { accountId: null, coverFrom: null })).toEqual({ reason: "card_not_on_file", covered_from: null });
    // A card with no statement yet (or an unreadable day) is not judged: the receipt waits.
    expect(receiptCoverage("2037-05-17", { accountId: 1, coverFrom: null })).toBeNull();
  });

  it("is final while it stands, waits again once a statement covers it, and never judges a receipt that names no card", () => {
    accountId = createTempCardMaster({ issuer: "santander", last4: CARD, key: "vitest-coverage" });
    importStatementDocuments(accountId, parsedStatements(statement("2037-06")));

    // Before the June statement's period (from 23 May), inside it, on a card not on file, and naming no card.
    const early = applyMerchantPurchaseDocument({ merchant: APP_STORE_MERCHANT, documents: [receipt("2037-05-10", CARD)] }, REF(1), { today: "2038-01-01" });
    const inside = applyMerchantPurchaseDocument({ merchant: APP_STORE_MERCHANT, documents: [receipt("2037-06-01", CARD)] }, REF(2), { today: "2038-01-01" });
    const unknown = applyMerchantPurchaseDocument({ merchant: APP_STORE_MERCHANT, documents: [receipt("2037-06-01", UNKNOWN_CARD)] }, REF(3), { today: "2038-01-01" });
    const unnamed = applyMerchantPurchaseDocument({ merchant: APP_STORE_MERCHANT, documents: [receipt("2037-05-10", null)] }, REF(4), { today: "2038-01-01" });
    expect(early.receipt_coverage).toEqual(["before_first_statement"]);
    expect(inside.receipt_coverage).toEqual([null]);
    expect(unknown.receipt_coverage).toEqual(["card_not_on_file"]);
    expect(unnamed.receipt_coverage).toEqual([null]);
    expect(stored(1)).toEqual({ state: "no_statement_covers", reason: "before_first_statement", covered_from: "2037-05-23" });
    expect(stored(3)).toEqual({ state: "no_statement_covers", reason: "card_not_on_file", covered_from: null });

    // The May statement arrives later: its period (from 23 April) covers the early receipt, which waits again.
    importStatementDocuments(accountId, parsedStatements(statement("2037-05")));
    expect(stored(1)).toEqual({ state: null, reason: null, covered_from: null });
    expect(stored(2)).toEqual({ state: null, reason: null, covered_from: null });
    expect(stored(3).reason).toBe("card_not_on_file");
  });
});
