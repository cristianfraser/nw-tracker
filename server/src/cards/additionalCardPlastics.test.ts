import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { additionalCardLast4s, isAdditionalCardExpenseLine, UNNAMED_ADDITIONAL_CARD } from "../ccAdditionalCardLine.js";
import { expenseLineOrigin } from "../ccExpenseOriginLabel.js";
import { ADDITIONAL_CARD_CC_EXPENSE_SLUG } from "../ccExpenseCategories.js";
import { db } from "../db.js";
import { billedLine, cardLedger, listingDocument, statementDocument, type TestCard } from "../test/cardDocuments.js";
import { listingLine } from "../test/cardListingPayloads.js";
import { FLOW_CATEGORY_ROWS_SQL } from "../test/flowFixtures.js";
import { snapshotCardDerivedTables } from "../test/snapshotTables.js";
import { createTempCardMaster, deleteTempCardMaster } from "../test/tempCardMaster.js";

/** Additional cards on an install with no `cc-cards.json`: the plastics here are in no registry. */
const restoreDerivedCardState = snapshotCardDerivedTables();
afterAll(() => restoreDerivedCardState());

const OWN = "4961";
const ADDITIONAL = "4962";
const NUMBER = "000049610000";

describe("additional cards the documents show", () => {
  let card: TestCard;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-25T15:00:00Z"));
    card = newCard();
  });
  afterEach(() => {
    dropCard();
    vi.useRealTimers();
  });

  function newCard(): TestCard {
    const accountId = createTempCardMaster({ issuer: "santander", last4: OWN, key: "vitest-additional" });
    db.prepare(`INSERT INTO card_contracts (issuer, contract_number, account_id, card_last4) VALUES ('santander', ?, ?, ?)`).run(NUMBER, accountId, OWN);
    return { accountId, issuer: "santander", number: NUMBER, last4: OWN };
  }
  function dropCard(): void {
    deleteTempCardMaster(card.accountId);
    db.prepare(`DELETE FROM additional_card_plastics WHERE last4 = ?`).run(ADDITIONAL);
  }

  const may = () => statementDocument(card, { from: "2026-04-20", close: "2026-05-19" }, [billedLine("2026-05-04", "PANADERIA DEMO", 2_000)]);
  const additionalRow = { ...listingLine("2026-06-03", "FERRETERIA DEMO", 7_000), holder: "additional" as const };
  const ownRow = { ...listingLine("2026-06-04", "LIBRERIA DEMO", 5_000), holder: "titular" as const };
  const juneListing = () => listingDocument(card, "2026-06-05T13:00:00.000Z", [additionalRow, ownRow], { close: { date: "2026-05-19", clp: 2_000 } });
  const june = () =>
    statementDocument(card, { from: "2026-05-20", close: "2026-06-19" }, [
      billedLine("2026-06-03", "FERRETERIA DEMO", 7_000, { plastic: ADDITIONAL }),
      billedLine("2026-06-04", "LIBRERIA DEMO", 5_000),
    ]);
  const julyListing = () =>
    listingDocument(card, "2026-06-24T13:00:00.000Z", [{ ...listingLine("2026-06-22", "VIVERO DEMO", 3_000), holder: "additional" as const }], {
      close: { date: "2026-06-19", clp: 12_000 },
    });
  const origins = () =>
    db
      .prepare(`SELECT l.merchant, l.origin_card_last4 AS plastic FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.transaction_date`)
      .all(card.accountId) as { merchant: string; plastic: string | null }[];
  const plasticOf = (merchant: string) => origins().find((o) => o.merchant === merchant)?.plastic;

  it("a listing row marked additional is stored as an additional card's before any document names its plastic", () => {
    may()();
    juneListing()();
    expect(plasticOf("FERRETERIA DEMO")).toBe(UNNAMED_ADDITIONAL_CARD);
    expect(plasticOf("LIBRERIA DEMO")).toBe(OWN);
    expect(isAdditionalCardExpenseLine(UNNAMED_ADDITIONAL_CARD, OWN)).toBe(true);
    const origin = expenseLineOrigin({ account_id: card.accountId, source: "cc", origin_card_last4: UNNAMED_ADDITIONAL_CARD, primary_card_last4: OWN }, new Map());
    expect(origin).toMatchObject({ card_last4: null, additional: true });
    const filed = db.prepare(`SELECT c.slug FROM ${FLOW_CATEGORY_ROWS_SQL} up JOIN cc_expense_categories c ON c.id = up.category_id WHERE up.account_id = ?`).all(card.accountId);
    expect(filed).toEqual([{ slug: ADDITIONAL_CARD_CC_EXPENSE_SLUG }]);
  });

  it("the statement that bills the row teaches its plastic, whichever came first, and later rows take it", () => {
    const orders = [
      () => [may(), juneListing(), june(), julyListing()],
      () => [may(), june(), juneListing(), julyListing()],
      () => [julyListing(), june(), may(), juneListing()],
    ];
    const ledgers = orders.map((documents) => {
      for (const importOne of documents()) importOne();
      expect(additionalCardLast4s()).toContain(ADDITIONAL);
      expect(plasticOf("FERRETERIA DEMO")).toBe(ADDITIONAL);
      expect(plasticOf("VIVERO DEMO")).toBe(ADDITIONAL);
      const ledger = cardLedger(card.accountId);
      dropCard();
      card = newCard();
      return ledger;
    });
    expect(ledgers[1]).toEqual(ledgers[0]);
    expect(ledgers[2]).toEqual(ledgers[0]);
  });

  it("a purchase billed for another amount teaches nothing: it may be the holder's, on a new plastic", () => {
    const documents = () => [
      may(),
      juneListing(),
      statementDocument(card, { from: "2026-05-20", close: "2026-06-19" }, [
        billedLine("2026-06-05", "FERRETERIA DEMO", 9_000, { plastic: ADDITIONAL }),
        billedLine("2026-06-04", "LIBRERIA DEMO", 5_000),
      ]),
    ];
    for (const order of [[0, 1, 2], [0, 2, 1]]) {
      const all = documents();
      for (const i of order) all[i]!();
      expect(additionalCardLast4s(), `order ${order.join(",")}`).not.toContain(ADDITIONAL);
      dropCard();
      card = newCard();
    }
  });

  it("a plastic a statement only prints is not taken for an additional card's", () => {
    june()();
    expect(additionalCardLast4s()).not.toContain(ADDITIONAL);
    expect(isAdditionalCardExpenseLine(ADDITIONAL, OWN)).toBe(false);
  });
});
