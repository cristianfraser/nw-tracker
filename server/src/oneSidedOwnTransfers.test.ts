/** Bank lines that name an own account with no other side on file. Synthetic accounts in 1812, each case rolled back. */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { describe, expect, it } from "vitest";
import { openAppMessageKeys } from "./appMessages.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { buildDepositsReconciliationPagePayload, classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { upsertCheckingIncomeMovementOverride } from "./flowsCheckingIncomeOverrides.js";
import { rolledBack } from "./ingestReceiver.js";
import { checkOwnTransfers, runLedgerIntegrityCheck } from "./ledgerIntegrity.js";
import { convertMirrorPairs } from "./movementMirrorConvert.js";
import { insertMovement } from "./movementWrites.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { stateListingFactsOfFixtures } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const AMOUNT = 76_543;
const OWNER_RUT = "111111111";
const PERSON_RUT = "222222222";
let seq = 0;

type World = { bank: number; other: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      const account = () => {
        const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).pluck().get();
        const key = `import:panel|vitest-own-transfer-${++seq}`;
        return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-own-transfer-${seq}`, key, key).lastInsertRowid);
      };
      db.prepare(`DELETE FROM owner_identity`).run();
      db.prepare(`DELETE FROM bank_transfer_notices`).run();
      db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', ?)`).run(OWNER_RUT);
      clearAggregationCache();
      fn({ bank: account(), other: account() });
    });
  } finally {
    clearAggregationCache();
  }
};
function line(accountId: number, day: string, amount: number, text: string): number {
  const id = insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Principal|${text}|on:${day}|amt:${amount}|idx:${++seq}`, evidence: APP_EVIDENCE });
  stateListingFactsOfFixtures();
  return id;
}
const cartola = (accountId: number, month: string) =>
  db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file) VALUES (?, ?, ?)`).run(accountId, month, `vitest-own-transfer-${++seq}.xlsx`);
const listed = (w: World) => oneSidedOwnTransfers().filter((l) => l.account_id === w.bank || l.account_id === w.other);
/** The findings on `today`, the other own accounts of the test database left out of the wait. */
const keys = (w: World, today: string) =>
  checkOwnTransfers(listed(w).map((l) => ({ ...l, others: l.others.filter((id) => id === w.bank || id === w.other) })), today).findings.map((f) => f.key);

