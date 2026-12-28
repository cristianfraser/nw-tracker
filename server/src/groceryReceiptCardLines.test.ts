/**
 * What a co-branded card holds after its grocery receipts and its statements may not depend on the order they
 * arrive in: every order ends with the same lines, receipts and learned stores. Each order runs in a
 * transaction that is rolled back, on the only BCI card there.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, storeReceiptKind, type CardCanonicalStatement } from "nw-tracker-contracts";
import { ensureCacheFresh } from "./cacheRegistry.js";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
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
} as const;
type ReceiptName = keyof typeof RECEIPTS;
type Doc = ReceiptName | "september" | "octoberStatement" | "octoberWithoutIt";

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
    // The first cached read of a process starts the change log, which it cannot do inside a transaction.
    ensureCacheFresh();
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
    if (doc === "octoberWithoutIt") return void importStatementDocuments(card, [statement(10, "24/11/2026", [])]);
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
    try {
      return rolledBack(() => {
        db.prepare(`UPDATE credit_card_account_config SET issuer = 'santander' WHERE issuer = 'bci' AND account_id <> ?`).run(card);
        for (const doc of order) apply(doc);
        return {
          lines: db
            .prepare(
              `SELECT s.source_pdf AS document, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount
               FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY 1, 2`
            )
            .all(card) as { document: string; amount: number }[],
          receipts: db
            .prepare(`SELECT card_paid_clp, card_line_status, card_line_account_id FROM grocery_receipts WHERE source_key LIKE '<vitest-grocery-%' ORDER BY card_paid_clp`)
            .all() as { card_paid_clp: number; card_line_status: string | null }[],
          stores: db.prepare(`SELECT branch, merchant FROM grocery_branch_merchants WHERE branch LIKE 'VITEST%' ORDER BY branch`).all(),
        };
      });
    } finally {
      // Read once outside: the cache learns the transaction is over before the next one reuses its change-log ids.
      ensureCacheFresh();
    }
  }

  it("a statement on file before its receipts teaches the store like one that came after them", () => {
    const end = stateAfter(["september", "closed", "november"]);
    expect(end.lines.filter((l) => l.document.startsWith("import:")).map((l) => l.amount)).toEqual([34_440]);
    expect(end.stores).toEqual([{ branch: "VITEST NORTE #1", merchant: STORE }]);
    expect(end.receipts.map((r) => r.card_line_status)).toEqual(["covered", "created"]);
    for (const order of permutations<Doc>(["september", "closed", "november"])) expect(stateAfter(order)).toEqual(end);
  });

  it("every order of two closes and their receipts ends the same, and a store nothing names waits", () => {
    const docs: Doc[] = ["september", "octoberStatement", "closed", "october", "november"];
    const end = stateAfter([...docs, "unknown"]);
    expect(end.lines.filter((l) => l.document.startsWith("import:")).map((l) => l.amount)).toEqual([34_440]);
    expect(end.receipts.at(-1)).toMatchObject({ card_paid_clp: 35_550, card_line_status: "pending_branch" });
    for (const order of permutations(docs)) expect(stateAfter(["unknown", ...order])).toEqual(end);
  }, 120_000);

  it("a purchase is filed in its own facturación, whichever month was open when its receipt came", () => {
    // November is over by the close October's statement announces: with that statement on file December is open.
    vi.setSystemTime(new Date("2026-12-03T15:00:00Z"));
    const docs: Doc[] = ["september", "octoberStatement", "closed", "november", "lateNovember"];
    const end = stateAfter(docs);
    expect(end.lines.filter((l) => l.document.startsWith("import:"))).toEqual([34_440, 36_660].map((amount) => ({ document: "import:web-paste|open|2026-11|clp", amount })));
    for (const order of permutations(docs)) expect(stateAfter(order)).toEqual(end);
  }, 120_000);

  it("a purchase its month's statement does not bill stays where its settlement left it, whatever is sent again", () => {
    const docs: Doc[] = ["september", "closed", "october", "octoberWithoutIt"];
    const end = stateAfter(docs);
    expect(end.lines.filter((l) => l.document.startsWith("import:"))).toEqual([{ document: "import:web-paste|open|2026-10|clp", amount: 33_330 }]);
    expect(stateAfter([...docs, "octoberWithoutIt", "closed", "october"])).toEqual(end);
  });

  it("documents sent again change nothing", () => {
    const docs: Doc[] = ["september", "closed", "closedToo", "november", "unknown"];
    expect(stateAfter([...docs, ...docs])).toEqual(stateAfter(docs));
  });
});
