import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { withAppMessageJob } from "../appMessages.js";
import { ccBilledCuotasIdentity } from "../ccBilledCuotasIdentity.js";
import { memberHistorialInUnit, mergeMembersInUnit } from "../creditCardGroupLedger.js";
import { buildCcGlanceForAccount } from "../ccGlance.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { applyCanonicalCardStatements, importCardStatements } from "../ccParsedStatementsApply.js";
import { resolveMasterAccountIdForImportCardLast4 } from "../ccConsolidatedCards.js";
import { clearAggregationCache } from "../cacheRegistry.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { db } from "../db.js";
import { updateAccountColorRgb } from "../entityColors.js";
import { parsedStatements } from "../test/parsedStatementRecords.js";
import { deleteTempCardMaster } from "../test/tempCardMaster.js";

/** The cards the imports below created, each import its own transaction as the receiver runs it. */
function deleteCreatedCards(): void {
  const ids = db.prepare(`SELECT account_id FROM credit_card_account_config WHERE card_last4 LIKE '770_'`).all() as { account_id: number }[];
  for (const r of ids) deleteTempCardMaster(r.account_id);
  db.prepare(`DELETE FROM app_messages WHERE title = 'Card accounts joined'`).run();
  // The months missing between the statements raised a notice on each card, the ones joined into another too, and a later
  // account can take the id of one that is gone.
  for (const table of ["app_messages", "condition_facts"]) {
    db.prepare(`DELETE FROM ${table} WHERE condition_key LIKE 'history-gaps:%' AND substr(condition_key, 14) NOT IN (SELECT CAST(id AS TEXT) FROM accounts)`).run();
  }
  clearAggregationCache();
}

type Bill = { last4: string; from: string; close: string; before: number; billed: number; product?: string; layout?: string; usd?: boolean; prints?: string; cuota?: { number: number; count: number; total: number } };

