import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BankAccountStatementsPayload } from "nw-tracker-contracts";
import { addCalendarMonths, monthEndUtcYmd } from "nw-tracker-contracts";
import { hasOpenAppMessage, resolveAppMessagesByHand } from "./appMessages.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { bankDocumentsCover, recordBankListingRead } from "./bankDataCoverage.js";
import { bankStatementGaps } from "./bankStatementGaps.js";
import { historyGapsConditionKey, reportHistoryGaps } from "./historyGapCondition.js";
import { carryBankGapNotices } from "./migrationHooks/statementGaps597.js";
import { openBankHistoryGaps, resettleOpenBankHistoryGaps, settleBankHistoryGaps } from "./bankHistoryGaps.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { resolveMasterAccountIdForImportCardLast4 } from "./ccConsolidatedCards.js";
import { storedCheckingLedgerAnchor } from "./checkingCartolaBalances.js";
import { checkingAccountId, finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingCartola, ParsedCheckingMovement } from "./checkingCartolaParse.js";
import type { CheckingCartolaFileImportLog } from "./checkingCartolaParseLog.js";
import { buildCheckingGlanceForAccount, buildCheckingStatement } from "./checkingStatement.js";
import { groupDailySeriesResponse } from "./groupDailySeriesResponse.js";
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { db } from "./db.js";
import { buildImportSyncDocumentCoveragePayload } from "./importSyncDocumentCoverage.js";
import { rolledBack } from "./ingestReceiver.js";
import { listedLedgerMovements } from "./latestMovements.js";
import { minorAmountSql } from "./moneySql.js";
import { FLOW_KIND_HISTORY_GAP } from "./movementFlowType.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { dropHistoryNoticesOfGoneAccounts } from "./test/goneAccountNotices.js";
import { recordSyntheticRetiroTransfer } from "./fintualSyntheticRetiros.js";
import { matchRetiroCredits } from "./fintualWithdrawalPairing.js";
import { insertMovement } from "./movementWrites.js";
import { READ_AFTER_ROWS } from "./test/listingFetch.js";
import { applyPaymentReceipt } from "./santanderCcPaymentReceipts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/**
 * History gaps (`bankHistoryGaps.ts`) through the real cartola import, on synthetic accounts whose
 * cartolas are months of 1807 (Santander's DESDE = the previous month's close). Every case runs in
 * a rolled-back transaction.
 */
const TAG = "VITEST HISTORYGAP";

const inRollback = (fn: () => void) => () => {
  try {
    rolledBack(() => {
      dropHistoryNoticesOfGoneAccounts();
      fn();
    });
  } finally {
    clearAggregationCache();
  }
};

function createAccount(name: string, groupSlug = "cash_eqs__cuenta_corriente"): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(groupSlug) as { id: number } | undefined;
  if (!group) throw new Error(`no ${groupSlug} group in the test person`);
  const key = `import:panel|vitest-history-gap-${name}`;
  return Number(
    db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group.id, `Vitest gap · ${name}`, key, key).lastInsertRowid
  );
}

const mv = (day: string, amount: number, what: string): ParsedCheckingMovement => ({
  occurred_on: day,
  amount_clp: amount,
  branch: "Principal",
  description: `${TAG} ${what}`,
  document_no: "",
});

function cartola(month: string, opening: number, movements: ParsedCheckingMovement[], over: Partial<ParsedCheckingCartola> = {}): ParsedCheckingCartola {
  return {
    source_file: `${month} cartola.xlsx`,
    period_month: month,
    period_from: monthEndUtcYmd(addCalendarMonths(month, -1)),
    period_to: monthEndUtcYmd(month),
    saldo_inicial_clp: opening,
    saldo_final_clp: opening + movements.reduce((s, m) => s + m.amount_clp, 0),
    movements,
    skipped: [],
    notes: [],
    ...over,
  };
}

// A whole history: 100.000 → Jan 130.000 → Feb 122.000 → Mar 120.000 → Apr 150.000 → May 149.000.
const JAN = () => cartola("1807-01", 100_000, [mv("1807-01-05", 50_000, "Sueldo"), mv("1807-01-20", -20_000, "Compra A")]);
const FEB = () => cartola("1807-02", 130_000, [mv("1807-02-05", -10_000, "Compra B"), mv("1807-02-12", 2_000, "Abono C")]);
const MAR = () => cartola("1807-03", 122_000, [mv("1807-03-03", -2_000, "Compra D")]);
const APR = () => cartola("1807-04", 120_000, [mv("1807-04-10", 30_000, "Abono E")]);
const MAY = () => cartola("1807-05", 150_000, [mv("1807-05-02", -1_000, "Compra F")]);

