import { afterEach, describe, expect, it } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { applyCanonicalCardStatements } from "../ccParsedStatementsApply.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { db } from "../db.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";

/** The cards the imports below created, each import its own transaction as the receiver runs it. */
function deleteCreatedCards(): void {
  const ids = db.prepare(`SELECT account_id FROM credit_card_account_config WHERE card_last4 LIKE '770_'`).all() as { account_id: number }[];
  for (const r of ids) deleteTempCardMaster(r.account_id);
  clearAggregationCache();
}

type Bill = { last4: string; from: string; close: string; before: number; billed: number; product?: string; layout?: string; usd?: boolean };

/** A facturación of one purchase: it bills `billed` and restates that the one before billed `before`. */
function statement({ last4, from, close, before, billed, product = "MASTER", layout = "wide_master_simple", usd = false }: Bill): CardCanonicalStatement {
  const iso = close.split("/").reverse().join("-");
  const amount = String(billed || 1000);
  return parsedStatements([
    {
      card_group: usd ? "INTL" : layout.startsWith("bci") ? "BCI" : "A",
      source_pdf: `${iso} estado de cuenta tarjeta ${usd ? "usd " : ""}${last4}.pdf`,
      statement_date: close,
      period_from: from,
      period_to: close,
      card_last4: last4,
      card_product: product,
      parser_layout: usd ? "international_usd" : layout,
      transaction_date: close,
      merchant: `VITEST ${last4}`,
      dedupe_key: `vitest-new-plastics|${last4}|${close}|${usd}`,
      canonical_row_id: `vitest-new-plastics|${last4}|${close}|${usd}`,
      currency: usd ? "usd" : "clp",
      ...(usd ? { amount_usd: amount } : { amount_clp: amount }),
      statement_monto_facturado_anterior: String(before),
      statement_monto_facturado: String(billed),
    },
  ])[0]!;
}

const OLD = [
  statement({ last4: "7701", from: "23/01/2025", close: "22/02/2025", before: 500, billed: 11000 }),
  statement({ last4: "7701", from: "22/02/2025", close: "22/03/2025", before: 11000, billed: 12000 }),
];
const NEXT = statement({ last4: "7702", from: "22/03/2025", close: "22/04/2025", before: 12000, billed: 13000 });

const card = (id: number | null) =>
  db.prepare(`SELECT a.name, a.import_key, c.card_last4, c.issuer FROM accounts a JOIN credit_card_account_config c ON c.account_id = a.id WHERE a.id = ?`).get(id);
const apply = (statements: CardCanonicalStatement[]) => db.transaction(() => applyCanonicalCardStatements(statements, { dryRun: false }))();

afterEach(deleteCreatedCards);

describe("placeNewPlastics", () => {
  it("creates one card for a plastic and the one that replaced it, in Pasivos", () => {
    const details = apply([NEXT, ...OLD]);
    expect(details.problems).toEqual([]);
    const id = resolveMasterAccountIdForImportCardLast4("7701");
    expect(card(id)).toEqual({ name: "Santander ·7702", import_key: "credit_card_master|santander|7701", card_last4: "7701", issuer: "santander" });
    expect(resolveMasterAccountIdForImportCardLast4("7702")).toBe(id);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM liability_group_items WHERE account_id = ?`).get(id)).toEqual({ n: 1 });
    const again = apply([NEXT, ...OLD]);
    expect(again.accounts).toMatchObject([{ account_id: id, statements_imported: 0, statements_unchanged: 3 }]);
  });

  it("gives a later plastic to the card already there", () => {
    apply(OLD);
    const id = resolveMasterAccountIdForImportCardLast4("7701");
    expect(card(id)).toMatchObject({ name: "Santander ·7701" });
    const masters = listCreditCardMasterAccountIds();
    apply([...OLD, NEXT]);
    expect(resolveMasterAccountIdForImportCardLast4("7702")).toBe(id);
    expect(card(id)).toMatchObject({ name: "Santander ·7702" });
    expect(listCreditCardMasterAccountIds()).toEqual(masters);
  });

  it("keeps a name given by hand", () => {
    apply(OLD);
    const id = resolveMasterAccountIdForImportCardLast4("7701");
    db.prepare(`UPDATE accounts SET name = 'Mine' WHERE id = ?`).run(id);
    apply([...OLD, NEXT]);
    expect(card(id)).toMatchObject({ name: "Mine" });
  });

  it("keeps apart cards that do not continue each other", () => {
    const other = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 999, billed: 100 });
    const lider = statement({ last4: "7704", from: "22/03/2025", close: "22/04/2025", before: 12000, billed: 100, product: "LIDER_BCI", layout: "bci_lider_operaciones" });
    expect(apply([...OLD, other, lider]).problems).toEqual([]);
    const ids = ["7701", "7703", "7704"].map(resolveMasterAccountIdForImportCardLast4);
    expect(new Set(ids).size).toBe(3);
    expect(card(ids[2]!)).toMatchObject({ name: "Lider ·7704", issuer: "bci" });
  });

  it("tells two cards that bill the same, or nothing, by their product", () => {
    const idle = (last4: string, product: string) => statement({ last4, from: "22/02/2025", close: "22/03/2025", before: 0, billed: 0, product });
    const next = statement({ last4: "7707", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 100, product: "VISA" });
    apply([idle("7705", "MASTER"), idle("7706", "VISA"), next]);
    expect(resolveMasterAccountIdForImportCardLast4("7707")).toBe(resolveMasterAccountIdForImportCardLast4("7706"));
    expect(resolveMasterAccountIdForImportCardLast4("7705")).not.toBe(resolveMasterAccountIdForImportCardLast4("7706"));
  });

  it("refuses to choose between two cards alike", () => {
    const same = { from: "22/02/2025", close: "22/03/2025", before: 0, billed: 100 };
    const next = statement({ last4: "7707", from: "22/03/2025", close: "22/04/2025", before: 100, billed: 100 });
    expect(() => apply([statement({ last4: "7705", ...same }), statement({ last4: "7706", ...same }), next])).toThrow(/continues 2 cards alike/);
  });

  it("waits for the peso statement of a new plastic, and creates nothing meanwhile", () => {
    const masters = listCreditCardMasterAccountIds();
    const dollars = statement({ last4: "7702", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 10, usd: true });
    const details = apply([...OLD, dollars]);
    expect(details.applied).toBe(false);
    expect(details.problems[0]).toContain("has no CLP statement on file");
    expect(listCreditCardMasterAccountIds()).toEqual(masters);
  });
});
