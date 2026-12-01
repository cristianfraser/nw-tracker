import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { db } from "../db.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";
import { insertLines, replaceStatementLines } from "./lineWrites.js";
import { openWebPasteSourcePdf, parseOpenWebPasteBucket } from "./openWebPasteSource.js";
import { storedLineColumns } from "./statementStorage.js";
import { repairMisplacedOpenWebPasteBuckets } from "../ccOpenWebPasteRepair.js";
import { recordPlantedPaymentLine } from "../ccPlantedPayments.js";
import { webPasteLineDedupeKey, type CcListingLine } from "../ccWebPasteParse.js";
import { markAnnulledPurchaseManually } from "../ccAnnulledPurchaseManual.js";
import { statementSlotsByBillingMonth } from "../ccBillingStatementSlots.js";
import { runOpenBucketPerCurrency398 } from "../migrationHooks/openBucketPerCurrency398.js";

/**
 * One open bucket per card currency and billing month (docs/card-statement-streams-plan.md S1):
 * every listing source files a line in the bucket of its own currency, the repair moves keep it
 * there, a line is in its statement's currency at write, and migration 398 moved the lines of the
 * one-per-month buckets.
 */

const LAST4 = "7398";
const listing = (iso: string, merchant: string, amount: number, currency = "clp"): CcListingLine => ({
  transaction_date: iso,
  merchant,
  currency,
  amount,
  raw_line: `vitest-s1 ${merchant}`,
});

type BucketRow = { id: number; source_pdf: string; statement_date: string; currency: string; lines: number };

describe("the open bucket's name", () => {
  it("names its month and currency, read back by the one parser", () => {
    expect(openWebPasteSourcePdf("2026-06", "usd")).toBe("import:web-paste|open|2026-06|usd");
    expect(parseOpenWebPasteBucket("import:web-paste|open|2026-06|usd")).toEqual({ month: "2026-06", currency: "usd" });
    expect(parseOpenWebPasteBucket("vitest 2026-06-20 clp.pdf")).toBeNull();
    // The one-per-month name migration 398 renamed is no bucket name any more.
    expect(() => parseOpenWebPasteBucket("import:web-paste|open|2026-06")).toThrow(/month and currency/);
    expect(() => openWebPasteSourcePdf("2026-6", "clp")).toThrow();
  });
});