describe("a bank line that names an own account", () => {
  it("is not found in the generated person's own history: every transfer there has its two sides", () => {
    expect(oneSidedOwnTransfers()).toEqual([]);
    expect(classifyDepositsReconciliation().sent_back_wires).toEqual([]);
  });

  it("is listed while nothing is its other side, and a person's or an unnamed line is not", world((w) => {
    const own = line(w.bank, "1812-06-05", AMOUNT, `0${OWNER_RUT} Transf.`);
    line(w.bank, "1812-06-06", AMOUNT, `0${PERSON_RUT} Transf.`);
    line(w.bank, "1812-06-07", AMOUNT, "ABONO TRANSFERENCIA ELECTRONICA");
    expect(listed(w).map((l) => l.movement_id)).toEqual([own]);
    expect(listed(w)[0]?.others).toContain(w.other);
    const page = buildDepositsReconciliationPagePayload("clp").own_transfers;
    expect(page.months.find((m) => m.month === "1812-06")?.rows).toMatchObject([{ movement_id: own, amount: AMOUNT }]);
  }));

  it("may name it by the bank's own traspaso print, or by the account's number", world((w) => {
    db.prepare(`DELETE FROM owner_identity`).run();
    const bankNumber = db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'vitest-bank', ?, 'clp')`);
    bankNumber.run(w.bank, "900000016");
    bankNumber.run(w.other, "900000017");
    clearAggregationCache();
    const traspaso = line(w.bank, "1812-06-05", -AMOUNT, "Traspaso Internet a Cuenta Vista");
    const numbered = line(w.bank, "1812-06-06", -AMOUNT, "Transf. Internet a otro Bancos");
    expect(listed(w).map((l) => l.movement_id)).toEqual([traspaso]);
    db.prepare(
      `INSERT INTO bank_transfer_notices (message_id, issuer, sent_at_chile, subject, kind, notice_date, amount, scheduled, to_account_number)
       VALUES ('<vitest-own-transfer@test>', 'santander', '1812-06-06 10:00', 'Transferencia', 'outgoing', '1812-06-06', ?, 0, '900000017')`
    ).run(AMOUNT);
    db.prepare(`INSERT INTO movement_transfer_notices (movement_id, account_id, message_id) VALUES (?, ?, '<vitest-own-transfer@test>')`).run(numbered, w.bank);
    clearAggregationCache();
    expect(listed(w).map((l) => l.movement_id).sort()).toEqual([traspaso, numbered].sort());
    expect(listed(w).find((l) => l.movement_id === numbered)?.others).toEqual([w.other]);
  }));

  it("leaves the list when it is paired, or when a person says what it is", world((w) => {
    const inn = line(w.bank, "1812-06-05", AMOUNT, `0${OWNER_RUT} Transf.`);
    const out = line(w.other, "1812-06-05", -AMOUNT, `0${OWNER_RUT} Transf.`);
    expect(listed(w).map((l) => l.movement_id).sort()).toEqual([inn, out].sort());
    expect(convertMirrorPairs([{ out_movement_id: out, in_movement_id: inn }]).converted).toHaveLength(1);
    expect(listed(w)).toEqual([]);

    const filed = line(w.bank, "1812-07-05", AMOUNT, `0${OWNER_RUT} Transf.`);
    const spent = line(w.bank, "1812-07-06", -AMOUNT, `0${OWNER_RUT} Transf.`);
    upsertCheckingIncomeMovementOverride(filed, { force_include: true });
    expect(listed(w).map((l) => l.movement_id)).toEqual([spent]);
    const categorize = (slug: string) =>
      db.prepare(`INSERT OR REPLACE INTO flow_categories (flow_id, account_id, category_id) SELECT ?, ?, id FROM cc_expense_categories WHERE slug = ?`).run(movementFlowId(spent), w.bank, slug);
    categorize("internal_transfer");
    categorize("unclassified");
    expect(listed(w).map((l) => l.movement_id)).toEqual([spent]);
    db.prepare(`INSERT OR REPLACE INTO flow_categories (flow_id, account_id, category_id) SELECT ?, ?, MIN(id) FROM cc_expense_categories WHERE slug NOT IN ('unclassified', 'internal_transfer', 'deposits')`).run(movementFlowId(spent), w.bank);
    expect(listed(w)).toEqual([]);
  }));

  it("raises a condition once the other account's statement is on file, while recent, and it ends with the pair", world((w) => {
    const inn = line(w.bank, "1812-06-10", AMOUNT, `0${OWNER_RUT} Transf.`);
    cartola(w.other, "1812-05");
    expect(keys(w, "1812-07-10")).toEqual([]);
    cartola(w.other, "1812-06");
    const key = `own-transfer:${w.bank}`;
    expect(keys(w, "1812-07-10")).toEqual([key]);
    // Old ones are on the page only.
    expect(keys(w, "1812-12-01")).toEqual([]);
    const run = () => runLedgerIntegrityCheck({ dryRun: false }, [{ section: "own_transfers", prefixes: ["own-transfer:"], run: () => checkOwnTransfers(listed(w).map((l) => ({ ...l, others: [w.other] })), "1812-07-10") }]);
    run();
    expect(openAppMessageKeys("own-transfer:")).toContain(key);
    const out = line(w.other, "1812-06-09", -AMOUNT, `0${OWNER_RUT} Transf.`);
    convertMirrorPairs([{ out_movement_id: out, in_movement_id: inn }]);
    run();
    expect(openAppMessageKeys("own-transfer:")).not.toContain(key);
  }));

  it("raises it with no statement once that statement is late", world((w) => {
    line(w.bank, "1812-06-10", AMOUNT, `0${OWNER_RUT} Transf.`);
    expect(keys(w, "1812-07-24")).toEqual([]);
    expect(keys(w, "1812-07-25")).toEqual([`own-transfer:${w.bank}`]);
  }));

  it("opens once and ends once as the days pass, whether the statement arrives or never does", world((w) => {
    line(w.bank, "1812-06-10", AMOUNT, `0${OWNER_RUT} Transf.`);
    const lines = listed(w).map((l) => ({ ...l, others: [w.other] }));
    const changes = () => {
      const open = Array.from({ length: 200 }, (_, i) => checkOwnTransfers(lines, addDaysIso("1812-06-10", i)).findings.length > 0);
      return open.filter((on, i) => on !== (open[i - 1] ?? false)).length;
    };
    expect(changes()).toBe(2);
    cartola(w.other, "1812-06");
    expect(changes()).toBe(2);
  }));

  it("neither ends nor raises a condition while nobody knows the owner's RUT", world((w) => {
    line(w.bank, "1812-06-10", AMOUNT, `0${OWNER_RUT} Transf.`);
    runLedgerIntegrityCheck({ dryRun: false }, [{ section: "own_transfers", prefixes: ["own-transfer:"], run: () => checkOwnTransfers(listed(w), "1812-07-25") }]);
    const open = openAppMessageKeys("own-transfer:");
    expect(open).toContain(`own-transfer:${w.bank}`);
    db.prepare(`DELETE FROM owner_identity`).run();
    clearAggregationCache();
    expect(checkOwnTransfers(listed(w), "1812-07-25")).toMatchObject({ findings: [], held: open });
  }));
});
