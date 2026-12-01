import { parsedStatements, type ParsedRecord } from "./test/parsedStatementRecords.js";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { importCcStatementsMerge } from "./ccStatementsImport.js";
import { replaceStatementLines } from "./cards/lineWrites.js";
import { importStatementDocuments } from "./cards/statementLinePlanApply.js";
import { statementKeysOf } from "./ccInstallmentLedgerMerge.js";
import type { CardCanonicalStatement } from "nw-tracker-contracts";

/**
 * A statement document's import: as the corpus import runs it (restating its stored copy), or, with
 * `replace: false`, as an upload of another copy runs it (its lines against the ones on file).
 */
function importStatements(accountId: number, statements: CardCanonicalStatement[], opts: { replace?: boolean } = {}) {
  return opts.replace === false
    ? importStatementDocuments(accountId, statements).statements
    : replaceStatementLines(accountId, statements, { replaceStatementKeys: statementKeysOf(statements) }).statements;
}
import { overrideFxDaily } from "./test/fxDailyFixture.js";
import { getVitestSantanderCcMasterAccountId, wipeVitestCcFixtureData } from "./test/vitestDbSeed.js";

function row(overrides: Partial<ParsedRecord>): ParsedRecord {
  return {
    card_group: "A",
    source_pdf: "test-clp.pdf",
    statement_date: "01/06/2024",
    period_from: "21/05/2024",
    period_to: "20/06/2024",
    pay_by: "10/07/2024",
    card_last4: "4141",
    card_product: "",
    parser_layout: "compact",
    currency: "clp",
    // No printed totals: the import reconcile gate has nothing to hold these lines to.
    statement_saldo_anterior: "",
    statement_abono: "",
    statement_compras_cargos: "",
    statement_deuda_total: "",
    statement_monto_facturado: "",
    transaction_date: "15/06/2024",
    posting_date: "",
    place: "",
    merchant: "TEST CLP",
    description_merged: "TEST CLP",
    amount_orig: "",
    orig_currency: "",
    amount_clp: "100",
    amount_usd: "",
    installment_flag: "false",
    row_id: "1",
    raw_line: "",
    ...overrides,
  };
}

describe("statement import: CLP vs USD", () => {
  it("keeps separate statements for same close date when currency differs", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id IN (
      SELECT id FROM cc_statements WHERE account_id = ?
    )`).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);

    const clp = row({
      source_pdf: "2024-06-20 estado de cuenta tarjeta 4141.pdf",
      merchant: "CLP ONLY",
      row_id: "clp-1",
    });
    const usd = row({
      source_pdf: "2024-06-20 estado de cuenta tarjeta usd 4141.pdf",
      currency: "usd",
      parser_layout: "international_usd",
      merchant: "USD ONLY",
      amount_clp: "",
      amount_usd: "50,00",
      row_id: "usd-1",
    });

    // The dollar statement's facturado is billed in pesos at the stored rate before its pay-by.
    const restoreFx = overrideFxDaily([["2024-06-20", 950]]);
    try {
      importStatements(accountId, parsedStatements([clp]));
      importStatements(accountId, parsedStatements([usd]));
    } finally {
      restoreFx();
    }

    const stmts = db
      .prepare(
        `SELECT currency, source_pdf FROM cc_statements WHERE account_id = ? ORDER BY currency`
      )
      .all(accountId) as { currency: string; source_pdf: string }[];

    expect(stmts).toHaveLength(2);
    expect(stmts.map((s) => s.currency).sort()).toEqual(["clp", "usd"]);
    expect(stmts.find((s) => s.currency === "clp")?.source_pdf).toBe(
      "2024-06-20 estado de cuenta tarjeta 4141.pdf"
    );
    expect(stmts.find((s) => s.currency === "usd")?.source_pdf).toBe(
      "2024-06-20 estado de cuenta tarjeta usd 4141.pdf"
    );
  });
});

describe("statement import: fuzzy dedup", () => {
  it("skips re-import when merchant is truncated but date+amount+stem match (METLIFE case)", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    db.prepare(
      `DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`
    ).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);

    const firstImport = row({
      merchant: "TOKU *METLIFE HIPOTE",
      amount_clp: "1795575",
      transaction_date: "11/06/2025",
      row_id: "met-1",
    });
    const secondImport = row({
      merchant: "TOKU *METLIFE HIPOTECAR,SANTIAGO",
      amount_clp: "1795575",
      transaction_date: "11/06/2025",
      row_id: "met-2",
    });

    const r1 = importStatements(accountId, parsedStatements([firstImport]));
    expect(r1.linesInserted).toBe(1);

    const r2 = importStatements(accountId, parsedStatements([secondImport]), { replace: false });
    expect(r2.linesInserted).toBe(0);
    expect(r2.linesSkippedFuzzyDuplicate).toBe(1);

    const count = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM cc_statement_lines l
           JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`
        )
        .get(accountId) as { n: number }
    ).n;
    expect(count).toBe(1);
  });
});