function run(account: number, cartolas: ParsedCheckingCartola[]): CheckingCartolaFileImportLog[] {
  const logs: CheckingCartolaFileImportLog[] = [];
  importCartolaList(account, cartolas.map((c) => ({ cartola: c, label: c.source_file })), {}, logs);
  finishCartolaImportRun(account, {}, logs);
  return logs;
}
const statuses = (logs: CheckingCartolaFileImportLog[]) => logs.map((l) => l.status);

type LedgerRow = { occurred_on: string; amount: number; flow_kind: string | null; note: string | null };
/** Every single-leg row of the account (its anchor and gap entries included), in a stable order. */
const ledger = (account: number) =>
  db
    .prepare(
      `SELECT occurred_on, ${minorAmountSql("amount_minor", "currency")} AS amount, flow_kind, note
       FROM movements WHERE account_id = ? ORDER BY occurred_on, amount_minor, note`
    )
    .all(account) as LedgerRow[];
/** The balance at the end of `day`: single-leg rows, less what the account sent as transfers. */
const balanceAt = (account: number, day: string) =>
  (
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN account_id = @account THEN ${minorAmountSql("amount_minor", "currency")}
                                  WHEN from_account_id = @account THEN -${minorAmountSql("amount_minor", "currency")} ELSE 0 END), 0) AS v
         FROM movements WHERE (account_id = @account OR from_account_id = @account) AND occurred_on <= @day`
      )
      .get({ account, day }) as { v: number }
  ).v;
const gapEntries = (account: number) => ledger(account).filter((r) => r.flow_kind === FLOW_KIND_HISTORY_GAP);
const gapRowCount = (account: number) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM bank_history_gaps WHERE account_id = ?`).get(account) as { n: number }).n;
const gapsOf = (account: number) =>
  openBankHistoryGaps(account).map((g) => ({
    from_day: g.from_day,
    to_day: g.to_day,
    months: [g.first_missing_month, g.last_missing_month],
    before: g.balance_before,
    after: g.balance_after,
    unexplained: g.unexplained,
  }));

describe("the months a feeder may download", () => {
  it("lists each month of the open gaps by the account's number, and drops the ones that close", inRollback(() => {
    const number = "009918071807";
    const account = createAccount("to-download");
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(account, number);
    const missing = () => bankStatementGaps({ issuer: "santander" }).accounts.find((a) => a.number === number);
    run(account, [JAN(), APR()]);
    expect(missing()).toEqual({ number, currency: "clp", months: ["1807-02", "1807-03"] });
    run(account, [FEB()]);
    expect(missing()?.months).toEqual(["1807-03"]);
    run(account, [MAR()]);
    expect(missing()).toBeUndefined();
  }));
});

describe("a notice a person read or closed before it stated its months (migration 597)", () => {
  const rows = (key: string) =>
    db.prepare(`SELECT read_at IS NOT NULL AS read, resolved_at IS NOT NULL AS closed FROM app_messages WHERE condition_key = ? ORDER BY id`).all(key);
  const migrated = (name: string, before: (key: string) => void) => {
    const account = createAccount(name);
    run(account, [JAN(), APR()]);
    const key = historyGapsConditionKey(account);
    before(key);
    db.prepare(`DELETE FROM condition_facts WHERE condition_key = ?`).run(key);
    carryBankGapNotices(db);
    return { account, key };
  };

  it("stays closed, also when the gap shrinks, and is raised again for another month", inRollback(() => {
    const { account, key } = migrated("closed-before", (k) => void resolveAppMessagesByHand(k));
    const closed = rows(key);
    reportHistoryGaps(account);
    expect(rows(key)).toEqual(closed);
    run(account, [FEB()]);
    expect(rows(key)).toEqual(closed);
    run(account, [cartola("1807-06", 149_000, [mv("1807-06-03", -1_000, "Compra G")])]);
    expect(hasOpenAppMessage(key)).toBe(true);
  }));

  it("stays the one open notice, read as it was", inRollback(() => {
    const { account, key } = migrated("read-before", (k) => void db.prepare(`UPDATE app_messages SET read_at = datetime('now') WHERE condition_key = ?`).run(k));
    reportHistoryGaps(account);
    expect(rows(key)).toEqual([{ read: 1, closed: 0 }]);
  }));
});