/** A facturación of one purchase: it bills `billed` and restates that the one before billed `before`. */
function statement({ last4, from, close, before, billed, product = "MASTER", layout = "wide_master_simple", usd = false, prints, cuota }: Bill): CardCanonicalStatement {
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
      ...(prints ? { origin_card_last4: prints } : {}),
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

  /** `s` billing a second purchase in cuotas beside its first, from another shop. */
  const andAnotherPurchase = (s: CardCanonicalStatement): CardCanonicalStatement => {
    const [line] = s.lines;
    const key = `${line!.document.line_id}|other`;
    return {
      ...s,
      header: { ...s.header, monto_facturado: s.header.monto_facturado! * 2 },
      lines: [line!, { ...line!, merchant: "VITEST OTHER SHOP", description: "VITEST OTHER SHOP", document: { ...line!.document, line_id: key, dedupe_key: key } }],
    };
  };

  it("joins by their cuotas two plastics whose link statement is not on file", () => {
    const plan = { count: 12, total: 60000 };
    const old = statement({ last4: "7705", from: "23/01/2025", close: "22/02/2025", before: 0, billed: 5000, cuota: { number: 1, ...plan } });
    // March, which billed 7777 and links the two plastics, is not on file.
    const next = statement({ last4: "7706", from: "22/03/2025", close: "22/04/2025", before: 7777, billed: 5000, cuota: { number: 3, ...plan } });
    expect(apply([old, next].map(andAnotherPurchase)).problems).toEqual([]);
    expect(resolveMasterAccountIdForImportCardLast4("7706")).toBe(resolveMasterAccountIdForImportCardLast4("7705"));
  });

  it("keeps apart two cards that share one purchase in cuotas: it can be split evenly between them", () => {
    const plan = { count: 12, total: 60000 };
    const one = statement({ last4: "7705", from: "23/01/2025", close: "22/02/2025", before: 0, billed: 5000, cuota: { number: 1, ...plan } });
    const other = statement({ last4: "7706", from: "22/03/2025", close: "22/04/2025", before: 7777, billed: 5000, cuota: { number: 3, ...plan } });
    expect(apply([one, other]).problems).toEqual([]);
    expect(resolveMasterAccountIdForImportCardLast4("7706")).not.toBe(resolveMasterAccountIdForImportCardLast4("7705"));
  });

  it("joins by their cuotas a third plastic to the last of the card's, though the first billed them too", () => {
    const plan = { count: 12, total: 60000 };
    const bill = (last4: string, from: string, close: string, before: number, number: number) =>
      andAnotherPurchase(statement({ last4, from, close, before, billed: 5000, cuota: { number, ...plan } }));
    // May, which links ·7707 to ·7706, is not on file.
    expect(apply([
      bill("7705", "23/01/2025", "22/02/2025", 0, 1),
      bill("7706", "22/02/2025", "22/03/2025", 10000, 2),
      bill("7707", "22/04/2025", "22/05/2025", 7777, 4),
    ]).problems).toEqual([]);
    const ids = ["7705", "7706", "7707"].map(resolveMasterAccountIdForImportCardLast4);
    expect(new Set(ids).size).toBe(1);
  });

  it("joins two plastics whose link statement is not on file when a statement of the new one prints the old one's movements", () => {
    const first = statement({ last4: "7706", from: "22/04/2025", close: "22/05/2025", before: 7777, billed: 5000 });
    const dollars = statement({ last4: "7706", from: "22/04/2025", close: "22/05/2025", before: 0, billed: 10, usd: true, prints: "7701" });
    expect(apply([...OLD, first, dollars]).problems).toEqual([]);
    expect(resolveMasterAccountIdForImportCardLast4("7706")).toBe(resolveMasterAccountIdForImportCardLast4("7701"));
  });

  it("takes an additional card a statement prints for no plastic of its own, nor a card that goes on billing for a replaced one", () => {
    const also = statement({ last4: "7705", from: "22/03/2025", close: "22/04/2025", before: 7777, billed: 100, prints: "7709" });
    const beside = statement({ last4: "7706", from: "22/02/2025", close: "22/03/2025", before: 7777, billed: 100, prints: "7701" });
    expect(apply([...OLD, also, beside]).problems).toEqual([]);
    expect(new Set(["7701", "7705", "7706"].map(resolveMasterAccountIdForImportCardLast4)).size).toBe(3);
    expect(resolveMasterAccountIdForImportCardLast4("7709")).toBeNull();
  });

  it("refuses a plastic whose bill continues one card and whose movements are another's", () => {
    const other = statement({ last4: "7705", from: "22/02/2025", close: "22/03/2025", before: 0, billed: 300 });
    const next = statement({ last4: "7706", from: "22/03/2025", close: "22/04/2025", before: 300, billed: 100, prints: "7701" });
    expect(apply([...OLD, other, next]).problems[0]).toMatch(/continues ·7705 and its statements print the movements of ·7701/);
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

  it("gives a card the same key and colour whichever of its plastics came first", () => {
    const identity = () => db.prepare(`SELECT import_key, color_rgb FROM accounts WHERE id = ?`).get(resolveMasterAccountIdForImportCardLast4("7703")) as { import_key: string; color_rgb: string };
    const newer = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 12000, billed: 13000 });
    importAll([...OLD, newer]);
    const together = identity();
    deleteCreatedCards();
    importAll([newer]);
    const newerAlone = identity();
    expect(newerAlone.import_key).not.toBe(together.import_key);
    // On some other default, so that the re-key shows it deals the colour again.
    db.prepare(`UPDATE accounts SET color_rgb = '1,1,1', default_color_rgb = '1,1,1' WHERE import_key = ?`).run(newerAlone.import_key);
    importAll([...OLD, newer]);
    expect(identity()).toEqual(together);
  });

  it("keeps the colour a person gave a card a document re-keys, also when it is the default itself", () => {
    const newer = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 12000, billed: 13000 });
    importAll([newer]);
    const card = resolveMasterAccountIdForImportCardLast4("7703");
    if (card == null) throw new Error("no card for the synthetic plastic");
    const stored = () => db.prepare(`SELECT import_key, color_rgb FROM accounts WHERE id = ?`).get(card) as { import_key: string; color_rgb: string };
    const before = stored();
    updateAccountColorRgb(card, before.color_rgb);
    importAll([...OLD, newer]);
    expect(stored().import_key).not.toBe(before.import_key);
    expect(stored().color_rgb).toBe(before.color_rgb);
  });

  it("joins two accounts that a statement arriving late proves to be one card, and keeps what a person filed on them", () => {
    const later = statement({ last4: "7702", from: "22/04/2025", close: "22/05/2025", before: 13000, billed: 100 });
    expect(importAll([OLD[0]!, later]).held).toBeUndefined();
    expect(resolveMasterAccountIdForImportCardLast4("7702")).not.toBe(resolveMasterAccountIdForImportCardLast4("7701"));
    const line = db.prepare(`SELECT l.id, l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.card_last4 = '7702'`).get() as { id: number; flow_id: number };
    const gone = resolveMasterAccountIdForImportCardLast4("7702")!;
    const category = (db.prepare(`SELECT id FROM cc_expense_categories ORDER BY id LIMIT 1`).get() as { id: number }).id;
    db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id) VALUES (?, ?, ?)`).run(line.flow_id, gone, category);
    db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'vitest note')`).run(line.flow_id, gone);

    const details = importAll([...OLD, NEXT, later]);
    expect(details.held).toBeUndefined();
    expect(details.split_cards).toBeUndefined();
    const id = resolveMasterAccountIdForImportCardLast4("7701")!;
    expect(resolveMasterAccountIdForImportCardLast4("7702")).toBe(id);
    expect(card(id)).toEqual({ name: "Santander ·7702", import_key: "credit_card_master|santander|7701", card_last4: "7701", issuer: "santander" });
    expect(card(gone)).toBeUndefined();
    expect(db.prepare(`SELECT flow_id FROM cc_statement_lines WHERE id = ?`).get(line.id)).toEqual({ flow_id: line.flow_id });
    expect(db.prepare(`SELECT account_id, category_id FROM flow_categories WHERE flow_id = ?`).get(line.flow_id)).toEqual({ account_id: id, category_id: category });
    expect(db.prepare(`SELECT account_id, notes FROM flow_notes WHERE flow_id = ?`).get(line.flow_id)).toEqual({ account_id: id, notes: "vitest note" });
  });

  it("joins three accounts of one card once the statements between them arrive, and says so", () => {
    const bill = (last4: string, from: string, close: string, before: number, billed: number) => statement({ last4, from, close, before, billed });
    const chain = [
      bill("7701", "23/01/2025", "22/02/2025", 0, 100),
      bill("7701", "22/02/2025", "22/03/2025", 100, 200),
      bill("7702", "22/03/2025", "22/04/2025", 200, 300),
      bill("7702", "22/04/2025", "22/05/2025", 300, 400),
      bill("7703", "22/05/2025", "22/06/2025", 400, 500),
    ];
    const last4s = ["7701", "7702", "7703"];
    const told = () => (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE title = 'Card accounts joined'`).get() as { n: number }).n;
    // Each plastic's first import has no statement that continues another's.
    importAll([chain[0]!, chain[3]!]);
    importAll([chain[0]!, chain[4]!]);
    expect(new Set(last4s.map(resolveMasterAccountIdForImportCardLast4)).size).toBe(3);
    const before = told();
    expect(importAll(chain).split_cards).toBeUndefined();
    expect(new Set(last4s.map(resolveMasterAccountIdForImportCardLast4)).size).toBe(1);
    expect(told()).toBe(before + 1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  describe("what a join asks of a person", () => {
    const chain = () => [
      statement({ last4: "7701", from: "23/01/2025", close: "22/02/2025", before: 0, billed: 100 }),
      statement({ last4: "7701", from: "22/02/2025", close: "22/03/2025", before: 100, billed: 200 }),
      statement({ last4: "7702", from: "22/03/2025", close: "22/04/2025", before: 200, billed: 300 }),
      statement({ last4: "7702", from: "22/04/2025", close: "22/05/2025", before: 300, billed: 400 }),
      statement({ last4: "7703", from: "22/05/2025", close: "22/06/2025", before: 400, billed: 500 }),
    ];
    const unread = () => db.prepare(`SELECT COUNT(*) FROM app_messages WHERE title = 'Card accounts joined' AND kind = 'notification' AND read_at IS NULL`).pluck().get();
    const kinds = () => db.prepare(`SELECT kind FROM app_messages WHERE title = 'Card accounts joined'`).pluck().all();
    const arrivals = [[0, 3, 4], [4, 0, 3], [3, 4, 0], [4, 3, 0, 2]];
    afterEach(() => {
      vi.useRealTimers();
      clearAggregationCache();
    });

    /** The first statements of `order`, each in a run of its own, then every statement on file. */
    const importInOrder = (order: readonly number[], today: string) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${today}T15:00:00Z`) });
      clearAggregationCache();
      order.forEach((_, i) => importAll(order.slice(0, i + 1).map((n) => chain()[n]!)));
      importAll(chain());
      expect(new Set(["7701", "7702", "7703"].map(resolveMasterAccountIdForImportCardLast4)).size).toBe(1);
    };

    it.each(arrivals)("asks nothing for a plastic replaced long ago, whatever came first (%s, %s, %s)", (...order) => {
      importInOrder(order, "2026-06-30");
      expect(unread()).toBe(0);
    });

    it("leaves the join of a plastic replaced lately unread", () => {
      importInOrder([0, 3, 4], "2025-07-01");
      expect(unread()).toBe(1);
    });

    it("only logs the join of accounts its own run made", () => {
      const started = new Date(Date.now() - 1000).toISOString();
      const job = db
        .prepare(`INSERT INTO jobs (kind, status, lease_ms, enqueued_by, reason, created_at, started_at) VALUES ('vitest', 'done', 1, 'vitest', 'vitest', ?, ?) RETURNING id`)
        .pluck()
        .get(started, started) as number;
      try {
        withAppMessageJob(job, () => {
          importAll([chain()[0]!]);
          importAll([chain()[0]!, chain()[3]!]);
          importAll(chain());
        });
        expect(kinds()).toEqual(["log"]);
      } finally {
        db.prepare(`DELETE FROM app_messages WHERE job_id = ?`).run(job);
        db.prepare(`DELETE FROM jobs WHERE id = ?`).run(job);
      }
    });
  });

  it("does not join by itself two accounts whose only link is that both billed nothing", () => {
    const idle = statement({ last4: "7705", from: "22/02/2025", close: "22/03/2025", before: 0, billed: 0 });
    const next = statement({ last4: "7706", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 100 });
    importAll([next]);
    importAll([idle]);
    expect(importAll([idle, next]).report.join("\n")).toMatch(/keep accounts .* both billed nothing/);
    expect(resolveMasterAccountIdForImportCardLast4("7705")).not.toBe(resolveMasterAccountIdForImportCardLast4("7706"));
  });

  it("does not join by itself an account that also holds a plastic of no such card", () => {
    const later = statement({ last4: "7702", from: "22/04/2025", close: "22/05/2025", before: 13000, billed: 100 });
    importAll([OLD[0]!, later]);
    const newer = resolveMasterAccountIdForImportCardLast4("7702")!;
    // A plastic filed there earlier, whose statements say it is another card.
    db.prepare(`INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, card_last4, currency) VALUES (?, 'A', 'vitest 7708.pdf', '22/01/2024', '7708', 'clp')`).run(newer);
    const details = importAll([...OLD, NEXT, later]);
    expect(details.report.join("\n")).toMatch(/also holds ·7708/);
    expect(details.split_cards).toMatchObject([{ older_last4: "7701", newer_last4: "7702", proven: true }]);
    expect(resolveMasterAccountIdForImportCardLast4("7702")).toBe(newer);
  });

  it("asks about an account that may have been replaced until it is known to owe nothing", () => {
    const later = statement({ last4: "7702", from: "22/04/2025", close: "22/05/2025", before: 13000, billed: 100 });
    // The older card's statements stopped long ago, and nothing says its last bill was paid.
    expect(importAll([OLD[0]!, later]).split_cards).toMatchObject([{ older_last4: "7701", newer_last4: "7702", proven: false }]);
  });

  const misread = (s: CardCanonicalStatement): CardCanonicalStatement => ({ ...s, header: { ...s.header, monto_facturado: 77777 } });

  it("fails the step when many statements are refused, and keeps what could be imported", () => {
    const months = ["02", "03", "04", "05", "06", "07", "08"];
    const bad = months.slice(1).map((m, i) =>
      misread(statement({ last4: "7701", from: `22/${months[i]}/2025`, close: `22/${m}/2025`, before: 0, billed: 5000 }))
    );
    const details = importAll([...bad, other]);
    expect(details.applied).toBe(true);
    expect(details.held).toHaveLength(6);
    expect(details.problems).toHaveLength(1);
    expect(details.problems[0]).toMatch(/^6 card statements are refused; the first: 2025-03-22/);
    expect(closesOnFile("7704")).toHaveLength(1);
  });

  it("fails the step when nothing at all can be imported", () => {
    const details = importAll([misread(OLD[0]!)]);
    expect(details).toMatchObject({ applied: false, held: [{ why: "refused" }] });
    expect(details.problems[0]).toMatch(/^1 card statements are refused and none is imported/);
  });

  it("makes no account of a new plastic whose peso statement is refused, and imports both once it is read right", () => {
    const pesos = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 5000 });
    const dollars = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 10, usd: true });
    const details = importAll([...OLD, misread(pesos), dollars, other]);
    expect(details.held!.map((h) => [h.currency, h.why]).sort()).toEqual([["clp", "refused"], ["usd", "waits"]]);
    expect(resolveMasterAccountIdForImportCardLast4("7703")).toBeNull();
    expect(importAll([...OLD, pesos, dollars, other]).held).toBeUndefined();
    expect(closesOnFile("7703")).toHaveLength(2);
  });

  it("imports a new plastic's dollar statement older than its first peso one, though another statement is refused", () => {
    const dollars = statement({ last4: "7703", from: "22/02/2025", close: "22/03/2025", before: 0, billed: 10, usd: true });
    const pesos = statement({ last4: "7703", from: "22/03/2025", close: "22/04/2025", before: 0, billed: 5000 });
    const details = importAll([dollars, pesos, ...OLD, refused]);
    expect(details.held).toMatchObject([{ close: "2025-03-23", why: "refused" }]);
    expect(closesOnFile("7703").sort()).toEqual(["22/03/2025", "22/04/2025"]);
  });

  it("puts a card in Pasivos when the plastic it replaced has its statement refused", () => {
    const old = { ...OLD[1]!, lines: OLD[1]!.lines.map((l) => ({ ...l, amount: 1 })) };
    const details = importAll([old, NEXT, other]);
    expect(details.held).toMatchObject([{ card_last4: "7701", why: "refused" }]);
    const id = resolveMasterAccountIdForImportCardLast4("7702");
    expect(db.prepare(`SELECT COUNT(*) AS n FROM liability_group_items WHERE account_id = ?`).get(id)).toEqual({ n: 1 });
    expect(importAll([OLD[1]!, NEXT, other]).held).toBeUndefined();
    expect(resolveMasterAccountIdForImportCardLast4("7701")).toBe(id);
  });

  it("says a previous bill is incomplete when only its dollar statement is on file", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-26T15:00:00Z") });
    try {
      const dollars = statement({ last4: "7701", from: "22/09/2026", close: "22/10/2026", before: 0, billed: 10, usd: true });
      importAll([dollars, statement({ last4: "7701", from: "22/11/2026", close: "22/12/2026", before: 1, billed: 5000 })]);
      const { previous } = buildCcGlanceForAccount(resolveMasterAccountIdForImportCardLast4("7701")!)!;
      expect(previous).toMatchObject({ billing_month: "2026-10", incomplete: true, owed: [{ currency: "usd", amount: 10 }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves a card whose peso statement of a month is not on file: that month shows the part known and says so, its cuota keeps its month", () => {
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
    const part = march.streams.find((st) => st.currency === "usd")!.billing_amount!;
    expect(march).toMatchObject({ facturado_total: part, facturado_incomplete: true, cuota_a_pagar: 5000 });
    expect(part).toBeGreaterThan(0);
    expect(march.streams.map((st) => [st.currency, st.facturado])).toEqual([["clp", null], ["usd", 10]]);
    const april = card.facturaciones!.find((f) => f.billing_month === "2025-04")!;
    expect([april.facturado_total, april.facturado_incomplete]).toEqual([5000, undefined]);
    for (const unit of ["clp", "usd"]) {
      const points = memberHistorialInUnit(card, unit, "2025-06-01");
      expect([unit, points.find((p) => p.month === "2025-03")]).toEqual([unit, expect.objectContaining({ facturado_total: unit === "usd" ? 10 : part, facturado_incomplete: true })]);
    }
    const detalle = card.billing_detail_by_month!.find((d) => d.billing_month === "2025-03")!;
    expect(detalle.facturado_incomplete).toBe(true);
    expect(detalle.total_facturado).toBeGreaterThan(0);
    // A group adds up the cards it knows and says one is missing.
    const known = { ...card, facturaciones: card.facturaciones!.filter((f) => f.billing_month !== "2025-03") };
    const complete = {
      ...known,
      facturaciones: [...known.facturaciones, { ...march, facturado_incomplete: undefined, facturado_total: 7000, streams: march.streams.map((s) => ({ ...s, facturado: s.currency === "clp" ? 7000 : null, billing_amount: s.currency === "clp" ? 7000 : null })) }],
      billing_detail_by_month: card.billing_detail_by_month!.map(({ facturado_incomplete: _i, ...d }) => (d.billing_month === "2025-03" ? { ...d, total_facturado: 7000 } : d)),
      historial_chart: card.historial_chart!.map(({ facturado_incomplete: _i, ...p }) => (p.month === "2025-03" ? { ...p, facturado_rest: 7000, other_streams_total: null, other_streams: null, facturado_total: 7000 } : p)),
    };
    const group = mergeMembersInUnit([card, complete], "clp", "2025-06-01");
    expect(group.historial_chart!.find((p) => p.month === "2025-03")).toMatchObject({ facturado_total: 7000 + part, facturado_incomplete: true });
    expect(group.facturaciones!.find((f) => f.billing_month === "2025-03")).toMatchObject({ facturado_total: 7000 + part, facturado_incomplete: true });
    expect(group.billing_detail_by_month!.find((d) => d.billing_month === "2025-03")).toMatchObject({ total_facturado: 7000 + detalle.total_facturado!, facturado_incomplete: true });
    expect(group.historial_chart!.find((p) => p.month === "2025-04")!.facturado_incomplete).toBeUndefined();
    expect(ccBilledCuotasIdentity(id).filter((m) => m.unexplained !== 0)).toEqual([]);
  });

  it("does not take a peso statement on file that states no total for one that is missing", () => {
    const close = { last4: "7701", from: "22/02/2025", close: "22/03/2025", before: 0 };
    importAll([statement({ ...close, billed: 5000 }), statement({ ...close, billed: 10, usd: true })]);
    const id = resolveMasterAccountIdForImportCardLast4("7701")!;
    const pesos = db.prepare(`SELECT id FROM cc_statements WHERE account_id = ? AND currency = 'clp'`).get(id) as { id: number };
    db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id = ?`).run(pesos.id);
    db.prepare(`UPDATE cc_statements SET monto_facturado_minor = NULL WHERE id = ?`).run(pesos.id);
    const card = creditCardInstallmentsResponse(id);
    const row = card.facturaciones!.find((f) => f.billing_month === "2025-03")!;
    expect(row.streams.map((st) => [st.currency, st.facturado])).toEqual([["clp", null], ["usd", 10]]);
    expect(row.facturado_total).toBeGreaterThan(0);
    const marked = [...card.facturaciones!, ...card.billing_detail_by_month!, ...card.historial_chart!].filter((r) => r.facturado_incomplete);
    expect(marked).toEqual([]);
  });
});