describe("statement import: same-statement lines", () => {
  it("keeps two lines one statement prints, even when their merchants fuzzy-match", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    db.prepare(
      `DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`
    ).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);

    const a = row({ merchant: "CAFE DEMO", amount_clp: "890", transaction_date: "08/06/2024", row_id: "cafe-1" });
    const b = row({
      merchant: "CAFE DEMO LAS CONDES",
      amount_clp: "890",
      transaction_date: "08/06/2024",
      row_id: "cafe-2",
    });
    const r = importStatements(accountId, parsedStatements([a, b]));
    expect(r.linesInserted).toBe(2);
    expect(r.linesSkippedFuzzyDuplicate).toBe(0);
  });
});

describe("statement import vs open web-paste bucket", () => {
  // A bucket line the statement bills is no duplicate of its line: the statement restates it, so
  // the purchase stays on its row and the statement's figures win.
  function wipe(accountId: number): void {
    db.prepare(
      `DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`
    ).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
  }

  it("restates a fuzzy web-paste twin (truncated merchant) as the PDF row", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    wipe(accountId);

    const paste = row({
      source_pdf: "import:web-paste|open|2025-06|clp",
      statement_date: "20/06/2025",
      merchant: "TOKU *METLIFE HIPOTE",
      amount_clp: "753333",
      transaction_date: "11/06/2025",
      statement_monto_facturado: "",
      row_id: "wp-fuzzy-1",
    });
    const rPaste = importCcStatementsMerge(accountId, parsedStatements([paste]));
    expect(rPaste.linesInserted).toBe(1);

    const pdf = row({
      source_pdf: "2025-06-23 estado de cuenta tarjeta 4141.pdf",
      statement_date: "23/06/2025",
      period_from: "24/05/2025",
      period_to: "23/06/2025",
      pay_by: "10/07/2025",
      merchant: "TOKU *METLIFE HIPOTECAR,SANTIAGO",
      amount_clp: "753333",
      transaction_date: "11/06/2025",
      row_id: "pdf-fuzzy-1",
    });
    const rPdf = importStatements(accountId, parsedStatements([pdf]));
    expect(rPdf.linesSkippedFuzzyDuplicate).toBe(0);
    expect(rPdf.linesInserted).toBe(0);
    expect(rPdf.linesRestated).toBe(1);
    expect(db.prepare(`SELECT l.merchant FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ?`).all(accountId)).toEqual([
      { merchant: "TOKU *METLIFE HIPOTECAR,SANTIAGO" },
    ]);
  });

  it("restates an identical-key web-paste twin as the PDF row", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    wipe(accountId);

    const paste = row({
      source_pdf: "import:web-paste|open|2025-06|clp",
      statement_date: "20/06/2025",
      merchant: "EXPRESS LYON, SANTIAGO",
      amount_clp: "19310",
      transaction_date: "06/06/2025",
      statement_monto_facturado: "",
      row_id: "wp-key-1",
    });
    importCcStatementsMerge(accountId, parsedStatements([paste]));

    const pdf = row({
      source_pdf: "2025-06-23 estado de cuenta tarjeta 4141.pdf",
      statement_date: "23/06/2025",
      period_from: "24/05/2025",
      period_to: "23/06/2025",
      pay_by: "10/07/2025",
      merchant: "EXPRESS LYON, SANTIAGO",
      amount_clp: "19310",
      transaction_date: "06/06/2025",
      row_id: "pdf-key-1",
    });
    const rPdf = importStatements(accountId, parsedStatements([pdf]));
    expect(rPdf.linesSkippedDuplicate).toBe(0);
    expect(rPdf.linesInserted).toBe(0);
    expect(rPdf.linesRestated).toBe(1);
  });

  it("web-paste imports still dedupe against PDF statement lines (reverse direction)", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    wipe(accountId);

    const pdf = row({
      source_pdf: "2025-06-23 estado de cuenta tarjeta 4141.pdf",
      statement_date: "23/06/2025",
      period_from: "24/05/2025",
      period_to: "23/06/2025",
      pay_by: "10/07/2025",
      merchant: "EXPRESS LYON, SANTIAGO",
      amount_clp: "19310",
      transaction_date: "06/06/2025",
      row_id: "pdf-rev-1",
    });
    importStatements(accountId, parsedStatements([pdf]));

    const paste = row({
      source_pdf: "import:web-paste|open|2025-06|clp",
      statement_date: "20/06/2025",
      merchant: "EXPRESS LYON, SANTIAGO",
      amount_clp: "19310",
      transaction_date: "06/06/2025",
      statement_monto_facturado: "",
      row_id: "wp-rev-1",
    });
    const rPaste = importCcStatementsMerge(accountId, parsedStatements([paste]));
    expect(rPaste.linesInserted).toBe(0);
    expect(rPaste.linesSkippedDuplicate).toBe(1);
  });
});