describe("a continuous history", () => {
  it("imports with no gap row, no balancing entry and no condition", inRollback(() => {
    const account = createAccount("continuous");
    expect(statuses(run(account, [JAN(), FEB(), MAR()]))).toEqual(["imported", "imported", "imported"]);
    expect(gapRowCount(account)).toBe(0);
    expect(gapEntries(account)).toEqual([]);
    expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(false);
    // The anchor and the six printed rows, nothing else.
    expect(ledger(account).map((r) => r.amount).sort((a, b) => a - b)).toEqual([-20_000, -10_000, -2_000, 2_000, 50_000, 100_000]);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
  }));
});

describe("a missing month", () => {
  it("imports the cartola after it, records the gap and crosses it by the printed net", inRollback(() => {
    const account = createAccount("one-month");
    expect(statuses(run(account, [JAN(), MAR()]))).toEqual(["imported", "imported"]);
    expect(gapsOf(account)).toEqual([
      { from_day: "1807-02-01", to_day: "1807-02-28", months: ["1807-02", "1807-02"], before: 130_000, after: 122_000, unexplained: -8_000 },
    ]);
    expect(gapEntries(account)).toMatchObject([{ occurred_on: "1807-02-28", amount: -8_000 }]);
    // Flat at the printed closing through the gap, the printed opening on its last day.
    expect(balanceAt(account, "1807-01-31")).toBe(130_000);
    expect(balanceAt(account, "1807-02-27")).toBe(130_000);
    expect(balanceAt(account, "1807-02-28")).toBe(122_000);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
    expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(true);
    // No bank document answers for the gap's days.
    expect(bankDocumentsCover(account, "1807-02-10", "1807-02-11")).toBe(false);
    expect(bankDocumentsCover(account, "1807-03-10", "1807-03-11")).toBe(true);
  }));

  it("shows on the statement as its own kind, outside money in and out, and is no listed movement", inRollback(() => {
    const account = createAccount("shown");
    run(account, [JAN(), MAR()]);
    const months = buildCheckingStatement(account, { before: "1807-04" }).months;
    const feb = months.find((m) => m.period_month === "1807-02")!;
    expect(feb.rows).toHaveLength(1);
    expect(feb.rows[0]).toMatchObject({
      kind: "history_gap",
      amount: -8_000,
      history_gap: { from_day: "1807-02-01", to_day: "1807-02-28", balance_before: 130_000, balance_after: 122_000, net: -8_000 },
    });
    expect([feb.money_in, feb.money_out, feb.opening_balance, feb.closing_balance]).toEqual([0, 0, 130_000, 122_000]);
    const entryId = openBankHistoryGaps(account)[0]!.movement_id;
    expect(listedLedgerMovements().some((r) => r.id === entryId)).toBe(false);
  }));

  it("spanning several months is one gap", inRollback(() => {
    const account = createAccount("multi-month");
    expect(statuses(run(account, [JAN(), MAY()]))).toEqual(["imported", "imported"]);
    expect(gapsOf(account)).toEqual([
      { from_day: "1807-02-01", to_day: "1807-04-30", months: ["1807-02", "1807-04"], before: 130_000, after: 150_000, unexplained: 20_000 },
    ]);
    expect(balanceAt(account, "1807-04-29")).toBe(130_000);
    expect(balanceAt(account, "1807-05-31")).toBe(149_000);
  }));

  it("before the first cartola is the opening balance, as it always was: the anchor, no gap", inRollback(() => {
    const account = createAccount("at-start");
    expect(statuses(run(account, [MAR()]))).toEqual(["imported"]);
    expect(gapRowCount(account)).toBe(0);
    expect(storedCheckingLedgerAnchor(account)).toMatchObject({ amount_clp: 122_000, occurred_on: "1807-02-28" });
  }));
});

