import { minorAmountSql } from "./moneySql.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";
import { db } from "./db.js";
import { importCcListingLines } from "./accountImports.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { findMatchingTransferLegId } from "./checkingTransferLegReconcile.js";
import { listingLineFromCardListingLine } from "./cardListingLines.js";
import {
  applyCardPaymentReceipt,
  applyPaymentReceipt,
  type ParsedPaymentReceipt,
} from "./santanderCcPaymentReceipts.js";
import {
  confirmSyntheticCcPaymentForTransferLeg,
} from "./santanderSyntheticCcPayments.js";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { IngestRefusal } from "./ingestReceiver.js";
import { recordManualCardPayment } from "./ccManualPayments.js";
import { withCardLineSession } from "./cards/lineWriteSession.js";
import { settleBucketsOfStatementsNotComing } from "./cards/bucketsNotComing.js";
import { santanderReceiptCardLine } from "./cards/plantedPaymentLine.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { snapshotTables } from "./test/snapshotTables.js";
import { stateFixtureDocuments } from "./test/dailyListingFacts.js";

// The synthesis tests plant card lines (and the revaluation they trigger): restore the tables so
// nothing leaks into later files.
const restoreCcTables = snapshotTables([
  "cc_statements",
  "cc_statement_lines",
  "cc_expense_line_categories",
  "cc_billing_month_metrics",
  "valuations",
  "cc_owed_anchors",
  "import_batches",
]);

/** Receipts as ingest decodes them (the mail templates are ingest's to test); synthetic values. */
function CLP(over: Partial<ParsedPaymentReceipt> = {}): ParsedPaymentReceipt {
  return { kind: "clp", paid_from_account_id: checkingAccountId(), paid_on: "2026-08-07", amount_clp: 111222, amount_usd: null, card_last4: "9999", ...over };
}

function USD(over: Partial<ParsedPaymentReceipt> = {}): ParsedPaymentReceipt {
  return { kind: "usd", paid_from_account_id: checkingAccountId(), paid_on: "2026-08-07", amount_clp: 115733, amount_usd: 123.45, card_last4: "9999", ...over };
}

/** The Santander feed's row for a 111.222 payment on 07/08/2026, as ingest decodes it. */
const SANTANDER_FEED_PAGO_ROW = {
  date: "2026-08-07",
  merchant: "PAGO",
  currency: "clp" as const,
  amount: -111222,
  raw_text: "07/08/2026 PAGO PAGO 111.222",
  holder: "titular" as const,
};

describe("santanderReceiptCardLine", () => {
  it("builds the line the feed will list for the same payment", () => {
    expect(santanderReceiptCardLine({ paid_on: "2026-08-07", amount_clp: 111222, amount_usd: null })).toEqual(
      SANTANDER_FEED_PAGO_ROW
    );
    expect(santanderReceiptCardLine({ paid_on: "2026-08-07", amount_clp: 115733, amount_usd: 123.45 })).toEqual({
      date: "2026-08-07",
      merchant: "ABONO DE DIVISAS",
      currency: "usd",
      amount: -123.45,
      raw_text: "07/08/2026 ABONO DE DIVISAS ABONO DE DIVISAS 123,45",
      holder: "titular",
    });
  });
});

