/**
 * What a co-branded card holds after its grocery receipts and its statements may not depend on the order they
 * arrive in: every order ends with the same lines, receipts and learned stores. Each order runs in a
 * transaction that is rolled back, on the only BCI card there.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, storeReceiptKind, type CardCanonicalStatement } from "nw-tracker-contracts";
import { importCcListingLines } from "./accountImports.js";
import { withCardLineSession } from "./cards/lineWriteSession.js";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
import { annulOpenBucketLines } from "./ccAnnulledPurchases.js";
import { applyCardLinePlan } from "./ccCrossImportDedupe.js";
import { db } from "./db.js";
import { rolledBack } from "./ingestReceiver.js";
import { minorAmountSql } from "./moneySql.js";
import { applyStoreReceipt } from "./storeReceiptApply.js";
import { snapshotCardDerivedTables } from "./test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

const LAST4 = "7097";
const STORE = "VITEST SUPER NORTE, SANTIAGO";

/** Two stores: one the September statement names, one no document names. */
const RECEIPTS = {
  closed: { day: "2026-09-04", amount: 31_110, branch: "VITEST NORTE #1" },
  closedToo: { day: "2026-09-09", amount: 32_220, branch: "VITEST NORTE #1" },
  october: { day: "2026-10-03", amount: 33_330, branch: "VITEST NORTE #1" },
  november: { day: "2026-10-28", amount: 34_440, branch: "VITEST NORTE #1" },
  lateNovember: { day: "2026-11-22", amount: 36_660, branch: "VITEST NORTE #1" },
  unknown: { day: "2026-10-29", amount: 35_550, branch: "VITEST SUR #2" },
  /** Of the day and pesos of `closed`, at another store. */
  twin: { day: "2026-09-04", amount: 31_110, branch: "VITEST SUR #2" },
} as const;
type ReceiptName = keyof typeof RECEIPTS;
/** The bank's listing of `november`. */
const LISTED = {
  listedSameDay: { day: "2026-10-28", merchant: STORE },
  listedLater: { day: "2026-10-30", merchant: STORE },
  listedOtherName: { day: "2026-10-28", merchant: "VITEST COMERCIAL LTDA" },
} as const;
type Doc = ReceiptName | keyof typeof LISTED | "september" | "octoberStatement" | "octoberWithoutIt" | "octoberSameStore" | "voided";

/** `next`: the close it announces for the month after its own. */
function statement(month: 9 | 10, next: string, bought: readonly ReceiptName[]): CardCanonicalStatement {
  const mm = (m: number) => String(m).padStart(2, "0");
  return {
    document: `vitest-grocery-order 2026-${mm(month)}-20.pdf`,
    card_group: "bci",
    close: `20/${mm(month)}/2026`, period_from: `21/${mm(month - 1)}/2026`, period_to: `20/${mm(month)}/2026`,
    pay_by: null, card_last4: LAST4, card_product: null, currency: "clp", layout: "compact",
    header: { ...EMPTY_CARD_STATEMENT_HEADER, next_period_to: next, monto_facturado: bought.reduce((sum, n) => sum + RECEIPTS[n].amount, 0) },
    lines: bought.map((n) => ({
      kind: "card_purchase",
      transaction_date: RECEIPTS[n].day, posting_date: null, printed_transaction_date: null, printed_posting_date: null,
      merchant: `${STORE} (T)`, description: null, place: null, country: null, currency: "clp", amount: RECEIPTS[n].amount, origin_amount: null,
      installment: null, origin_card_last4: null, cuota_purchase: null,
      document: { line_id: `vitest-grocery-${n}`, dedupe_key: `vitest-grocery-${n}`, section: "compact", raw_text: STORE, duplicate_across_statements: false },
    })),
  };
}

function permutations<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