describe("statement import: origin currency", () => {
  // The parser writes MONTO MONEDA ORIGEN as printed and never a currency; the import labels it.
  const usdLine = (overrides: Partial<ParsedRecord>): ParsedRecord =>
    row({
      source_pdf: "2031-03-20 estado de cuenta tarjeta usd 4141.pdf",
      statement_date: "20/03/2031",
      period_from: "21/02/2031",
      period_to: "20/03/2031",
      pay_by: "10/04/2031",
      currency: "usd",
      parser_layout: "international_usd",
      transaction_date: "14/03/2031",
      amount_clp: "",
      statement_monto_facturado: "",
      ...overrides,
    });

  it("stores the printed origin and labels it from the amounts and the day's fx", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    db.prepare(
      `DELETE FROM cc_statement_lines WHERE statement_id IN (SELECT id FROM cc_statements WHERE account_id = ?)`
    ).run(accountId);
    db.prepare(`DELETE FROM cc_statements WHERE account_id = ?`).run(accountId);
    const restoreFx = overrideFxDaily([["2031-03-14", 950]]);
    try {
      importStatements(
        accountId,
        parsedStatements([
          // Pesos from a GB-coded merchant: the old reader stored 18,25 and called it pounds.
          usdLine({ merchant: "TIENDA PESOS", country: "GB", amount_orig: "18.250,00", amount_usd: "19,21", row_id: "o-1" }),
          usdLine({ merchant: "TIENDA DOLARES", country: "US", amount_orig: "4,25", amount_usd: "4,25", row_id: "o-2" }),
          usdLine({ merchant: "TIENDA REALES", country: "BR", amount_orig: "15,00", amount_usd: "2,90", row_id: "o-3" }),
          usdLine({ merchant: "ABONO DE DIVISAS", country: "CH", amount_orig: "0,00", amount_usd: "-30,00", row_id: "o-4" }),
        ])
      );
    } finally {
      restoreFx();
    }
    const stored = db
      .prepare(
        `SELECT l.merchant, l.amount_orig, l.orig_currency FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? ORDER BY l.id`
      )
      .all(accountId);
    expect(stored).toEqual([
      { merchant: "TIENDA PESOS", amount_orig: 18250, orig_currency: "clp" },
      { merchant: "TIENDA DOLARES", amount_orig: 4.25, orig_currency: "usd" },
      { merchant: "TIENDA REALES", amount_orig: 15, orig_currency: null },
      { merchant: "ABONO DE DIVISAS", amount_orig: 0, orig_currency: null },
    ]);
  });

  it("refuses a record that carries a currency label (a producer older than the rule)", () => {
    const accountId = getVitestSantanderCcMasterAccountId();
    if (accountId == null) return;
    expect(() =>
      importStatements(
        accountId,
        parsedStatements([usdLine({ merchant: "CON ETIQUETA", amount_orig: "5,00", amount_usd: "4,95", orig_currency: "CLP", row_id: "o-5" })])
      )
    ).toThrow(/labeled on import/);
  });
});

afterAll(() => {
  wipeVitestCcFixtureData();
});