const checkingNumber = (): string =>
  (db.prepare(`SELECT number FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).get(checkingAccountId()) as { number: string }).number;

describe("santanderCcPaymentReceipts", () => {
  const created: number[] = [];
  afterEach(() => {
    for (const id of created.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
  });

  function insertCheckingDebit(occurredOn: string, amount: number, accountId = checkingAccountId()): number {
    db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note)
       VALUES (?, ?, 'clp', ?, ?)`
    ).run(
      accountId,
      amount,
      occurredOn,
      `import:cartola-partial|${occurredOn}|${amount}|VITEST PAGO TARJETA`
    );
    const id = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    created.push(id);
    stateFixtureDocuments();
    return id;
  }

  it("takes the canonical receipt, and only Santander's", () => {
    const id = insertCheckingDebit("2026-08-10", -111222);
    const payload = {
      issuer: "santander",
      account_number: checkingNumber(),
      paid_on: "2026-08-07",
      debt_currency: "clp" as const,
      amount_clp: 111222,
      amount_usd: null,
      card_last4: "9999",
    };
    expect(applyCardPaymentReceipt(payload, "<vitest@test>")).toMatchObject({ status: "redated", movement_id: id });
    expect(() => applyCardPaymentReceipt({ ...payload, issuer: "otherbank" }, "<vitest@test>")).toThrow(/otherbank/);
  });

  it("looks for the debit in the account the receipt names, and refuses a number no account declares", () => {
    const vista = (db.prepare(`SELECT id FROM accounts WHERE name = 'Cuenta vista'`).get() as { id: number }).id;
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', '0079990001', 'clp')`).run(vista);
    try {
      insertCheckingDebit("2026-08-10", -111222);
      const paidFromVista = insertCheckingDebit("2026-08-10", -111222, vista);
      const payload = { issuer: "santander", account_number: "000079990001", paid_on: "2026-08-07", debt_currency: "clp", amount_clp: 111222, amount_usd: null, card_last4: "9999" };
      expect(applyCardPaymentReceipt(payload, "<vitest@test>")).toMatchObject({ status: "redated", movement_id: paidFromVista });
      expect(() => applyCardPaymentReceipt({ ...payload, account_number: "79990002" }, "<vitest@test>")).toThrow(/·0002, which no account declares/);
      expect(() => applyCardPaymentReceipt({ ...payload, account_number: "79990002" }, "<vitest@test>")).toThrow(IngestRefusal);
    } finally {
      db.prepare(`DELETE FROM bank_account_numbers WHERE number = '0079990001'`).run();
    }
  });

  it("re-dates the next-workday debit to the receipt's payment date", () => {
    // Paid Friday 2026-08-07 after cutoff; the bank feed posts it Monday 2026-08-10.
    const id = insertCheckingDebit("2026-08-10", -111222);
    const result = applyPaymentReceipt(CLP(), "<vitest@test>");
    expect(result.status).toBe("redated");
    expect(result.movement_id).toBe(id);
    const row = db.prepare(`SELECT occurred_on, note FROM movements WHERE id = ?`).get(id) as {
      occurred_on: string;
      note: string;
    };
    expect(row.occurred_on).toBe("2026-08-07");
    // The note keeps the bank date — it is the dedupe identity against the bank's own listings.
    expect(row.note).toContain("|2026-08-10|");
  });

  it("is idempotent and refuses ambiguity", () => {
    insertCheckingDebit("2026-08-10", -111222);
    const receipt = CLP();
    expect(applyPaymentReceipt(receipt, "<vitest@test>").status).toBe("redated");
    expect(applyPaymentReceipt(receipt, "<vitest@test>").status).toBe("already_dated");

    // Two same-amount debits in the window → neither is touched.
    const a = insertCheckingDebit("2026-08-10", -333444);
    const b = insertCheckingDebit("2026-08-10", -333444);
    const twin = CLP({ amount_clp: 333444 });
    expect(applyPaymentReceipt(twin, "<vitest-twin@test>").status).toBe("ambiguous");
    for (const id of [a, b]) {
      expect(
        (db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(id) as { occurred_on: string })
          .occurred_on
      ).toBe("2026-08-10");
    }
  });

  it("re-dates across a month boundary and keeps the bank date as the posting day", () => {
    // Paid Monday 2026-08-31, posted Tuesday 2026-09-01: the display reads August, the cartola
    // checks read the September posting.
    const id = insertCheckingDebit("2026-09-01", -111222);
    const receipt = CLP({ paid_on: "2026-08-31" });
    const result = applyPaymentReceipt(receipt, "<vitest@test>");
    expect(result.status).toBe("redated");
    expect(
      (db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(id) as { occurred_on: string }).occurred_on
    ).toBe("2026-08-31");
    expect(bankPostedOn(id, checkingAccountId())).toBe("2026-09-01");
  });
});

