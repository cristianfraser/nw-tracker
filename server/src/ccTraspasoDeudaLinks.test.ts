import { minorAmountSql } from "./moneySql.js";
import { afterEach, describe, expect, it } from "vitest";
import { postCloseLiveBalanceAdjustmentFrame } from "./ccBillingBalances.js";
import { ccTraspasoLinkedFrameByOtherStreamLineId, computeCcTraspasoDeudaPairsForAccount, relinkCcTraspasoDeudaLinksForAccount } from "./ccTraspasoDeudaLinks.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { VITEST_SANTANDER_CC_MASTER_NOTES } from "./test/vitestDbSeed.js";

/**
 * A traspaso de deuda is one reclassification recorded as two statement lines (USD abono +
 * CLP cargo of the same facturación). The link stores the bank's hard conversion so the
 * owed walk values the pair as exactly net-zero — never an fx estimate.
 */
describe("ccTraspasoDeudaLinks", () => {
  const createdStatements: number[] = [];
  let fixtureAccountId: number | null = null;

  afterEach(() => {
    for (const sid of createdStatements.splice(0)) {
      db.prepare(`DELETE FROM cc_statement_lines WHERE statement_id = ?`).run(sid);
      db.prepare(`DELETE FROM cc_statements WHERE id = ?`).run(sid);
    }
    if (fixtureAccountId != null) {
      db.prepare(`DELETE FROM cc_traspaso_deuda_links WHERE account_id = ?`).run(fixtureAccountId);
      fixtureAccountId = null;
    }
  });

  function masterId(): number | null {
    const row = db
      .prepare(`SELECT id FROM accounts WHERE notes = ?`)
      .get(VITEST_SANTANDER_CC_MASTER_NOTES) as { id: number } | undefined;
    fixtureAccountId = row?.id ?? null;
    return fixtureAccountId;
  }

  function newStatement(
    accountId: number,
    statementDate: string,
    currency: "clp" | "usd",
    sourcePdf = `vitest-traspaso-${currency}.pdf`
  ): number {
    db.prepare(
      `INSERT INTO cc_statements (account_id, card_group, source_pdf, statement_date, period_from, period_to, currency)
       VALUES (?, ?, ?, ?, '27/07/2026', ?, ?)`
    ).run(accountId, `vitest-${currency}`, sourcePdf, statementDate, statementDate, currency);
    const sid = (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
    createdStatements.push(sid);
    return sid;
  }

  function addLine(
    statementId: number,
    txnIso: string,
    merchant: string,
    amounts: { clp?: number; usd?: number }
  ): number {
    db.prepare(
      `INSERT INTO cc_statement_lines (statement_id, merchant, amount_minor, currency, installment_flag, transaction_date, dedupe_key)
       VALUES (?, ?, ?, ?, 0, ?, ?)`
    ).run(
      statementId,
      merchant,
      amounts.usd != null ? toMinorIn(amounts.usd, "usd") : (amounts.clp ?? 0),
      amounts.usd != null ? "usd" : "clp",
      txnIso,
      `vitest-tras-${statementId}-${merchant}-${amounts.clp ?? amounts.usd}`
    );
    return (db.prepare(`SELECT last_insert_rowid() AS id`).get() as { id: number }).id;
  }

  function addPair(accountId: number, statementDate: string, txnIso: string) {
    const clpStmt = newStatement(accountId, statementDate, "clp");
    const usdStmt = newStatement(accountId, statementDate, "usd");
    const clpLineId = addLine(clpStmt, txnIso, "TRASPASO A DEUDA NACIONAL", { clp: 202_472 });
    const usdLineId = addLine(usdStmt, txnIso, "TRASPASO DE DEUDA INTERNACIO", { usd: -181.3 });
    return { clpLineId, usdLineId };
  }

  it("pairs one CLP and one USD leg per statement close and stores the hard conversion", () => {
    const id = masterId();
    if (id == null) return;
    const { clpLineId, usdLineId } = addPair(id, "20/08/2026", "2026-08-09");

    const pairs = computeCcTraspasoDeudaPairsForAccount(id);
    expect(pairs).toEqual([
      {
        statement_date: "20/08/2026",
        to_line_id: clpLineId,
        to_currency: "clp",
        to_amount: 202_472,
        from_line_id: usdLineId,
        from_currency: "usd",
        from_amount: 181.3,
      },
    ]);

    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 1 });
    // Relink is a derived-state rebuild — a second run keeps exactly one row.
    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 1 });
    expect(ccTraspasoLinkedFrameByOtherStreamLineId(id, "usd", "clp", () => null)).toEqual(new Map([[usdLineId, 202_472]]));
  });

  it("keeps the links on file when the same pairs are found again, and rewrites one that changed", () => {
    const id = masterId();
    if (id == null) return;
    const { clpLineId, usdLineId } = addPair(id, "20/08/2026", "2026-08-09");
    relinkCcTraspasoDeudaLinksForAccount(id);
    const linkRow = () =>
      db.prepare(`SELECT id, to_line_id, from_line_id, ${minorAmountSql("to_amount_minor", "to_currency")} AS to_amount FROM cc_traspaso_deuda_links WHERE account_id = ?`).all(id);
    const onFile = linkRow();
    expect(onFile).toHaveLength(1);

    const floor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM mark_input_changes`).get() as { id: number }).id;
    const logged = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM mark_input_changes WHERE id > ? AND source = 'cc_traspaso_deuda_links'`).get(floor) as { n: number }).n;
    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 1 });
    expect(logged()).toBe(0);
    expect(linkRow()).toEqual(onFile);

    // The bank's conversion moved (within the rate tolerance): the stale link is replaced.
    db.prepare(`UPDATE cc_statement_lines SET amount_minor = 170000 WHERE id = ?`).run(clpLineId);
    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 1 });
    expect(logged()).toBeGreaterThan(0);
    expect(linkRow()).toEqual([expect.objectContaining({ from_line_id: usdLineId, to_line_id: clpLineId, to_amount: 170_000 })]);
  });

  it("nets a linked pair to exactly zero in the post-close walk", () => {
    const id = masterId();
    if (id == null) return;
    addPair(id, "20/08/2026", "2026-07-29");
    relinkCcTraspasoDeudaLinksForAccount(id);

    expect(postCloseLiveBalanceAdjustmentFrame(id, "2026-07-26", "2026-07-31")).toBe(0);
  });

  it("leaves a lone leg unlinked while the other currency's statement is not on file, and links it when it comes", () => {
    const id = masterId();
    if (id == null) return;
    const usdStmt = newStatement(id, "20/08/2026", "usd");
    const usdLineId = addLine(usdStmt, "2026-08-09", "TRASPASO DE DEUDA INTERNACIO", { usd: -181.3 });
    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 0 });

    const clpLineId = addLine(newStatement(id, "20/08/2026", "clp"), "2026-08-09", "TRASPASO A DEUDA NACIONAL", { clp: 202_472 });
    expect(computeCcTraspasoDeudaPairsForAccount(id)).toMatchObject([{ to_line_id: clpLineId, from_line_id: usdLineId }]);
  });

  it("throws on a lone leg when both statements are on file", () => {
    const id = masterId();
    if (id == null) return;
    newStatement(id, "20/08/2026", "clp");
    const usdStmt = newStatement(id, "20/08/2026", "usd");
    addLine(usdStmt, "2026-08-09", "TRASPASO DE DEUDA INTERNACIO", { usd: -181.3 });

    expect(() => computeCcTraspasoDeudaPairsForAccount(id)).toThrow(/exactly one CLP leg and one leg in another currency, got 1 usd/);
  });

  it("throws when a side has more than one leg on the same close", () => {
    const id = masterId();
    if (id == null) return;
    addPair(id, "20/08/2026", "2026-08-09");
    const extraUsd = newStatement(id, "20/08/2026", "usd", "vitest-traspaso-usd-2.pdf");
    addLine(extraUsd, "2026-08-10", "TRASPASO DE DEUDA INTERNACIO", { usd: -10 });

    expect(() => computeCcTraspasoDeudaPairsForAccount(id)).toThrow(/got 1 clp \/ 2 usd/);
  });

  it("throws on sign anomalies and on a conversion far from the stored rate of the close", () => {
    const id = masterId();
    if (id == null) return;
    const clpStmt = newStatement(id, "20/08/2026", "clp");
    const usdStmt = newStatement(id, "20/08/2026", "usd");
    addLine(clpStmt, "2026-08-09", "TRASPASO A DEUDA NACIONAL", { clp: 202_472 });
    const badUsd = addLine(usdStmt, "2026-08-09", "TRASPASO DE DEUDA INTERNACIO", { usd: 181.3 });
    expect(() => computeCcTraspasoDeudaPairsForAccount(id)).toThrow(/negative abono/);

    db.prepare(`UPDATE cc_statement_lines SET amount_minor = ? WHERE id = ? AND currency = 'usd'`).run(-100, badUsd);
    expect(() => computeCcTraspasoDeudaPairsForAccount(id)).toThrow(/implied rate/);
  });

  it("ignores web-paste bucket legs entirely", () => {
    const id = masterId();
    if (id == null) return;
    const pasteStmt = newStatement(id, "20/08/2026", "usd", "import:web-paste|open|2026-08|usd");
    addLine(pasteStmt, "2026-08-09", "TRASPASO DE DEUDA INTERNACIO", { usd: -181.3 });

    expect(computeCcTraspasoDeudaPairsForAccount(id)).toEqual([]);
    expect(relinkCcTraspasoDeudaLinksForAccount(id)).toEqual({ links: 0 });
  });
});