describe("a gap being filled", () => {
  it("closes when its cartola arrives, leaving the ledger a continuous import builds", inRollback(() => {
    const whole = createAccount("whole-reference");
    run(whole, [JAN(), FEB(), MAR()]);
    const account = createAccount("filled");
    run(account, [JAN(), MAR()]);
    expect(statuses(run(account, [FEB()]))).toEqual(["imported"]);
    expect(openBankHistoryGaps(account)).toEqual([]);
    expect(gapEntries(account)).toEqual([]);
    expect(ledger(account)).toEqual(ledger(whole));
    expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(false);
    // The record of the gap stays, closed by the document that filled it.
    expect(db.prepare(`SELECT closed_by, movement_id FROM bank_history_gaps WHERE account_id = ?`).all(account)).toEqual([
      { closed_by: "1807-02 cartola.xlsx", movement_id: null },
    ]);
  }));

  it("shrinks when only some of its months arrive, and the balances on both sides never move", inRollback(() => {
    const account = createAccount("partial");
    run(account, [JAN(), MAY()]);
    expect(statuses(run(account, [MAR()]))).toEqual(["imported"]);
    expect(gapsOf(account)).toEqual([
      { from_day: "1807-02-01", to_day: "1807-02-28", months: ["1807-02", "1807-02"], before: 130_000, after: 122_000, unexplained: -8_000 },
      { from_day: "1807-04-01", to_day: "1807-04-30", months: ["1807-04", "1807-04"], before: 120_000, after: 150_000, unexplained: 30_000 },
    ]);
    expect([balanceAt(account, "1807-01-31"), balanceAt(account, "1807-03-31"), balanceAt(account, "1807-05-31")]).toEqual([130_000, 120_000, 149_000]);
    expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(true);
    expect(statuses(run(account, [APR()]))).toEqual(["imported"]);
    expect(gapsOf(account).map((g) => g.months)).toEqual([["1807-02", "1807-02"]]);
    expect(statuses(run(account, [FEB()]))).toEqual(["imported"]);
    expect(openBankHistoryGaps(account)).toEqual([]);
    expect(gapEntries(account)).toEqual([]);
    expect(balanceAt(account, "1807-05-31")).toBe(149_000);
  }));

  it("ends in the same ledger and gaps whatever order the cartolas arrive in", inRollback(() => {
    const orders: (() => ParsedCheckingCartola)[][] = [
      [JAN, MAR, MAY],
      [MAY, MAR, JAN],
      [MAR, JAN, MAY],
      [MAY, JAN, MAR],
    ];
    const results = orders.map((order, i) => {
      const account = createAccount(`order-${i}`);
      for (const c of order) {
        const logs = run(account, [c()]);
        expect(logs.map((l) => [l.status, l.error ?? null, l.problems ?? null])).toEqual([["imported", null, null]]);
      }
      return { ledger: ledger(account), gaps: gapsOf(account) };
    });
    for (const r of results.slice(1)) expect(r).toEqual(results[0]);
    expect(results[0]!.gaps.map((g) => g.months)).toEqual([["1807-02", "1807-02"], ["1807-04", "1807-04"]]);

    // And filled, in both orders, they end as the continuous history.
    const whole = createAccount("order-whole");
    run(whole, [JAN(), FEB(), MAR(), APR(), MAY()]);
    for (const [i, fill] of [[FEB, APR], [APR, FEB]].entries()) {
      const account = createAccount(`order-fill-${i}`);
      run(account, [JAN(), MAR(), MAY()]);
      for (const c of fill) run(account, [c()]);
      expect(ledger(account)).toEqual(ledger(whole));
      expect(openBankHistoryGaps(account)).toEqual([]);
    }
  }));

  it("importing the same cartolas again writes nothing", inRollback(() => {
    const account = createAccount("idempotent");
    run(account, [JAN(), MAR()]);
    const before = { ledger: ledger(account), gaps: openBankHistoryGaps(account) };
    expect(statuses(run(account, [JAN(), MAR()]))).toEqual(["skipped_already_imported", "skipped_already_imported"]);
    expect({ ledger: ledger(account), gaps: openBankHistoryGaps(account) }).toEqual(before);
  }));
});

describe("what stays refused", () => {
  it("a balance that does not follow between two consecutive months: no gap is invented for it", inRollback(() => {
    const account = createAccount("drift");
    run(account, [JAN()]);
    const before = ledger(account);
    const [log] = run(account, [cartola("1807-02", 135_000, [mv("1807-02-05", -10_000, "Compra B")])]);
    expect(log!.status).not.toBe("imported");
    expect(gapRowCount(account)).toBe(0);
    expect(ledger(account)).toEqual(before);
  }));

  it("a cartola after a gap whose own rows do not add up to its printed closing", inRollback(() => {
    const account = createAccount("own-sum");
    run(account, [JAN()]);
    const before = ledger(account);
    const [log] = run(account, [cartola("1807-03", 122_000, [mv("1807-03-03", -2_000, "Compra D")], { saldo_final_clp: 125_000 })]);
    expect(log!.status).toBe("parse_error");
    expect(log!.error).toMatch(/saldo identity mismatch/);
    // Nothing of it is written, the gap it would have opened included.
    expect(gapRowCount(account)).toBe(0);
    expect(ledger(account)).toEqual(before);
    expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(false);
  }));

  it("a second document that states a month after a gap differently", inRollback(() => {
    const account = createAccount("second-document");
    run(account, [JAN(), MAR()]);
    const before = { ledger: ledger(account), gaps: openBankHistoryGaps(account) };
    const other = cartola("1807-03", 122_000, [mv("1807-03-03", -2_500, "Compra D")], { source_file: "1807-03 cartola.pdf" });
    const [log] = run(account, [other]);
    expect(log!.status).toBe("refused");
    expect({ ledger: ledger(account), gaps: openBankHistoryGaps(account) }).toEqual(before);
  }));

  it("a filling cartola that does not land on the balances printed around the gap", inRollback(() => {
    const account = createAccount("bad-fill");
    run(account, [JAN(), MAR()]);
    const before = { ledger: ledger(account), gaps: openBankHistoryGaps(account) };
    // February opening on January's closing, but closing 1.000 off March's opening.
    const [log] = run(account, [cartola("1807-02", 130_000, [mv("1807-02-05", -9_000, "Compra B")])]);
    expect(log!.status).toBe("refused");
    expect({ ledger: ledger(account), gaps: openBankHistoryGaps(account) }).toEqual(before);
  }));
});