const synthesizedFrom = (messageId: string) =>
  (db.prepare(`SELECT movement_id FROM santander_synthetic_cc_payment_transfers WHERE message_id = ?`).get(messageId) as { movement_id: number } | undefined)?.movement_id;

describe("santanderCcPaymentReceipts — synthesis from the receipt", () => {
  // A card of its own, with no statement (the preset's follow today, so they close after these
  // payments); ·9999 resolves to nothing. The payer's cartolas end on 2026-06-30: each
  // payment is after the last day its bank documents cover.
  const TEMP_CARD = "7093";
  let payer = 0;
  let card = 0;
  beforeAll(() => {
    card = createTempCardMaster({ issuer: "santander", last4: TEMP_CARD, key: "vitest-receipt-card" });
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).get() as { id: number };
    payer = Number(
      db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, 'Vitest receipt payer', 'vitest:receipt-payer')`).run(group.id).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO checking_cartola_imports (account_id, period_month, source_file, period_from, period_to) VALUES (?, '2026-06', 'vitest-payer.pdf', '2026-05-29', '2026-06-30')`
    ).run(payer);
  });

  const masterId = (): number => {
    const id = resolveMasterAccountIdForImportCardLast4(TEMP_CARD);
    if (id == null) throw new Error("the test's card is missing");
    return id;
  };
  const created: number[] = [];
  afterEach(() => {
    for (const id of created.splice(0)) db.prepare(`DELETE FROM movements WHERE id = ?`).run(id);
  });
  afterAll(() => {
    restoreCcTables();
    db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ?`).run(payer);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(payer);
    deleteTempCardMaster(card);
  });

  /** The master's lines for one merchant at one amount — the preset ships its own PAGO rows. */
  function cardLines(
    masterId: number,
    merchant: string,
    absAmount: number,
    currency: "clp" | "usd"
  ): { amount: number; currency: string }[] {
    return db
      .prepare(
        `SELECT ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ? AND l.merchant = ? AND l.currency = ? AND ROUND(ABS(${minorAmountSql("l.amount_minor", "l.currency")}), 2) = ROUND(?, 2)`
      )
      .all(masterId, merchant, currency, absAmount) as { amount: number; currency: string }[];
  }

  it("writes the transfer, its provenance row and the card's PAGO line when no debit exists; the bank's later listings dedupe", () => {
    const master = masterId();
    const checkingId = payer;
    const receipt = CLP({ card_last4: TEMP_CARD, paid_from_account_id: payer });
    const result = applyPaymentReceipt(receipt, "<vitest-synth-clp@test>");
    expect(result.status).toBe("synthesized");
    const id = result.movement_id!;
    created.push(id);

    const mv = db
      .prepare(`SELECT from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, occurred_on, flow_kind FROM movements WHERE id = ?`)
      .get(id) as Record<string, unknown>;
    expect(mv).toMatchObject({
      from_account_id: checkingId,
      to_account_id: master,
      amount: 111222,
      currency: "clp",
      counter_amount: null,
      occurred_on: "2026-08-07",
      flow_kind: "pago_tarjeta",
    });
    expect(synthesizedFrom("<vitest-synth-clp@test>")).toBe(id);

    // The card side: the same line the feed will list, stored as a credit on the card.
    const lines = cardLines(master, "PAGO", 111222, "clp");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.amount).toBeLessThan(0);

    // Tomorrow's feed row lands on the one-shot dedupe key — nothing inserted twice. This literal
    // is what ingest's feed parser makes of that row (pinned by the same literal in
    // ingest/src/santander/cardFeed.test.ts).
    const feedRow = listingLineFromCardListingLine(SANTANDER_FEED_PAGO_ROW);
    const feed = importCcListingLines(master, { lines: [feedRow], errors: [] }, "cc_santander_fetch");
    expect(feed.inserted).toBe(0);
    expect(feed.skipped_duplicate).toBe(1);

    // The bank's checking debit dedupes into the transfer leg and stamps the confirmation.
    expect(findMatchingTransferLegId(checkingId, "clp", "2026-08-07", -111222, new Set())).toBe(id);
    confirmSyntheticCcPaymentForTransferLeg(id, "2026-08-07", "ultimos_xlsx");
    expect(db.prepare(`SELECT confirmed_on FROM santander_synthetic_cc_payment_transfers WHERE movement_id = ?`).get(id)).toEqual({ confirmed_on: "2026-08-07" });

    // A re-read of the same receipt resolves to the existing transfer.
    const again = applyPaymentReceipt(receipt, "<vitest-synth-clp@test>");
    expect(again.status).toBe("already_dated");
    expect(again.movement_id).toBe(id);
  });

  it("writes the dollar abono as the cross-currency transfer plus the ABONO DE DIVISAS line", () => {
    const master = masterId();
    const result = applyPaymentReceipt(USD({ card_last4: TEMP_CARD, paid_from_account_id: payer }), "<vitest-synth-usd@test>");
    expect(result.status).toBe("synthesized");
    created.push(result.movement_id!);
    const mv = db
      .prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency FROM movements WHERE id = ?`)
      .get(result.movement_id!) as Record<string, unknown>;
    expect(mv).toEqual({ amount: 115733, currency: "clp", counter_amount: 123.45, counter_currency: "usd" });
    const lines = cardLines(master, "ABONO DE DIVISAS", 123.45, "usd");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.amount).toBeCloseTo(-123.45, 2);
  });

  it("synthesizes on the last business day too; the next month's bank row confirms it with its posting day", () => {
    // Friday 2026-07-31: the bank may post the debit on Monday 08-03 — the payment still
    // happened on the 31st, and the cartola checks read the posting day the bank row brings.
    const receipt = CLP({ card_last4: TEMP_CARD, paid_on: "2026-07-31", paid_from_account_id: payer });
    const result = applyPaymentReceipt(receipt, "<vitest-synth-straddle@test>");
    expect(result.status).toBe("synthesized");
    created.push(result.movement_id!);
    expect(synthesizedFrom("<vitest-synth-straddle@test>")).toBe(result.movement_id);
    const checkingId = payer;
    const imported = importCheckingPartialMovements(checkingId, [
      { occurred_on: "2026-08-03", amount_clp: -111222, description: "VITEST PAGO TARJETA", document_no: "" },
    ], READ_AFTER_ROWS);
    expect(imported.skipped_superseded_by_transfer).toBe(1);
    expect(bankPostedOn(result.movement_id!, checkingId)).toBe("2026-08-03");
    expect(
      (db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).get(result.movement_id!) as { occurred_on: string })
        .occurred_on
    ).toBe("2026-07-31");
  });

  it("leaves the card's open cycle alone when the payment's statement is missing and a later one is on file, whichever came first", () => {
    const master = masterId();
    const receipt = CLP({ card_last4: TEMP_CARD, paid_on: "2026-08-07", amount_clp: 111333, paid_from_account_id: payer });
    // The receipt first: planted, until a statement that closed later arrives without the one that lists it.
    const before = applyPaymentReceipt(receipt, "<vitest-synth-gap-a@test>");
    created.push(before.movement_id!);
    expect(cardLines(master, "PAGO", 111333, "clp")).toHaveLength(1);
    const fields = { account_id: master, card_group: "vitest", source_pdf: "vitest-gap-close.pdf", statement_date: "20/10/2026", period_from: "21/09/2026", period_to: "20/10/2026", layout: "compact", currency: "clp" };
    const statement = db
      .prepare(`INSERT INTO cc_statements (${Object.keys(fields).join(", ")}) VALUES (${Object.keys(fields).map((k) => `@${k}`).join(", ")})`)
      .run(fields).lastInsertRowid;
    try {
      withCardLineSession(master, "vitest", () => settleBucketsOfStatementsNotComing(master));
      expect(cardLines(master, "PAGO", 111333, "clp")).toHaveLength(0);
      // The statement first: the transfer is written, the card line is not.
      const after = applyPaymentReceipt({ ...receipt, amount_clp: 111444 }, "<vitest-synth-gap-b@test>");
      created.push(after.movement_id!);
      expect(after.status).toBe("synthesized");
      expect(cardLines(master, "PAGO", 111444, "clp")).toHaveLength(0);
      // A statement that does not say where it starts proves nothing missing: planted.
      db.prepare(`UPDATE cc_statements SET period_from = NULL WHERE id = ?`).run(statement);
      const unknown = applyPaymentReceipt({ ...receipt, amount_clp: 111555 }, "<vitest-synth-gap-c@test>");
      created.push(unknown.movement_id!);
      expect(cardLines(master, "PAGO", 111555, "clp")).toHaveLength(1);
    } finally {
      db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(statement);
    }
  });

  it("takes away only the line a receipt planted, once, and only for a later statement of its currency", () => {
    const master = masterId();
    const receipt = CLP({ card_last4: TEMP_CARD, paid_on: "2026-08-07", amount_clp: 111666, paid_from_account_id: payer });
    created.push(applyPaymentReceipt(receipt, "<vitest-synth-only@test>").movement_id!);
    // The same day's payments of the bank's listing and of a person, and a receipt's line the listing already restated.
    const line = (amount: number) => listingLineFromCardListingLine({ ...SANTANDER_FEED_PAGO_ROW, amount: -amount, raw_text: `07/08/2026 PAGO PAGO ${amount}` });
    importCcListingLines(master, { lines: [line(111667)], errors: [] }, "cc_santander_fetch");
    created.push(recordManualCardPayment({ from_account_id: payer, card_account_id: master, currency: "clp", amount: 111668, paid_on: "2026-08-07" }).transfer_movement_id);
    created.push(applyPaymentReceipt({ ...receipt, amount_clp: 111669 }, "<vitest-synth-listed@test>").movement_id!);
    importCcListingLines(master, { lines: [line(111669)], errors: [] }, "cc_santander_fetch");
    const left = () => [111666, 111667, 111668, 111669].filter((amount) => cardLines(master, "PAGO", amount, "clp").length > 0);
    const settle = () => withCardLineSession(master, "vitest", () => settleBucketsOfStatementsNotComing(master)).removed_without_pair.filter((r) => r.amount <= -111666);
    const close = (currency: string) => {
      const fields = { account_id: master, card_group: "vitest", source_pdf: `vitest-only-${currency}.pdf`, statement_date: "20/10/2026", period_from: "21/09/2026", period_to: "20/10/2026", layout: "compact", currency };
      db.prepare(`INSERT INTO cc_statements (${Object.keys(fields).join(", ")}) VALUES (${Object.keys(fields).map((k) => `@${k}`).join(", ")})`).run(fields);
    };
    try {
      expect(left()).toEqual([111666, 111667, 111668, 111669]);
      close("usd");
      settle();
      expect(left()).toContain(111666);
      close("clp");
      expect(settle().map((r) => [r.amount, r.reason])).toEqual([[-111666, "payment_not_on_statement"]]);
      expect(left()).toEqual([111667, 111668, 111669]);
      expect(settle()).toEqual([]);
    } finally {
      db.prepare(`DELETE FROM cc_statements WHERE account_id = ? AND source_pdf LIKE 'vitest-only-%'`).run(master);
    }
  });

  it("refuses a card no master resolves instead of guessing", () => {
    const apply = () => applyPaymentReceipt(CLP({ paid_from_account_id: payer }), "<vitest-synth-9999@test>");
    expect(apply).toThrow(/no credit-card master/);
    expect(apply).toThrow(IngestRefusal);
  });
});
