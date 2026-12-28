/** The bank lines that name a broker with no movement of it. Synthetic accounts in 1812, each case in a rolled-back transaction. */
import { describe, expect, it } from "vitest";
import { listBrokerNamedLines } from "./brokerNamedLines.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { confirmCapitalReturn } from "./capitalReturnAnswers.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { db } from "./db.js";
import "./expenseAssignmentWrites.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { promoteBankCreditToTransfer } from "./fintualWithdrawalPairing.js";
import { buildDepositsReconciliationPagePayload, classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import { rolledBack } from "./ingestReceiver.js";
import { checkBrokerLines, runLedgerIntegrityCheck } from "./ledgerIntegrity.js";
import { openAppMessageKeys } from "./appMessages.js";
import { FLOW_KIND_OPENING_BALANCE } from "./movementFlowType.js";
import { insertMovement } from "./movementWrites.js";
import { withFixtureFacts } from "./test/dailyListingFacts.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const AMOUNT = 76_543;
let seq = 0;

type World = { bank: number; goal: number };
/** A cuenta corriente and a Fintual goal with one deposit in January and one in December of 1812. */
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      clearAggregationCache();
      const n = ++seq;
      const key = `import:panel|vitest-named-lines-${n}`;
      const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_corriente'`).pluck().get();
      const bank = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-named-lines-${n}`, key, key).lastInsertRowid);
      const goal = declareFintualGoal({ goalId: `99007${n}`, name: `Vitest Named ${n}`, fundName: "Vitest Fund", publicSerie: 990077, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId;
      const w = { bank, goal };
      broker(w, "1812-01-10", 500);
      broker(w, "1812-12-10", 500);
      fn(w);
    });
  } finally {
    clearAggregationCache();
  }
};
const rut = (slug: BrokerSlug): string => String(db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = ? AND kind = 'rut'`).pluck().get(slug)).padStart(10, "0");
const broker = (w: World, day: string, amount: number, flowKind: string | null = null) =>
  insertMovement({ accountId: w.goal, amount, currency: "clp", occurredOn: day, note: "vitest named lines", unitsDelta: flowKind === FLOW_KIND_OPENING_BALANCE ? null : amount > 0 ? 1.5 : -1.5, flowKind, evidence: APP_EVIDENCE });
const bankLine = (w: World, day: string, amount: number, description = `${rut("fintual")} Transf.`) =>
  withFixtureFacts(
    insertMovement({ accountId: w.bank, amount, currency: "clp", occurredOn: day, note: `import:cartola|${day.slice(0, 7)}|Principal|${description}|on:${day}|amt:${amount}|idx:${++seq}`, evidence: APP_EVIDENCE })
  );
const found = (w: World) => listBrokerNamedLines().filter((l) => l.account_id === w.bank).map((l) => [l.movement_id, l.reason]);
const onPage = (w: World) => classifyDepositsReconciliation().broker_lines.filter((l) => l.account_id === w.bank).map((l) => l.movement_id);