describe("a month with no cartola that the daily listings answer for", () => {
  const list = (account: number, moves: ParsedCheckingMovement[]) =>
    importCheckingPartialMovements(
      account,
      moves.map((m) => ({ occurred_on: m.occurred_on, amount_clp: m.amount_clp, description: m.description, document_no: "" })),
      READ_AFTER_ROWS
    );
  /** The daily reads that answer for every day of February. */
  const readFebruary = (account: number) => {
    recordBankListingRead(account, "1807-02-15", ["1807-01-20"]);
    recordBankListingRead(account, "1807-03-01", ["1807-02-05"]);
  };

  it("refuses the next cartola when the listing missed a row or holds one too many: nothing is absorbed into a gap", inRollback(() => {
    const cases: [string, ParsedCheckingMovement[]][] = [
      ["missed", FEB().movements.slice(0, 1)],
      ["extra", [...FEB().movements, mv("1807-02-20", -4_000, "Fila de mas")]],
    ];
    for (const [name, listed] of cases) {
      const account = createAccount(`covered-${name}`);
      run(account, [JAN()]);
      list(account, listed);
      readFebruary(account);
      const before = ledger(account);
      const [log] = run(account, [MAR()]);
      expect([name, log!.status]).toEqual([name, "refused"]);
      expect(log!.error).toMatch(/opening balance is 122000 CLP/);
      expect(gapRowCount(account)).toBe(0);
      expect(ledger(account)).toEqual(before);
      expect(hasOpenAppMessage(historyGapsConditionKey(account))).toBe(false);
    }
  }));

  it("imports the next cartola with no gap when the listing holds every row", inRollback(() => {
    const account = createAccount("covered-whole");
    run(account, [JAN()]);
    list(account, FEB().movements);
    readFebruary(account);
    expect(statuses(run(account, [MAR()]))).toEqual(["imported"]);
    expect(gapRowCount(account)).toBe(0);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
  }));

  it("is a gap when one day of it has no listing", inRollback(() => {
    const account = createAccount("covered-partly");
    run(account, [JAN()]);
    list(account, FEB().movements.slice(0, 1));
    recordBankListingRead(account, "1807-02-27", ["1807-01-20"]);
    expect(statuses(run(account, [MAR()]))).toEqual(["imported"]);
    expect(gapsOf(account)).toMatchObject([{ unexplained: 2_000 }]);
  }));

  it("leaves an open gap as it is when a later listing reaches back over it", inRollback(() => {
    const account = createAccount("covered-later");
    run(account, [JAN(), MAR()]);
    readFebruary(account);
    expect(statuses(run(account, [APR()]))).toEqual(["imported"]);
    expect(gapsOf(account)).toMatchObject([{ months: ["1807-02", "1807-02"], unexplained: -8_000 }]);
  }));
});

describe("rows another writer puts inside an open gap", () => {
  it("a daily listing's row comes off the entry, so the next cartola still imports", inRollback(() => {
    const account = createAccount("listed-inside");
    run(account, [JAN(), MAR()]);
    importCheckingPartialMovements(account, [{ occurred_on: "1807-02-05", amount_clp: -10_000, description: `${TAG} Compra B`, document_no: "" }], READ_AFTER_ROWS);
    expect(gapsOf(account)).toMatchObject([{ before: 130_000, after: 122_000, unexplained: 2_000 }]);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
    expect(statuses(run(account, [APR()]))).toEqual(["imported"]);
  }));

  it("a withdrawal written from its mail comes off the entry", inRollback(() => {
    const account = createAccount("retiro-inside");
    const goal = createAccount("retiro-goal");
    run(account, [JAN(), MAR()]);
    const id = insertMovement({ fromAccountId: goal, toAccountId: account, amount: 6_000, currency: "clp", occurredOn: "1807-02-11", note: `${TAG} retiro`, evidence: APP_EVIDENCE });
    recordSyntheticRetiroTransfer(id, "<vitest-history-gap-retiro@test>", 6_000, "1807-02-11");
    resettleOpenBankHistoryGaps([account], "vitest");
    expect(gapsOf(account)).toMatchObject([{ unexplained: -14_000 }]);
    expect(statuses(run(account, [APR()]))).toEqual(["imported"]);
  }));
});