describe("one open bucket per card currency", () => {
  let accountId = 0;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T15:00:00Z")); // June open; May closed by its statement
    accountId = createTempCardMaster({ issuer: "santander", last4: LAST4, key: "vitest-open-bucket-per-currency" });
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, card_last4, layout, currency)
       VALUES (?, 'santander', 'vitest-s1 2026-05-20 clp.pdf', '20/05/2026', '21/04/2026', '20/05/2026', ?, 'compact', 'clp')`
    ).run(accountId, LAST4);
  });

  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  const buckets = (id = accountId): BucketRow[] =>
    db
      .prepare(
        `SELECT s.id, s.source_pdf, s.statement_date, s.currency, (SELECT COUNT(*) FROM cc_statement_lines l WHERE l.statement_id = s.id) AS lines
         FROM cc_statements s WHERE s.account_id = ? AND s.source_kind = 'listing_open' ORDER BY s.source_pdf`
      )
      .all(id) as BucketRow[];
  const lineOn = (merchant: string, id = accountId) =>
    db
      .prepare(
        `SELECT l.id, l.currency, l.dedupe_key, l.flow_id, s.source_pdf, s.currency AS statement_currency
         FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = ?`
      )
      .get(id, merchant) as { id: number; currency: string; dedupe_key: string; flow_id: number; source_pdf: string; statement_currency: string };

  it("a listing of peso and dollar lines of one month files two buckets, each line in its currency's; a re-import writes nothing", () => {
    const lines = [listing("2026-06-02", "FARMACIA S1", 8_500), listing("2026-06-03", "CLOUD S1", 12.5, "usd"), listing("2026-06-04", "PAGO", -1_000)];
    const first = insertLines(accountId, { lines, errors: [] }, "cc_web_paste");
    expect(first.inserted).toBe(3);
    expect(buckets().map((b) => [b.source_pdf, b.currency, b.lines])).toEqual([
      [openWebPasteSourcePdf("2026-06", "clp"), "clp", 2],
      [openWebPasteSourcePdf("2026-06", "usd"), "usd", 1],
    ]);
    // The buckets of a month share the config close.
    expect(new Set(buckets().map((b) => b.statement_date)).size).toBe(1);
    for (const m of ["FARMACIA S1", "CLOUD S1", "PAGO"]) {
      const l = lineOn(m);
      expect(l.statement_currency).toBe(l.currency);
    }
    const keys = ["FARMACIA S1", "CLOUD S1"].map((m) => lineOn(m).dedupe_key);
    // The feed's batch kind goes the same way, and nothing repeats.
    const again = insertLines(accountId, { lines, errors: [] }, "cc_santander_fetch");
    expect(again.inserted).toBe(0);
    expect(again.skipped_duplicate).toBe(3);
    expect(["FARMACIA S1", "CLOUD S1"].map((m) => lineOn(m).dedupe_key)).toEqual(keys);
    expect(buckets()).toHaveLength(2);
    // Each bucket stands in the month's slot as its own stream's statement (docs/card-statement-streams-plan.md S2).
    expect(statementSlotsByBillingMonth(accountId).get("2026-06")?.get("clp")?.source_pdf).toBe(openWebPasteSourcePdf("2026-06", "clp"));
    expect(statementSlotsByBillingMonth(accountId).get("2026-06")?.get("usd")?.source_pdf).toBe(openWebPasteSourcePdf("2026-06", "usd"));
  });

  it("a dollar-only listing brings the month's peso bucket along, empty", () => {
    insertLines(accountId, { lines: [listing("2026-06-03", "CLOUD S1", 12.5, "usd")], errors: [] }, "cc_web_paste");
    expect(buckets().map((b) => [b.currency, b.lines])).toEqual([
      ["clp", 0],
      ["usd", 1],
    ]);
  });

  it("a planted payment in each currency lands in its currency's bucket", () => {
    const pago = listing("2026-06-05", "PAGO", -50_000);
    const abono = listing("2026-06-05", "ABONO DE DIVISAS", -40, "usd");
    for (const line of [pago, abono]) {
      const r = insertLines(accountId, { lines: [line], errors: [] }, "cc_manual_payment");
      recordPlantedPaymentLine(
        accountId,
        "cc_manual_payment",
        { currency: line.currency, amount: -line.amount, paid_on: line.transaction_date },
        webPasteLineDedupeKey("santander", line),
        r.inserted > 0
      );
    }
    const planted = db
      .prepare(
        `SELECT p.currency, s.currency AS statement_currency, s.source_pdf FROM cc_planted_payment_lines p
         JOIN cc_statement_lines l ON l.id = p.line_id JOIN cc_statements s ON s.id = l.statement_id
         WHERE p.account_id = ? ORDER BY p.currency`
      )
      .all(accountId);
    expect(planted).toEqual([
      { currency: "clp", statement_currency: "clp", source_pdf: openWebPasteSourcePdf("2026-06", "clp") },
      { currency: "usd", statement_currency: "usd", source_pdf: openWebPasteSourcePdf("2026-06", "usd") },
    ]);
  });

  it("the repair moves a post-close line into the open month's bucket of its own currency", () => {
    // May's buckets, holding lines dated after May's close.
    insertLines(
      accountId,
      { lines: [listing("2026-05-12", "OLD S1", 1_000), listing("2026-05-12", "OLD USD S1", 2, "usd")], errors: [] },
      "cc_web_paste",
      { targetBillingMonth: "2026-05" }
    );
    const late = (merchant: string, currency: string, month: string) =>
      db
        .prepare(
          `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
           SELECT id, '25/05/2026', ?, 3, ?, 0, ?, ?, 'vitest' FROM cc_statements WHERE account_id = ? AND source_pdf = ?`
        )
        .run(merchant, currency, `vitest-s1-${merchant}`, `vitest-s1-${merchant}`, accountId, openWebPasteSourcePdf(month, currency));
    late("LATE S1", "clp", "2026-05");
    late("LATE USD S1", "usd", "2026-05");
    expect(repairMisplacedOpenWebPasteBuckets(accountId).lines_moved).toBe(2);
    expect(lineOn("LATE S1").source_pdf).toBe(openWebPasteSourcePdf("2026-06", "clp"));
    expect(lineOn("LATE USD S1").source_pdf).toBe(openWebPasteSourcePdf("2026-06", "usd"));
    expect(lineOn("OLD USD S1").source_pdf).toBe(openWebPasteSourcePdf("2026-05", "usd"));
    expect(repairMisplacedOpenWebPasteBuckets(accountId).lines_moved).toBe(0);
  });

  it("a line in a dollar bucket is annulled in dollars", () => {
    insertLines(accountId, { lines: [listing("2026-06-03", "CLOUD S1", 12.5, "usd")], errors: [] }, "cc_web_paste");
    const a = markAnnulledPurchaseManually(accountId, lineOn("CLOUD S1").id, "2026-06-09");
    expect(a).toMatchObject({ currency: "usd", amount: 12.5 });
    expect(buckets().find((b) => b.currency === "usd")!.lines).toBe(0);
  });

  it("a line is written only in its statement's currency", () => {
    const statement = (currency: string, document: string): CardCanonicalStatement => ({
      document,
      card_group: "santander",
      close: "20/06/2026",
      period_from: "21/05/2026",
      period_to: "20/06/2026",
      pay_by: null,
      card_last4: LAST4,
      card_product: null,
      currency,
      layout: "compact",
      header: EMPTY_CARD_STATEMENT_HEADER,
      lines: [],
    });
    const dollarLine: CardCanonicalLine = {
      kind: "card_purchase",
      transaction_date: "2026-06-03",
      posting_date: null,
      printed_transaction_date: null,
      printed_posting_date: null,
      merchant: "CLOUD S1",
      description: null,
      place: null,
      country: null,
      currency: "usd",
      amount: 12.5,
      origin_amount: null,
      installment: null,
      origin_card_last4: null,
      cuota_purchase: null,
      document: { line_id: "vitest-s1-mixed", dedupe_key: "vitest-s1-mixed", section: "compact", raw_text: null, duplicate_across_statements: false, baseline_match: null },
    };
    expect(() => storedLineColumns(statement("clp", "vitest-s1 2026-06-20 clp.pdf"), dollarLine)).toThrow(/a line is in its statement's currency/);
    expect(storedLineColumns(statement("usd", "vitest-s1 2026-06-20 usd.pdf"), dollarLine)).toMatchObject({ currency: "usd", amount: 12.5 });
    // A statement document holding a line in another currency is refused before anything is written.
    const mixed = { ...statement("clp", "vitest-s1 2026-06-20 clp.pdf"), lines: [dollarLine] };
    const before = db.prepare(`SELECT COUNT(*) AS n FROM cc_statements WHERE account_id = ?`).get(accountId);
    expect(() => replaceStatementLines(accountId, [mixed], { replaceStatementKeys: new Set() })).toThrow(/a line is in its statement's currency/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM cc_statements WHERE account_id = ?`).get(accountId)).toEqual(before);
  });
});