describe("bank lines that name a broker", () => {
  it("say whether the broker's history covers their day", world((w) => {
    const old = bankLine(w, "1811-06-05", AMOUNT);
    const inside = bankLine(w, "1812-06-05", AMOUNT);
    const late = bankLine(w, "1812-12-20", AMOUNT);
    // Five days before the last day on file: the deposit, or the withdrawal's mail, may still arrive.
    const debit = bankLine(w, "1812-12-08", -AMOUNT);
    const credit = bankLine(w, "1812-12-06", AMOUNT);
    expect(found(w)).toEqual([[late, "after_last_document"], [debit, "after_last_document"], [credit, "after_last_document"], [inside, "no_matching_row"], [old, "before_first_document"]]);
  }));

  it("do not take a balance held before the first document for a document", world((w) => {
    broker(w, "1811-01-01", 900, FLOW_KIND_OPENING_BALANCE);
    const old = bankLine(w, "1811-06-05", AMOUNT);
    expect(found(w)).toEqual([[old, "before_first_document"]]);
  }));

  it("take a wire paired into a transfer for the broker's history, though the bank's document is its evidence", world((w) => {
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.goal);
    for (const day of ["1812-02-10", "1812-11-10"]) promoteBankCreditToTransfer(bankLine(w, day, 900), w.goal, w.bank, "vitest named lines", "1.5", day);
    const inside = bankLine(w, "1812-06-05", AMOUNT);
    const old = bankLine(w, "1812-01-05", AMOUNT);
    expect(found(w)).toEqual([[inside, "no_matching_row"], [old, "before_first_document"]]);
  }));

  it("are only those whose text names a broker the install has", world((w) => {
    bankLine(w, "1812-06-05", AMOUNT, "0777777777 Transf.");
    expect(found(w)).toEqual([]);
    const named = bankLine(w, "1812-06-06", AMOUNT);
    expect(found(w)).toEqual([[named, "no_matching_row"]]);
  }));

  it("leave the list with the broker's movement: paired by the income filter, or a deposit still free", world((w) => {
    // Ten days later: past the mirror window, inside the income filter's.
    bankLine(w, "1812-06-15", AMOUNT);
    broker(w, "1812-06-05", -AMOUNT);
    bankLine(w, "1812-08-05", -AMOUNT);
    broker(w, "1812-08-06", AMOUNT);
    expect(found(w).filter(([, reason]) => reason !== "waiting_for_person")).toEqual([]);
    expect(onPage(w)).toEqual([]);
  }));

  it("keep a line whose pesos the broker moved the same way, or outside the window", world((w) => {
    const credit = bankLine(w, "1812-06-05", AMOUNT);
    broker(w, "1812-06-04", AMOUNT);
    broker(w, "1812-05-01", -AMOUNT);
    expect(found(w)).toEqual([[credit, "no_matching_row"]]);
  }));

  it("keep the second of two credits when one withdrawal explains the first", world((w) => {
    broker(w, "1812-06-05", -AMOUNT);
    bankLine(w, "1812-06-14", AMOUNT);
    const second = bankLine(w, "1812-06-15", AMOUNT);
    expect(found(w)).toEqual([[second, "no_matching_row"]]);
  }));

  it("leave to the mirrors panel a line it offers, listed here only while the page does not list its broker's row", world((w) => {
    const line = bankLine(w, "1812-06-05", -AMOUNT);
    broker(w, "1812-06-06", AMOUNT);
    expect(found(w)).toEqual([[line, "waiting_for_person"]]);
    expect(onPage(w)).toEqual([]);
  }));

  it("come back once a person says the pair is not one", world((w) => {
    const line = bankLine(w, "1812-06-05", -AMOUNT);
    const deposit = broker(w, "1812-06-06", AMOUNT);
    db.prepare(`INSERT INTO movement_mirror_pair_rejections (out_movement_id, in_movement_id) VALUES (?, ?)`).run(line, deposit);
    expect(found(w)).toEqual([[line, "no_matching_row"]]);
    expect(onPage(w)).toEqual([line]);
  }));

  it("reach the page by month, with the bank's text and sign, and write nothing", world((w) => {
    const debit = bankLine(w, "1812-06-05", -AMOUNT);
    const changes = db.prepare(`SELECT total_changes()`).pluck();
    const before = changes.get();
    const page = buildDepositsReconciliationPagePayload("clp").broker_lines;
    expect(changes.get()).toBe(before);
    const month = page.months.find((m) => m.month === "1812-06");
    expect(month?.rows).toEqual([
      { movement_id: debit, occurred_on: "1812-06-05", account_id: w.bank, account_name: expect.stringContaining("vitest-named-lines"), description: expect.stringContaining(rut("fintual")), amount: -AMOUNT, reason: "no_matching_row" },
    ]);
  }));

  it("raise one condition per broker for the recent lines inside its history, which ends with the movement", world((w) => {
    bankLine(w, "1811-06-05", AMOUNT);
    // An old hole inside the history: on the page only.
    bankLine(w, "1812-03-05", AMOUNT);
    bankLine(w, "1812-06-05", AMOUNT);
    bankLine(w, "1812-07-05", -AMOUNT);
    const own = () => checkBrokerLines(listBrokerNamedLines().filter((l) => l.account_id === w.bank), "1812-07-20", { redemptions: [], sent_back_wires: [] });
    const sections = [{ section: "broker_lines" as const, prefixes: ["broker-lines:"], run: own }];
    expect(own().findings.map((f) => f.key)).toEqual(["broker-lines:fintual"]);
    expect(own().findings[0]?.body).toContain("2 bank movements name fintual (1 in, 1 out, 1812-06-05 to 1812-07-05)");
    runLedgerIntegrityCheck({ dryRun: false }, sections);
    expect(openAppMessageKeys("broker-lines:")).toEqual(["broker-lines:fintual"]);
    broker(w, "1812-06-04", -AMOUNT);
    broker(w, "1812-07-06", AMOUNT);
    runLedgerIntegrityCheck({ dryRun: false }, sections);
    expect(openAppMessageKeys("broker-lines:")).toEqual([]);
  }));

  it("raise it for a line after the broker's last movement only once the movement had time to arrive", world((w) => {
    bankLine(w, "1812-12-20", AMOUNT);
    const keys = (today: string) => checkBrokerLines(listBrokerNamedLines().filter((l) => l.account_id === w.bank), today, { redemptions: [], sent_back_wires: [] }).findings.map((f) => f.key);
    expect(keys("1813-01-03")).toEqual([]);
    expect(keys("1813-01-04")).toEqual(["broker-lines:fintual"]);
  }));
});

