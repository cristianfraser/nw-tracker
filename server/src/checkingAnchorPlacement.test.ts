import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola, ParsedCheckingMovement } from "./checkingCartolaParse.js";
import type { CheckingCartolaFileImportLog } from "./checkingCartolaParseLog.js";
import { storedCheckingLedgerAnchor } from "./checkingCartolaBalances.js";
import { buildCheckingGlanceForAccount, buildCheckingStatement } from "./checkingStatement.js";
import { redateMovementKeepingBankDay } from "./movementBankPostings.js";
import { insertMovement, restateMovementDay } from "./movementWrites.js";
import { checkCheckingAnchors } from "./ledgerIntegrity.js";
import { rolledBack } from "./ingestReceiver.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * The ledger anchor stays the ledger's first movement when a mail or a receipt dates a row the bank
 * filed after it on or before its day. A synthetic account whose first cartola is January 1808;
 * every case runs in a rolled-back transaction.
 */
const TAG = "VITEST ANCHORFIRST";
const MIGRATION = new URL("../migrations/496_checking_anchor_before_early_rows.sql", import.meta.url);

const inRollback = (fn: (account: number) => void) => () => {
  try {
    rolledBack(() => {
      const group = db
        .prepare(
          `SELECT a.asset_group_id AS id FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id
           WHERE g.slug LIKE '%cuenta_corriente%' ORDER BY a.id LIMIT 1`
        )
        .get() as { id: number };
      const key = "import:panel|vitest-anchor-first";
      fn(Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, "Vitest · anchor first", key, key).lastInsertRowid));
    });
  } finally {
    clearAggregationCache();
  }
};

const mv = (day: string, amount: number, what: string): ParsedCheckingMovement => ({ occurred_on: day, amount_clp: amount, branch: "Sucursal", description: `${TAG} ${what}`, document_no: "" });

function importMonth(account: number, month: string, from: string, to: string, saldoFinal: number, movements: ParsedCheckingMovement[]): string[] {
  const cartola: ParsedCheckingCartola = {
    source_file: `${month} cartola.xlsx`,
    period_month: month,
    period_from: from,
    period_to: to,
    saldo_inicial_clp: null,
    saldo_final_clp: saldoFinal,
    movements,
    skipped: [],
    notes: [],
  };
  const logs: CheckingCartolaFileImportLog[] = [];
  importCartolaList(account, [{ cartola, label: cartola.source_file }], {}, logs);
  finishCartolaImportRun(account, {}, logs);
  return logs.map((l) => l.status);
}
/** January: opening 1.000, +500 on the 2nd, −100 on the 20th. */
const importJanuary = (account: number) =>
  expect(importMonth(account, "1808-01", "1807-12-31", "1808-01-31", 1_400, [mv("1808-01-02", 500, "abono"), mv("1808-01-20", -100, "compra")])).toEqual(["imported"]);