describe("a gap's entry worth exactly what a mail states", () => {
  it("is never taken for the withdrawal's bank credit", inRollback(() => {
    const account = createAccount("entry-credit");
    run(account, [JAN(), cartola("1807-03", 137_000, [mv("1807-03-03", -2_000, "Compra D")])]);
    expect(gapsOf(account)).toMatchObject([{ unexplained: 7_000 }]);
    expect(matchRetiroCredits([{ account_id: account, amount: 7_000, paid_on: "1807-02-27", from: "goal", message_id: "" }])).toEqual([null]);
  }));

  it("is never taken for the card payment's debit: the payment is written and the entry goes", inRollback(() => {
    const account = createAccount("entry-debit");
    run(account, [JAN(), MAR()]);
    const entry = openBankHistoryGaps(account)[0]!.movement_id;
    const paid = { kind: "clp", paid_from_account_id: account, paid_on: "1807-02-27", amount_clp: 8_000, amount_usd: null, card_last4: "4321" } as const;
    const result = applyPaymentReceipt(paid, "<vitest-history-gap-entry@test>");
    expect(result.status).toBe("synthesized");
    expect(result.movement_id).not.toBe(entry);
    expect(gapsOf(account)).toMatchObject([{ unexplained: 0 }]);
    expect(gapEntries(account)).toEqual([]);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
  }));
});