describe("a dollar-primary card with a euro line (issuer atlantic)", () => {
  let accountId = 0;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-10T15:00:00Z"));
    accountId = createTempCardMaster({ issuer: "atlantic", last4: "7399", key: "vitest-open-bucket-atlantic" });
  });
  afterEach(() => {
    deleteTempCardMaster(accountId);
    vi.useRealTimers();
  });

  it("files the euro line in the euro bucket, with the month's dollar bucket beside it", () => {
    const r = insertLines(accountId, { lines: [listing("2026-06-03", "CAFE EURO S1", 4.2, "eur")], errors: [] }, "cc_web_paste");
    expect(r.inserted).toBe(1);
    const rows = db
      .prepare(
        `SELECT s.source_pdf, s.currency, (SELECT COUNT(*) FROM cc_statement_lines l WHERE l.statement_id = s.id) AS lines
         FROM cc_statements s WHERE s.account_id = ? ORDER BY s.source_pdf`
      )
      .all(accountId) as { source_pdf: string; currency: string; lines: number }[];
    expect(rows.map((x) => [parseOpenWebPasteBucket(x.source_pdf)?.currency, x.currency, x.lines])).toEqual([
      ["eur", "eur", 1],
      ["usd", "usd", 0],
    ]);
  });
});

describe("migration 398 hook: open-bucket lines move to the bucket of their currency", () => {
  let accountId = 0;
  beforeEach(() => {
    accountId = createTempCardMaster({ issuer: "santander", last4: "7397", key: "vitest-open-bucket-398" });
  });
  afterEach(() => deleteTempCardMaster(accountId));

  it("renames the bucket, moves the dollar lines with everything filed on them, and is idempotent", () => {
    // A one-per-month bucket as it was: pesos, holding a peso and two dollar lines.
    const legacy = Number(
      db
        .prepare(
          `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, layout, currency)
           VALUES (?, 'santander', 'import:web-paste|open|2031-03', '20/03/2031', '7397', 'compact', 'clp')`
        )
        .run(accountId).lastInsertRowid
    );
    const line = (merchant: string, amount: number, currency: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO cc_statement_lines (statement_id, transaction_date, merchant, amount, currency, installment_flag, dedupe_key, parser_row_id, raw_line)
             VALUES (?, '05/03/2031', ?, ?, ?, 0, ?, ?, 'vitest')`
          )
          .run(legacy, merchant, amount, currency, `vitest-398-${merchant}`, `web:vitest-398-${merchant}`).lastInsertRowid
      );
    const peso = line("MERCADO 398", 5_000, "clp");
    const cloud = line("CLOUD 398", 9.99, "usd");
    const abono = line("ABONO DE DIVISAS", -20, "usd");
    const flowOf = (id: number) => (db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(id) as { flow_id: number }).flow_id;
    // Filed on the dollar line: an arrival stamp, a per-line category override; the abono is a planted payment.
    db.prepare(
      `INSERT INTO flow_first_seen (flow_id, first_seen_on, first_seen_at, first_seen_seq)
       VALUES (?, '2031-03-05', '2031-03-05T12:00:00.000Z', (SELECT COALESCE(MAX(first_seen_seq), 0) + 1 FROM flow_first_seen))
       ON CONFLICT(flow_id) DO UPDATE SET first_seen_on = excluded.first_seen_on, first_seen_at = excluded.first_seen_at`
    ).run(flowOf(cloud));
    const category = (db.prepare(`SELECT id FROM cc_expense_categories LIMIT 1`).get() as { id: number }).id;
    db.prepare(`INSERT INTO cc_expense_line_categories (statement_line_id, category_id) VALUES (?, ?)`).run(cloud, category);
    db.prepare(`INSERT INTO cc_planted_payment_lines (line_id, account_id, source, currency, amount, paid_on) VALUES (?, ?, 'cc_manual_payment', 'usd', 20, '2031-03-05')`).run(
      abono,
      accountId
    );
    const snapshot = (id: number) =>
      db
        .prepare(
          `SELECT l.id, l.flow_id, l.dedupe_key, l.parser_row_id, l.kind, l.currency, l.amount,
                  (SELECT first_seen_at FROM flow_first_seen WHERE flow_id = l.flow_id) AS arrival,
                  (SELECT id FROM flow_evidence WHERE source_table = 'cc_statement_lines' AND source_row_id = l.id) AS evidence,
                  (SELECT category_id FROM cc_expense_line_categories WHERE statement_line_id = l.id) AS category,
                  (SELECT source FROM cc_planted_payment_lines WHERE line_id = l.id) AS planted
           FROM cc_statement_lines l WHERE l.id = ?`
        )
        .get(id);
    const before = [peso, cloud, abono].map(snapshot);

    const r = runOpenBucketPerCurrency398(db);
    expect(r).toMatchObject({ siblings: 1, moved: 2 });
    expect(r.renamed).toBeGreaterThanOrEqual(1);
    expect([peso, cloud, abono].map(snapshot)).toEqual(before);
    const on = (id: number) =>
      db.prepare(`SELECT s.source_pdf, s.currency, s.statement_date, s.source_kind FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`).get(id);
    expect(on(peso)).toEqual({ source_pdf: "import:web-paste|open|2031-03|clp", currency: "clp", statement_date: "20/03/2031", source_kind: "listing_open" });
    expect(on(cloud)).toEqual({ source_pdf: "import:web-paste|open|2031-03|usd", currency: "usd", statement_date: "20/03/2031", source_kind: "listing_open" });
    expect(on(abono)).toEqual(on(cloud));
    // Run again: nothing to rename or move.
    expect(runOpenBucketPerCurrency398(db)).toEqual({ renamed: 0, siblings: 0, moved: 0 });
    expect([peso, cloud, abono].map(snapshot)).toEqual(before);
  });

  it("a store with no one-per-month bucket and no mixed bucket is left as it is", () => {
    expect(runOpenBucketPerCurrency398(db)).toEqual({ renamed: 0, siblings: 0, moved: 0 });
  });
});