const rowOn = (account: number, day: string) =>
  (db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = ? AND note NOT LIKE 'import:cartola|anchor|%'`).get(account, day) as { id: number }).id;
/** The row the bank filed on January 2nd, dated `day` by its mail. */
const datedByMail = (account: number, day: string) =>
  redateMovementKeepingBankDay({ movementId: rowOn(account, "1808-01-02"), accountId: account, occurredOn: day, bankPostedOn: "1808-01-02" });

const anchor = (account: number) => {
  const a = storedCheckingLedgerAnchor(account);
  return a && { occurred_on: a.occurred_on, amount: a.amount_clp };
};
const findings = (account: number) => checkCheckingAnchors().findings.filter((f) => f.key === `checking-anchor:${account}`);

describe("checking ledger anchor placement", () => {
  it.each([
    ["on the anchor's day", "1807-12-31", "1807-12-30"],
    ["before it", "1807-12-30", "1807-12-29"],
  ])("a mail that dates a filed row %s moves the anchor before it, and the ledger still agrees", (_what, day, expected) =>
    inRollback((account) => {
      importJanuary(account);
      expect(anchor(account)).toEqual({ occurred_on: "1807-12-31", amount: 1_000 });
      datedByMail(account, day);
      expect(anchor(account)).toEqual({ occurred_on: expected, amount: 1_000 });
      expect(buildCheckingStatement(account).opening).toEqual({ occurred_on: expected, amount: 1_000 });
      expect(buildCheckingGlanceForAccount(account, "clp")).toBeTruthy(); // the detail bundle's head
      expect(findings(account)).toEqual([]);
      expect(importMonth(account, "1808-02", "1808-01-31", "1808-02-29", 1_350, [mv("1808-02-10", -50, "compra")])).toEqual(["imported"]);
      expect(anchor(account)).toEqual({ occurred_on: expected, amount: 1_000 });
    })()
  );

  it("an anchor derived when the row is already dated by its mail starts before it", inRollback((account) => {
    const id = insertMovement({ accountId: account, amount: -50, currency: "clp", occurredOn: "1808-01-02", note: `${TAG} mail`, evidence: APP_EVIDENCE });
    redateMovementKeepingBankDay({ movementId: id, accountId: account, occurredOn: "1807-12-30", bankPostedOn: "1808-01-02" });
    importJanuary(account);
    expect(anchor(account)).toEqual({ occurred_on: "1807-12-29", amount: 1_050 });
    expect(buildCheckingStatement(account).opening?.occurred_on).toBe("1807-12-29");
    expect(findings(account)).toEqual([]);
  }));

  it("an anchor that made room stays when the row is dated later again, and nothing is reported", inRollback((account) => {
    importJanuary(account);
    datedByMail(account, "1807-12-30");
    redateMovementKeepingBankDay({ movementId: rowOn(account, "1807-12-30"), accountId: account, occurredOn: "1808-01-01", bankPostedOn: "1808-01-02" });
    expect(anchor(account)?.occurred_on).toBe("1807-12-29");
    expect(findings(account)).toEqual([]);
    expect(importMonth(account, "1808-02", "1808-01-31", "1808-02-29", 1_350, [mv("1808-02-10", -50, "compra")])).toEqual(["imported"]);
  }));

  it("a row from before the anchor with no later bank day moves nothing: the check reports it, amounts that cancel included", inRollback((account) => {
    importJanuary(account);
    insertMovement({ accountId: account, amount: -50, currency: "clp", occurredOn: "1807-12-15", note: `${TAG} stray`, evidence: APP_EVIDENCE });
    insertMovement({ accountId: account, amount: 50, currency: "clp", occurredOn: "1807-12-15", note: `${TAG} stray back`, evidence: APP_EVIDENCE });
    expect(anchor(account)).toEqual({ occurred_on: "1807-12-31", amount: 1_000 });
    expect(findings(account)).toHaveLength(1);
    expect(importMonth(account, "1808-02", "1808-01-31", "1808-02-29", 1_350, [mv("1808-02-10", -50, "compra")])).toEqual(["refused"]);
  }));

  it("migration 496 moves an anchor left behind, and only that one", inRollback((account) => {
    importJanuary(account);
    datedByMail(account, "1807-12-30");
    const id = storedCheckingLedgerAnchor(account)!.id;
    restateMovementDay(id, "1807-12-31"); // as a database from before the fix has it
    const anchors = () => db.prepare(`SELECT id, occurred_on FROM movements WHERE note LIKE 'import:cartola|anchor|%' AND id <> ? ORDER BY id`).all(id);
    const others = anchors();
    const run = () => db.exec(fs.readFileSync(MIGRATION, "utf8"));
    run();
    expect(anchor(account)).toEqual({ occurred_on: "1807-12-29", amount: 1_000 });
    run();
    expect(anchor(account)?.occurred_on).toBe("1807-12-29");
    expect(anchors()).toEqual(others);
    expect(findings(account)).toEqual([]);
  }));
});