describe("a card payment's receipt dated inside a gap", () => {
  const card = (): number => {
    const id = resolveMasterAccountIdForImportCardLast4("4321");
    if (id == null) throw new Error("synthetic preset master ·4321 missing from the test DB");
    return id;
  };
  const receipt = (account: number) =>
    ({ kind: "clp", paid_from_account_id: account, paid_on: "1807-02-10", amount_clp: 5_000, amount_usd: null, card_last4: "4321" }) as const;

  it("is written from the mail and comes off the gap's entry, so the balance after the gap is still the bank's", inRollback(() => {
    const account = createAccount("receipt");
    run(account, [JAN(), MAR()]);
    const result = applyPaymentReceipt(receipt(account), "<vitest-history-gap@test>");
    expect(result.status).toBe("synthesized");
    expect(db.prepare(`SELECT from_account_id, to_account_id, occurred_on FROM movements WHERE id = ?`).get(result.movement_id)).toEqual({
      from_account_id: account,
      to_account_id: card(),
      occurred_on: "1807-02-10",
    });
    // The net is the bank's (−8.000); the payment explains 5.000 of it.
    expect(gapsOf(account)).toMatchObject([{ before: 130_000, after: 122_000, unexplained: -3_000 }]);
    expect(balanceAt(account, "1807-02-09")).toBe(130_000);
    expect(balanceAt(account, "1807-02-10")).toBe(125_000);
    expect(balanceAt(account, "1807-02-28")).toBe(122_000);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
    // The cartolas on file still agree with the ledger: a later one imports.
    expect(statuses(run(account, [cartola("1807-04", 120_000, [mv("1807-04-10", 30_000, "Abono E")])]))).toEqual(["imported"]);
    // Read again, the receipt writes nothing more.
    expect(applyPaymentReceipt(receipt(account), "<vitest-history-gap@test>").movement_id).toBe(result.movement_id);
    expect(gapsOf(account)).toMatchObject([{ unexplained: -3_000 }]);
  }));

  it("counts the same when the receipt is on file before the gap is known", inRollback(() => {
    const account = createAccount("receipt-first");
    run(account, [JAN()]);
    // January's cartola settles only through its closing day: the payment is written at once.
    expect(applyPaymentReceipt(receipt(account), "<vitest-history-gap-first@test>").status).toBe("synthesized");
    expect(statuses(run(account, [MAR()]))).toEqual(["imported"]);
    expect(gapsOf(account)).toMatchObject([{ before: 130_000, after: 122_000, unexplained: -3_000 }]);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
  }));

  it("is the cartola's own row once the missing month arrives: the gap closes and nothing is counted twice", inRollback(() => {
    const account = createAccount("receipt-filled");
    run(account, [JAN(), MAR()]);
    const paid = applyPaymentReceipt(receipt(account), "<vitest-history-gap-filled@test>").movement_id;
    const feb = cartola("1807-02", 130_000, [mv("1807-02-05", -5_000, "Compra B"), mv("1807-02-10", -5_000, "Pago Tarjeta de Credito"), mv("1807-02-12", 2_000, "Abono C")]);
    expect(statuses(run(account, [feb]))).toEqual(["imported"]);
    expect(openBankHistoryGaps(account)).toEqual([]);
    expect(gapEntries(account)).toEqual([]);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE id = ?`).get(paid)).toEqual({ n: 1 });
    expect(balanceAt(account, "1807-02-28")).toBe(122_000);
    expect(balanceAt(account, "1807-03-31")).toBe(120_000);
  }));
});

describe("the cuenta vista", () => {
  const NUMBER = "0079990077";
  const statement = (month: string, opening: number, movements: ParsedCheckingMovement[]): BankAccountStatementsPayload["statements"][number] => ({
    document: `${month} vitest-history-gap-vista.pdf`,
    period_month: month,
    period_from: `${month}-01`,
    period_to: monthEndUtcYmd(month),
    opening_balance: opening,
    closing_balance: opening + movements.reduce((s, m) => s + m.amount_clp, 0),
    month_closing_balances: null,
    movements: movements.map((m) => ({ date: m.occurred_on, branch: m.branch, description: m.description, document_no: "", amount: m.amount_clp })),
    skipped_rows: [],
    notes: [],
  });
  const send = (statements: BankAccountStatementsPayload["statements"]) =>
    applyBankAccountStatements({ account: { issuer: "santander", product: "demand_deposit", number: NUMBER }, force_reimport: false, statements, unreadable: [] });

  it("takes the same path: a gap opens after a missing month and closes when it arrives", inRollback(() => {
    const account = createAccount("vista", "cash_eqs__cuenta_vista");
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(account, NUMBER);
    const jan = statement("1807-01", 40_000, [mv("1807-01-08", 10_000, "Abono vista")]);
    const feb = statement("1807-02", 50_000, [mv("1807-02-15", -7_000, "Giro vista")]);
    const mar = statement("1807-03", 43_000, [mv("1807-03-09", -3_000, "Compra vista")]);
    const first = send([jan, mar]);
    expect(first.account_id).toBe(account);
    expect(first.files.map((f) => f.status)).toEqual(["imported", "imported"]);
    expect(gapsOf(account)).toEqual([
      { from_day: "1807-02-01", to_day: "1807-02-28", months: ["1807-02", "1807-02"], before: 50_000, after: 43_000, unexplained: -7_000 },
    ]);
    expect(balanceAt(account, "1807-03-31")).toBe(40_000);
    expect(send([feb]).files.map((f) => f.status)).toEqual(["imported"]);
    expect(openBankHistoryGaps(account)).toEqual([]);
    expect(gapEntries(account)).toEqual([]);
    expect(balanceAt(account, "1807-03-31")).toBe(40_000);
  }));
});

describe("the documents page", () => {
  // A cartola parsed on this machine reads as on file: the test reads no such file.
  const savedDir = process.env.CFRASER_CARTOLA_PARSED_JSON_DIR;
  let emptyDir = "";
  beforeAll(() => {
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-history-gaps-"));
    process.env.CFRASER_CARTOLA_PARSED_JSON_DIR = emptyDir;
  });
  afterAll(() => {
    if (savedDir === undefined) delete process.env.CFRASER_CARTOLA_PARSED_JSON_DIR;
    else process.env.CFRASER_CARTOLA_PARSED_JSON_DIR = savedDir;
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  it("names a gap's months as missing, with the balances around them", inRollback(() => {
    // The synthetic person's checking account, one cartola month taken out of the middle of its history.
    const account = checkingAccountId();
    const months = (
      db.prepare(`SELECT period_month FROM checking_cartola_imports WHERE account_id = ? AND saldo_inicial_clp IS NOT NULL AND saldo_final_clp IS NOT NULL ORDER BY period_month`).all(account) as {
        period_month: string;
      }[]
    ).map((r) => r.period_month);
    const missing = months[Math.floor(months.length / 2)]!;
    expect(months).toContain(addCalendarMonths(missing, -1));
    expect(months).toContain(addCalendarMonths(missing, 1));
    db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND period_month = ?`).run(account, missing);
    settleBankHistoryGaps(account, "vitest history gap");

    const payload = buildImportSyncDocumentCoveragePayload({ validateCcMetadata: false });
    const column = payload.accounts.findIndex((a) => a.account_id === account && a.document_kind === "checking_cartola");
    expect(payload.history_gaps).toMatchObject([{ column, first_missing_month: missing, last_missing_month: missing }]);
    const row = payload.months.indexOf(missing);
    expect(payload.cells[row]![column]).toMatchObject({ state: "missing", history_gap: 0 });
    // The month's rows are still on file, so they explain the whole net: the gap has no entry.
    expect(openBankHistoryGaps(account)[0]).toMatchObject({ unexplained: 0, movement_id: null });
  }));
});