describe("withdrawals with no bank credit", () => {
  /** What the nightly check says of the goal's withdrawals on `today`. */
  const findings = (w: World, today: string) =>
    checkBrokerLines([], today, { redemptions: classifyDepositsReconciliation().redemptions.filter((r) => r.account_id === w.goal), sent_back_wires: [] }).findings;
  const cartola = (w: World, month: string) =>
    db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file) VALUES (?, ?, ?)`).run(w.bank, month, `vitest-named-lines-${++seq}.xlsx`);

  it("raise one condition while recent, once the window has passed and the statements cover it", world((w) => {
    broker(w, "1812-06-25", -AMOUNT);
    cartola(w, "1812-06");
    // The window ends on 9 July, a day no document answers for yet.
    expect(findings(w, "1812-07-20")).toEqual([]);
    cartola(w, "1812-07");
    expect(findings(w, "1812-07-09")).toEqual([]);
    expect(findings(w, "1812-07-10").map((f) => f.key)).toEqual(["broker-lines:withdrawals"]);
    expect(findings(w, "1812-07-10")[0]?.body).toContain("1 with no credit in its documents, 0 whose credit nothing proves");
    expect(findings(w, "1812-10-24")).toHaveLength(1);
    // Old history stays on the page only.
    expect(findings(w, "1812-10-25")).toEqual([]);
  }));

  it("raise nothing where a statement is missing, and end when the credit arrives", world((w) => {
    broker(w, "1812-06-05", -AMOUNT);
    expect(findings(w, "1812-07-10")).toEqual([]);
    cartola(w, "1812-06");
    expect(findings(w, "1812-07-10")).toHaveLength(1);
    bankLine(w, "1812-06-15", AMOUNT);
    expect(findings(w, "1812-07-10")).toEqual([]);
  }));

  it("raise it though the last statement came only on its latest day", world((w) => {
    broker(w, "1812-06-17", -AMOUNT);
    cartola(w, "1812-06");
    cartola(w, "1812-07");
    // The window ends on 1 July and July's cartola is late from 25 August: over 60 days after the withdrawal.
    expect(findings(w, "1812-08-25")).toHaveLength(1);
  }));

  it("wait for every checking account that still gets statements", world((w) => {
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista'`).pluck().get();
    const vista = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(group, `vitest-named-lines-vista-${++seq}`).lastInsertRowid);
    broker(w, "1812-06-05", -AMOUNT);
    cartola(w, "1812-06");
    cartola({ ...w, bank: vista }, "1812-05");
    expect(findings(w, "1812-07-10")).toEqual([]);
    // Until its own would be late: the account may have closed.
    expect(findings(w, "1812-07-25")).toHaveLength(1);
    cartola({ ...w, bank: vista }, "1812-06");
    expect(findings(w, "1812-07-10")).toHaveLength(1);
  }));

  it("raise it for a credit that fits two institutions", world((w) => {
    const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__fondo_reserva'`).pluck().get();
    const other = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`).run(group, `vitest-named-lines-other-${++seq}`).lastInsertRowid);
    insertMovement({ accountId: other, amount: -AMOUNT, currency: "clp", occurredOn: "1812-06-05", note: "vitest named lines", unitsDelta: -1.5, evidence: APP_EVIDENCE });
    broker(w, "1812-06-05", -AMOUNT);
    bankLine(w, "1812-06-06", AMOUNT, "0777777777 Transf.");
    expect(findings(w, "1812-06-19")).toEqual([]);
    expect(findings(w, "1812-06-20")[0]?.body).toContain("0 with no credit in its documents, 1 whose credit nothing proves");
  }));
});

describe("wires to a fund the bank may have sent back", () => {
  it("raise one condition while recent, in place of the broker's, which ends with the answer", world((w) => {
    const wire = bankLine(w, "1812-06-05", -AMOUNT, `${rut("fintual")} Transf a FINTUAL ADMINISTRADORA G`);
    const back = bankLine(w, "1812-06-09", AMOUNT, "ABONO TRANSFERENCIA ELECTRONICA");
    const keys = (today: string) => {
      const page = classifyDepositsReconciliation();
      const lines = listBrokerNamedLines().filter((l) => l.account_id === w.bank);
      return checkBrokerLines(lines, today, { redemptions: [], sent_back_wires: page.sent_back_wires.filter((r) => r.account_id === w.bank) }).findings.map((f) => f.key);
    };
    expect(listBrokerNamedLines().find((l) => l.movement_id === wire)).toMatchObject({ reason: "waiting_for_person", waits_on: [back] });
    expect(onPage(w)).toEqual([]);
    expect(keys("1812-06-19")).toEqual([]);
    expect(keys("1812-06-20")).toEqual(["broker-lines:sent-back-wires"]);
    // Old ones are on the page only.
    expect(keys("1812-11-20")).toEqual([]);
    expect(classifyDepositsReconciliation().sent_back_wires.find((r) => r.movement_id === wire)?.offers).toHaveLength(1);
    confirmCapitalReturn(wire, [back]);
    expect(keys("1812-06-20")).toEqual([]);
    expect(found(w)).toEqual([]);
  }));
});
