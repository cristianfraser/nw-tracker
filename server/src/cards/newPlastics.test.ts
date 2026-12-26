import { afterEach, describe, expect, it } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { ccBilledCuotasIdentity } from "../ccBilledCuotasIdentity.js";
import { memberHistorialInUnit } from "../creditCardGroupLedger.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { applyCanonicalCardStatements, importCardStatements } from "../ccParsedStatementsApply.js";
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

type Bill = { last4: string; from: string; close: string; before: number; billed: number; product?: string; layout?: string; usd?: boolean; cuota?: { number: number; count: number; total: number } };

/** A facturación of one purchase: it bills `billed` and restates that the one before billed `before`. */
function statement({ last4, from, close, before, billed, product = "MASTER", layout = "wide_master_simple", usd = false, cuota }: Bill): CardCanonicalStatement {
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
      ...(cuota
        ? {
            transaction_date: "15/01/2025",
            installment_flag: "true",
            nro_cuota_current: String(cuota.number),
            nro_cuota_total: String(cuota.count),
            valor_cuota_mensual_clp: amount,
            monto_total_a_pagar_clp: String(cuota.total),
            merchant: "VITEST CUOTAS",
          }
        : {}),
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

  it("joins by their cuotas two plastics whose link statement is not on file", () => {
    const plan = { count: 12, total: 60000 };
    const old = statement({ last4: "7705", from: "23/01/2025", close: "22/02/2025", before: 0, billed: 5000, cuota: { number: 1, ...plan } });
    // March, which billed 7777 and links the two plastics, is not on file.
    const next = statement({ last4: "7706", from: "22/03/2025", close: "22/04/2025", before: 7777, billed: 5000, cuota: { number: 3, ...plan } });
    expect(apply([old, next]).problems).toEqual([]);
    expect(resolveMasterAccountIdForImportCardLast4("7706")).toBe(resolveMasterAccountIdForImportCardLast4("7705"));
  });

  it("refuses to choose between two cards alike", () => {
    const same = { from: "22/02/2025", close: "22/03/2025", before: 0, billed: 100 };
    const next = statement({ last4: "7707", from: "22/03/2025", close: "22/04/2025", before: 100, billed: 100 });
    const details = apply([statement({ last4: "7705", ...same }), statement({ last4: "7706", ...same }), next]);
    expect(details.applied).toBe(false);
    expect(details.problems[0]).toMatch(/continues 2 cards alike/);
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

describe("importCardStatements", () => {
  const importAll = (statements: CardCanonicalStatement[]) => db.transaction(() => importCardStatements(statements))();
  const closesOnFile = (last4: string) =>
    (db.prepare(`SELECT statement_date FROM cc_statements WHERE card_last4 = ? ORDER BY id`).all(last4) as { statement_date: string }[]).map((r) => r.statement_date);
  // A second statement of March, which the billing-month gate refuses.
  const refused = statement({ last4: "7701", from: "22/02/2025", close: "23/03/2025", before: 11000, billed: 999 });
  const other = statement({ last4: "7704", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 100, product: "LIDER_BCI", layout: "bci_lider_operaciones" });

  it("leaves out only the statement a gate refuses, and tries it again next time", () => {
    const details = importAll([...OLD, refused, NEXT, other]);
    expect(details).toMatchObject({ applied: true, problems: [], held: [{ close: "2025-03-23", why: "refused", notify: true }] });
    expect(details.held![0]!.reason).toMatch(/same billing month/);
    expect(closesOnFile("7701")).toEqual(["22/02/2025", "22/03/2025"]);
    expect(closesOnFile("7702")).toEqual(["22/04/2025"]);
    expect(closesOnFile("7704")).toEqual(["22/04/2025"]);
    const again = importAll([...OLD, refused, NEXT, other]);
    expect(again.held).toHaveLength(1);
    expect(again.accounts.every((a) => a.statements_imported === 0)).toBe(true);
    expect(importAll([...OLD, NEXT, other]).held).toBeUndefined();
  });

  it("holds a new plastic with no peso statement, and imports it when that arrives", () => {
    const dollars = statement({ last4: "7702", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 10, usd: true });
    const details = importAll([...OLD, dollars]);
    expect(details).toMatchObject({ applied: true, held: [{ card_last4: "7702", currency: "usd", why: "waits", notify: true }] });
    expect(closesOnFile("7701")).toHaveLength(2);
    const later = importAll([...OLD, dollars, NEXT]);
    expect(later.held).toBeUndefined();
    expect(resolveMasterAccountIdForImportCardLast4("7702")).toBe(resolveMasterAccountIdForImportCardLast4("7701"));
  });

  it("names two accounts that a statement arriving late proves to be one card", () => {
    const later = statement({ last4: "7702", from: "22/04/2025", close: "22/05/2025", before: 13000, billed: 100 });
    expect(importAll([OLD[0]!, later]).held).toBeUndefined();
    expect(resolveMasterAccountIdForImportCardLast4("7702")).not.toBe(resolveMasterAccountIdForImportCardLast4("7701"));
    const details = importAll([...OLD, NEXT, later]);
    expect(details.held).toBeUndefined();
    expect(details.split_cards).toMatchObject([{ older_last4: "7701", newer_last4: "7702", proven: true }]);
  });

  it("serves a card whose peso statement of a month is not on file: that month's bill is unknown, its cuota keeps its month", () => {
    const plan = { count: 3, total: 15000 };
    const pesos = (from: string, close: string, number: number) => statement({ last4: "7701", from, close, before: 0, billed: 5000, cuota: { number, ...plan } });
    const dollars = statement({ last4: "7701", from: "22/02/2025", close: "22/03/2025", before: 0, billed: 10, usd: true });
    expect(importAll([pesos("23/01/2025", "22/02/2025", 1), dollars, pesos("22/03/2025", "22/04/2025", 3)]).held).toBeUndefined();
    const id = resolveMasterAccountIdForImportCardLast4("7701")!;
    expect(db.prepare(`SELECT statement_period_month AS month FROM cc_installment_payments y JOIN cc_installment_purchases p ON p.id = y.purchase_id WHERE p.account_id = ? ORDER BY cuota_current`).all(id)).toEqual([
      { month: "2025-02" }, { month: "2025-03" }, { month: "2025-04" },
    ]);
    const card = creditCardInstallmentsResponse(id);
    const march = card.facturaciones!.find((f) => f.billing_month === "2025-03")!;
    expect(march).toMatchObject({ facturado_total: null, cuota_a_pagar: 5000 });
    expect(march.streams.map((st) => [st.currency, st.facturado])).toEqual([["clp", null], ["usd", 10]]);
    expect(card.facturaciones!.find((f) => f.billing_month === "2025-04")!.facturado_total).toBe(5000);
    for (const unit of ["clp", "usd"]) {
      const points = memberHistorialInUnit(card, unit, "2025-06-01");
      expect([unit, points.find((p) => p.month === "2025-03")!.facturado_total]).toEqual([unit, null]);
    }
    expect(ccBilledCuotasIdentity(id).filter((m) => m.unexplained !== 0)).toEqual([]);
  });
});