describe("the account's own chart (the balance strip)", () => {
  const strips = (account: number) => buildCheckingGlanceForAccount(account, "clp")!.strips;

  it("carries an open gap as a span on every range that reaches it, and nothing once it closes", inRollback(() => {
    const account = createAccount("strip");
    run(account, [JAN(), MAR()]);
    const byRange = Object.fromEntries(strips(account).map((s) => [s.range, s]));
    const total = byRange.total!;
    const span = daysBetweenIso(total.from, total.to);
    expect(total.history_gaps).toEqual([
      {
        from_day: "1807-02-01",
        to_day: "1807-02-28",
        first_missing_month: "1807-02",
        last_missing_month: "1807-02",
        balance_before: 130_000,
        balance_after: 122_000,
        net: -8_000,
        x0: daysBetweenIso(total.from, "1807-02-01") / span,
        x1: daysBetweenIso(total.from, "1807-02-28") / span,
      },
    ]);
    // The line is flat at the printed closing across the span and steps where it ends.
    const at = (day: string) => total.points.filter((p) => p.date <= day).at(-1)!.balance;
    expect([at("1807-02-01"), at("1807-02-27"), at("1807-02-28")]).toEqual([130_000, 130_000, 122_000]);
    // The ranges that start after the gap draw none.
    for (const range of ["90d", "1y", "5y"]) expect(byRange[range]!.history_gaps).toEqual([]);

    run(account, [FEB()]);
    for (const s of strips(account)) expect(s.history_gaps).toEqual([]);
  }));

  it("cuts a gap at the start of a range that begins inside it, and leaves out one that ended before", inRollback(() => {
    // The synthetic person's checking account with a cartola month taken out of each range's reach.
    const account = checkingAccountId();
    const months = (
      db.prepare(`SELECT period_month FROM checking_cartola_imports WHERE account_id = ? AND saldo_inicial_clp IS NOT NULL AND saldo_final_clp IS NOT NULL ORDER BY period_month`).all(account) as {
        period_month: string;
      }[]
    ).map((r) => r.period_month);
    const missing = months[months.length - 2]!;
    expect(months).toContain(addCalendarMonths(missing, -1));
    db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND period_month = ?`).run(account, missing);
    settleBankHistoryGaps(account, "vitest history gap");
    const [gap] = openBankHistoryGaps(account);
    expect(gap).toBeDefined();
    for (const s of strips(account)) {
      const span = Math.max(1, daysBetweenIso(s.from, s.to));
      const reached = gap!.to_day > s.from && gap!.from_day <= s.to;
      expect(s.history_gaps.map((g) => [g.from_day, g.x0, g.x1])).toEqual(
        reached ? [[gap!.from_day, Math.max(0, daysBetweenIso(s.from, gap!.from_day)) / span, daysBetweenIso(s.from, gap!.to_day) / span]] : []
      );
    }
    expect(strips(account).find((s) => s.range === "total")!.history_gaps).toHaveLength(1);
  }));

  it("is on that account alone: another account's strip carries none", inRollback(() => {
    const account = createAccount("strip-own");
    const other = createAccount("strip-other");
    run(account, [JAN(), MAR()]);
    run(other, [JAN(), FEB(), MAR()]);
    expect(strips(account).some((s) => s.history_gaps.length > 0)).toBe(true);
    for (const s of strips(other)) expect(s.history_gaps).toEqual([]);
  }));

  it("is in no group or net-worth chart payload", { timeout: 120_000 }, inRollback(() => {
    const account = checkingAccountId();
    const months = (
      db.prepare(`SELECT period_month FROM checking_cartola_imports WHERE account_id = ? AND saldo_inicial_clp IS NOT NULL AND saldo_final_clp IS NOT NULL ORDER BY period_month`).all(account) as {
        period_month: string;
      }[]
    ).map((r) => r.period_month);
    db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ? AND period_month = ?`).run(account, months[months.length - 2]!);
    settleBankHistoryGaps(account, "vitest history gap");
    expect(openBankHistoryGaps(account)).toHaveLength(1);
    clearAggregationCache();
    for (const slug of ["cash_eqs__cuenta_corriente", "net_worth"]) {
      const payload = groupDailySeriesResponse(slug, "clp", 365, false);
      expect(payload).not.toBeNull();
      expect(JSON.stringify(payload)).not.toMatch(/history_gap/);
    }
  }));
});