describe("a co-branded card's receipts and statements, in any order", () => {
  const restoreDerived = snapshotCardDerivedTables();
  let card = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "bci", last4: LAST4, key: "vitest-grocery-order" });
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-05T15:00:00Z"));
  });
  afterEach(() => void vi.useRealTimers());
  afterAll(() => {
    deleteTempCardMaster(card);
    restoreDerived();
  });

  function apply(doc: Doc): void {
    if (doc === "september") return void importStatementDocuments(card, [statement(9, "20/10/2026", ["closed", "closedToo"])]);
    if (doc === "octoberStatement") return void importStatementDocuments(card, [statement(10, "24/11/2026", ["october"])]);
    if (doc === "voided") {
      const listed = db.prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.raw_line LIKE 'vitest listing%'`).all(card) as { id: number }[];
      return withCardLineSession(card, "vitest void", () => {
        const { plan } = annulOpenBucketLines(card, listed.map((l) => l.id), { annulledOn: "2026-11-04", basis: "feed_drop", evidence: null });
        applyCardLinePlan(card, plan);
      });
    }
    if (doc === "octoberWithoutIt" || doc === "octoberSameStore") {
      const other = statement(10, "24/11/2026", ["october"]);
      other.header.monto_facturado = 5_000;
      other.lines = other.lines.map((l) => ({ ...l, merchant: doc === "octoberSameStore" ? STORE : "VITEST OTRA TIENDA", amount: 5_000 }));
      return void importStatementDocuments(card, [other]);
    }
    if (doc === "listedSameDay" || doc === "listedLater" || doc === "listedOtherName") {
      const { day, merchant } = LISTED[doc];
      const amount = RECEIPTS.november.amount;
      return void importCcListingLines(card, { lines: [{ transaction_date: day, merchant, currency: "clp", amount, raw_line: `vitest listing ${doc}` }], errors: [] });
    }
    const r = RECEIPTS[doc];
    applyStoreReceipt(
      storeReceiptKind.payload.parse({
        document: { kind: "email", key: `<vitest-grocery-${doc}@test>`, photo_taken_on: null },
        receipt: {
          chain: "lider", number: `97${Object.keys(RECEIPTS).indexOf(doc)}`, branch: r.branch, city: "VITEST - SANTIAGO",
          purchased_at: `${r.day} 18:30:00`, purchase_date_source: "printed",
          items: [{ position: 0, barcode: null, description: "VITEST PAN", qty: "1", qty_unit: "un", unit_price: r.amount, total: r.amount, discount: 0, discount_labels: [] }],
          receipt_discounts: [], payments: [{ method: "tarjeta_lider_bci", amount: r.amount }], loyalty_points: null,
        },
      })
    );
  }

  function stateAfter(order: readonly Doc[]) {
    return rolledBack(() => {
      db.prepare(`UPDATE credit_card_account_config SET issuer = 'santander' WHERE issuer = 'bci' AND account_id <> ?`).run(card);
      for (const doc of order) apply(doc);
      return {
        lines: db
          .prepare(
            `SELECT s.source_pdf AS document, l.merchant, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount
             FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY 1, 3`
          )
          .all(card) as { document: string; merchant: string; amount: number }[],
        receipts: db
          .prepare(`SELECT card_paid_clp, card_line_status, card_line_account_id FROM grocery_receipts WHERE source_key LIKE '<vitest-grocery-%' ORDER BY card_paid_clp, receipt_number`)
          .all() as { card_paid_clp: number; card_line_status: string | null }[],
        stores: db.prepare(`SELECT branch, merchant FROM grocery_branch_merchants WHERE branch LIKE 'VITEST%' ORDER BY branch`).all(),
        annulled: db
          .prepare(`SELECT merchant, ${minorAmountSql("amount_minor", "currency")} AS amount, purchase_date, annulled_on, basis FROM cc_annulled_purchases WHERE account_id = ? ORDER BY purchase_date`)
          .all(card),
      };
    });
  }
  const planted = (end: ReturnType<typeof stateAfter>) => end.lines.filter((l) => l.document.startsWith("import:"));

  it("a statement on file before its receipts teaches the store like one that came after them", () => {
    const end = stateAfter(["september", "closed", "november"]);
    expect(planted(end).map((l) => l.amount)).toEqual([34_440]);
    expect(end.stores).toEqual([{ branch: "VITEST NORTE #1", merchant: STORE }]);
    expect(end.receipts.map((r) => r.card_line_status)).toEqual(["covered", "created"]);
    for (const order of permutations<Doc>(["september", "closed", "november"])) expect(stateAfter(order)).toEqual(end);
  });

  it("every order of two closes and their receipts ends the same, and a store nothing names waits", () => {
    const docs: Doc[] = ["september", "octoberStatement", "closed", "october", "november"];
    const end = stateAfter([...docs, "unknown"]);
    expect(planted(end).map((l) => l.amount)).toEqual([34_440]);
    expect(end.receipts.at(-1)).toMatchObject({ card_paid_clp: 35_550, card_line_status: "pending_branch" });
    for (const order of permutations(docs)) expect(stateAfter(["unknown", ...order])).toEqual(end);
  }, 120_000);

  it("a purchase is filed in its own facturación, whichever month was open when its receipt came", () => {
    // November is over by the close October's statement announces: with that statement on file December is open.
    vi.setSystemTime(new Date("2026-12-03T15:00:00Z"));
    const docs: Doc[] = ["september", "octoberStatement", "closed", "november", "lateNovember"];
    const end = stateAfter(docs);
    expect(planted(end)).toEqual([34_440, 36_660].map((amount) => ({ document: "import:web-paste|open|2026-11|clp", merchant: STORE, amount })));
    for (const order of permutations(docs)) expect(stateAfter(order)).toEqual(end);
  }, 120_000);

  it("a purchase its month's statement does not bill is kept as annulled, whichever came first", () => {
    // Another purchase at the same store is no other price of this one.
    for (const without of ["octoberWithoutIt", "octoberSameStore"] as const) {
      const docs: Doc[] = ["september", "closed", "october", without];
      const end = stateAfter(docs);
      expect(planted(end)).toEqual([]);
      expect(end.annulled).toEqual([{ merchant: STORE, amount: 33_330, purchase_date: "2026-10-03", annulled_on: "2026-10-20", basis: "statement_close" }]);
      for (const order of permutations(docs)) expect(stateAfter(order), order.join(", ")).toEqual(end);
      expect(stateAfter([...docs, without, "closed", "october"])).toEqual(end);
    }
  }, 120_000);

  it("a purchase the bank lists is counted once, whether its receipt came before or after, and on whichever day it is listed", () => {
    for (const listed of ["listedSameDay", "listedLater", "listedOtherName"] as const) {
      const docs: Doc[] = ["september", "closed", "november", listed];
      const end = stateAfter(docs);
      expect(planted(end).map((l) => l.amount), listed).toEqual([34_440]);
      for (const order of permutations(docs)) expect(planted(stateAfter(order)).map((l) => l.amount), order.join(", ")).toEqual([34_440]);
    }
  }, 120_000);

  it("a purchase the bank listed and voided is not added by its receipt, which came before or after", () => {
    const after = stateAfter(["september", "closed", "listedSameDay", "voided", "november"]);
    expect(planted(after)).toEqual([]);
    expect(after.annulled).toMatchObject([{ amount: 34_440, basis: "feed_drop" }]);
    expect(stateAfter(["september", "closed", "listedSameDay", "november", "voided"])).toEqual(after);
    expect(stateAfter(["november", "listedSameDay", "september", "closed", "voided"])).toMatchObject({ annulled: after.annulled, receipts: after.receipts });
  });

  it("a second receipt of the day and pesos a store was learned from takes the name back, and the line planted under it", () => {
    const docs: Doc[] = ["september", "closed", "november", "twin"];
    const end = stateAfter(docs);
    expect(end.stores).toEqual([]);
    expect(planted(end)).toEqual([]);
    expect(end.receipts.map((r) => r.card_line_status)).toEqual(["covered", "covered", "pending_branch"]);
    for (const order of permutations(docs)) expect(stateAfter(order), order.join(", ")).toEqual(end);
  }, 120_000);

  it("documents sent again change nothing", () => {
    const docs: Doc[] = ["september", "closed", "closedToo", "november", "unknown"];
    expect(stateAfter([...docs, ...docs])).toEqual(stateAfter(docs));
  });
});
