/** Term deposits against their checking lines. Invented deposits and accounts, each case in a rolled-back transaction. */
import type { TermDepositCertificatePayload, TermDepositReceiptPayload } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { settleAutomaticMirrorPairs, undoAutomaticMirrorPair } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { undoConfirmedMirrorPair } from "./confirmedMirrorPairs.js";
import { db } from "./db.js";
import { expectedBankInterest } from "./f22/bankInterest.js";
import { flowArrival, maxFirstSeenSeq, movementArrival, olderArrival, setFlowArrival } from "./flows/flowFirstSeen.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import "./checkingRestatementCarry.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { putFlowCategory, type CategorySetBy } from "./flows/flowCategories.js";
import { checkingGastosMovementBelongs, checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { markOutsideDeposits } from "./flowsCheckingIncomeOverrides.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { gastosShareOfLine } from "./flowsExpensesGastos.js";
import { unlinkHandDeposit } from "./handDepositLinks.js";
import { buildFlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { buildDepositsReconciliationPagePayload } from "./flowsDepositsReconciliation.js";
import { IngestConflict, rolledBack } from "./ingestReceiver.js";
import { checkOwnTransfers } from "./ledgerIntegrity.js";
import { buildLatestMovementsOrder } from "./latestMovements.js";
import { runRestatedDepositArrivals607 } from "./migrationHooks/restatedDepositArrivals607.js";
import { convertMirrorPairs, rejectMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { termDepositPeriods } from "./termDepositPeriods.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { savingsDepositOf } from "./outsideDeposits.js";
import { applyTermDepositCertificate, applyTermDepositReceipt, settleTermDeposits } from "./termDeposits.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const NUMBER = "099900000001";
const OTHER = "099900000002";
const PRINCIPAL = 1_000_000;
const PAYOUT = 1_006_000;
/** 2024-05-13 is a Monday. */
const [OPENED, RENEWED, ENDED] = ["2024-03-04", "2024-04-08", "2024-05-13"];
const TODAY = "2024-12-31";
const DESK = "Cargo Mercado Capitales";

let seq = 0;
function account(groupSlug: string): number {
  const key = `import:panel|vitest-dap-pair-${++seq}`;
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).pluck().get(groupSlug);
  return Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, ?, ?)`).run(group, `vitest-dap-pair-${seq}`, key, key).lastInsertRowid);
}
type World = { corriente: number; vista: number; dap: number };
const world = (fn: (w: World) => void) => () => {
  try {
    rolledBack(() => {
      // The synthetic person's own deposit account would be the one used.
      const vistaGroup = db.prepare(`SELECT id FROM asset_groups WHERE slug = 'cash_eqs__cuenta_vista'`).pluck().get();
      for (const id of db.prepare(`SELECT id FROM accounts`).pluck().all() as number[]) {
        if (accountKindSlugForAccountId(id) === "dap") db.prepare(`UPDATE accounts SET asset_group_id = ? WHERE id = ?`).run(vistaGroup, id);
      }
      const w = { corriente: account("cash_eqs__cuenta_corriente"), vista: account("cash_eqs__cuenta_vista"), dap: account("cash_eqs__dap") };
      clearAggregationCache();
      fn(w);
    });
  } finally {
    clearAggregationCache();
  }
};

const line = (day: string, amount: number, description: string, document_no = ""): ParsedCheckingMovement => ({ occurred_on: day, amount_clp: amount, branch: "Principal", description, document_no });
const charge = (number = NUMBER, day = OPENED, amount = PRINCIPAL) => line(day, -amount, DESK, number.slice(-7));
const credit = (number = NUMBER, day = ENDED, amount = PAYOUT) => line(day, amount, `DAP ${number} ABONADO`, number.slice(-7));
function cartola(accountId: number, month: string, movements: ParsedCheckingMovement[], opening = 9_000_000, opts: { again?: true; settle?: false } = {}): void {
  const logs: Parameters<typeof finishCartolaImportRun>[2] = [];
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
  const c = {
    source_file: `${month} cartola ${accountId}.xlsx`, period_month: month, period_from: `${month}-01`, period_to: last,
    saldo_inicial_clp: opening, saldo_final_clp: opening + movements.reduce((s, m) => s + m.amount_clp, 0), movements, skipped: [], notes: [],
  };
  importCartolaList(accountId, [{ cartola: c, label: c.source_file }], { forceReimport: opts.again }, logs);
  finishCartolaImportRun(accountId, {}, logs);
  expect(logs.flatMap((l) => l.problems ?? [])).toEqual([]);
  if (opts.settle !== false) settleAutomaticMirrorPairs();
}
const receipt = (p: Partial<TermDepositReceiptPayload> = {}) =>
  applyTermDepositReceipt(
    { bank: "santander", deposit_number: NUMBER, event: "opened", currency: "clp", principal: PRINCIPAL, payout: 1_003_000, start_on: OPENED, end_on: "2024-04-06", renewable: true, ...p },
    `<vitest-dap-pair-${++seq}@example.test>`,
    TODAY
  );
const collected = () => receipt({ event: "collected", principal: 1_003_000, payout: PAYOUT, start_on: RENEWED, end_on: ENDED });
type Period = TermDepositCertificatePayload["periods"][number];
const period = (p: Partial<Period> = {}): Period => ({ deposit_number: NUMBER, currency: "clp", start_on: OPENED, end_on: RENEWED, principal: PRINCIPAL, payout: 1_003_000, real_interest: 1_000, origin: "03", ...p });
const certificate = (periods: Period[] = [period(), period({ start_on: RENEWED, end_on: ENDED, principal: 1_003_000, payout: PAYOUT })], year = 2024, today = TODAY, number = `70000${year}`) =>
  applyTermDepositCertificate(
    { bank: "santander", year, certificate_number: number, periods, totals: { currency: "clp", real_positive: 1_000 * periods.length, real_negative: 0, adjusted_positive: 1_000 * periods.length, adjusted_negative: 0 }, other_rows: 0 },
    today
  );
const hand = (w: World, day: string, amount: number, flowKind: string | null = null) => insertMovement({ accountId: w.dap, amount, currency: "clp", occurredOn: day, note: "by hand", flowKind, evidence: APP_EVIDENCE });

/** The deposit account's ledger: what each row is, whichever ids it has. */
const ledger = (w: World) =>
  db
    .prepare(
      `SELECT m.occurred_on AS day, m.amount_minor AS amount, m.from_account_id AS f, m.to_account_id AS t, m.flow_kind AS kind, r.rule, d.deposit_number AS number, d.part
       FROM movements m LEFT JOIN automatic_mirror_rules r ON r.transfer_movement_id = m.id LEFT JOIN term_deposit_movements d ON d.movement_id = m.id
       WHERE ? IN (m.account_id, m.from_account_id, m.to_account_id) ORDER BY m.occurred_on, m.amount_minor`
    )
    .all(w.dap);
const PAIRED = (w: World) => [
  { day: OPENED, amount: PRINCIPAL, f: w.corriente, t: w.dap, kind: null, rule: "term_deposit", number: NUMBER, part: "principal" },
  { day: RENEWED, amount: -1_003_000, f: null, t: null, kind: null, rule: null, number: NUMBER, part: "payout" },
  { day: RENEWED, amount: 3_000, f: null, t: null, kind: "savings_earnings", rule: null, number: NUMBER, part: "interest" },
  { day: RENEWED, amount: 1_003_000, f: null, t: null, kind: null, rule: null, number: NUMBER, part: "principal" },
  { day: ENDED, amount: 3_000, f: null, t: null, kind: "savings_earnings", rule: null, number: NUMBER, part: "interest" },
  { day: ENDED, amount: PAYOUT, f: w.dap, t: w.corriente, kind: null, rule: "term_deposit", number: NUMBER, part: "payout" },
];
const ofWorld = (w: World) => (l: { account_id: number }) => [w.corriente, w.vista, w.dap].includes(l.account_id);
const waiting = (w: World) => oneSidedOwnTransfers().filter(ofWorld(w));
/** Every row of the three accounts with what is on file of it, whichever ids they have. */
const stored = (w: World) =>
  db
    .prepare(
      `SELECT m.account_id, m.from_account_id, m.to_account_id, m.occurred_on, m.amount_minor, m.units_delta, m.note, m.flow_kind, d.deposit_number, d.part,
              e.source_kind, e.document_key, e.stated_on, e.stated_amount_minor, e.stated_description, e.stated_document_no, e.stated_period, e.stated_branch, e.stated_position,
              (SELECT group_concat(p.account_id || ' ' || p.posted_on) FROM movement_bank_postings p WHERE p.movement_id = m.id) AS posted
       FROM movements m LEFT JOIN term_deposit_movements d ON d.movement_id = m.id LEFT JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id
       WHERE m.account_id IN (@corriente, @vista, @dap) OR m.from_account_id IN (@corriente, @vista, @dap) OR m.to_account_id IN (@corriente, @vista, @dap)
       ORDER BY m.occurred_on, m.amount_minor, m.account_id`
    )
    .all(w);
const offered = (w: World) => listMirrorPairCandidates().filter((c) => ofWorld(w)(c.out) || ofWorld(w)(c.in));
const spent = (w: World) => buildFlowsExpenseLines().filter((l) => l.account_id === w.corriente);
const permutations = <T>(xs: T[]): T[][] => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r])));

describe("a term deposit and its checking lines", () => {
  const documents: Record<string, (w: World) => void> = {
    opened: () => receipt(),
    certificate: () => certificate(),
    charge: (w) => cartola(w.corriente, "2024-03", [charge()]),
    credit: (w) => cartola(w.corriente, "2024-05", [credit()]),
  };
  it.each(permutations(Object.keys(documents)).map((order) => [order.join(", "), order] as const))("are the same two transfers after the payout's receipt, %s", (_name, order) =>
    world((w) => {
      // The payout's receipt alone says the deposit began at its last renewal: whatever comes next restates it.
      collected();
      for (const d of order) documents[d]!(w);
      expect(ledger(w)).toEqual(PAIRED(w));
      expect(waiting(w)).toEqual([]);
      const ids = db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all();
      expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
      expect(settleAutomaticMirrorPairs()).toEqual({ converted: [], withdrawn: 0 });
      expect(db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all()).toEqual(ids);
    })()
  );

  it("a certificate after both mails and the cartola adds nothing and pairs nothing again", world((w) => {
    receipt();
    collected();
    cartola(w.corriente, "2024-03", [charge()]);
    cartola(w.corriente, "2024-05", [credit()]);
    // One mail ends the day the other's period begins: the renewal is stated already.
    expect(ledger(w)).toEqual(PAIRED(w));
    const ids = db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all();
    expect(certificate().rows_changed).toBe(0);
    expect(db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all()).toEqual(ids);
  }));

  it("pair where the money was paid, the next bank day of a row entered on the day before", world((w) => {
    receipt();
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, OPENED, PRINCIPAL);
    // Friday 10 May, credited on Monday.
    hand(w, "2024-05-10", 6_000, "savings_earnings");
    hand(w, "2024-05-10", -PAYOUT);
    cartola(w.corriente, "2024-03", [charge()]);
    cartola(w.vista, "2024-05", [line(ENDED, PAYOUT, `COBRO VVISTA ${NUMBER}`, NUMBER.slice(-7))]);
    expect(ledger(w)).toMatchObject([
      { day: OPENED, f: w.corriente, t: w.dap, rule: "term_deposit", part: null },
      { day: "2024-05-10", amount: 6_000, rule: null },
      { day: "2024-05-10", f: w.dap, t: w.vista, rule: "term_deposit", part: null },
    ]);
    expect(settleTermDeposits(TODAY)).toMatchObject({ rows_changed: 0, covered: [NUMBER] });
  }));

  // The transfer takes the row's day, and the statements are held to the day the bank posted the credit.
  it.each([["the row first", true], ["the row last", false]] as const)("a payout credited in the next month agrees with every statement, %s", (_name, rowFirst) =>
    world((w) => {
      receipt({ event: "collected", principal: 1_003_000, payout: PAYOUT, start_on: "2024-04-26", end_on: "2024-05-31" });
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
      // Friday 31 May, credited on Monday 3 June.
      const row = () => hand(w, "2024-05-31", -PAYOUT);
      if (rowFirst) row();
      cartola(w.corriente, "2024-05", [line("2024-05-02", 1_000, "Invented credit")]);
      cartola(w.corriente, "2024-06", [credit(NUMBER, "2024-06-03")], 9_001_000);
      if (!rowFirst) row();
      settleAutomaticMirrorPairs();
      const paired = [expect.objectContaining({ day: "2024-05-31", f: w.dap, t: w.corriente, rule: "term_deposit" })];
      expect(ledger(w)).toEqual(paired);
      cartola(w.corriente, "2024-07", [line("2024-07-02", 1_000, "Invented credit")], 9_001_000 + PAYOUT);
      expect(ledger(w)).toEqual(paired);
    })()
  );

  it("a renewal of the same day takes no line, whatever has its pesos", world((w) => {
    receipt();
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, RENEWED, 1_003_000);
    hand(w, ENDED, -PAYOUT);
    cartola(w.corriente, "2024-03", [charge()]);
    cartola(w.corriente, "2024-04", [line(RENEWED, -1_003_000, DESK, "7654321"), line(RENEWED, 1_003_000, `DAP ${OTHER} ABONADO`, OTHER.slice(-7))], 8_000_000);
    certificate();
    // The life before the row by hand: opened from the charge, paid into that row the same day.
    expect(ledger(w)).toMatchObject([
      { day: OPENED, f: w.corriente, rule: "term_deposit", part: "principal" },
      { day: RENEWED, amount: -1_003_000, rule: null, part: "payout" },
      { day: RENEWED, amount: 3_000, part: "interest" },
      { day: RENEWED, amount: 1_003_000, rule: null, part: null },
      { day: ENDED, amount: -PAYOUT, rule: null },
    ]);
    expect(offered(w)).toEqual([]);
    expect(waiting(w).map((l) => [l.account_id, l.occurred_on])).toEqual([[w.dap, ENDED], [w.corriente, RENEWED]]);
  }));
});

describe("the documents read again", () => {
  /** The payout's row is on Friday 31 May, and the bank credits it on Monday 3 June. */
  const june = [credit(NUMBER, "2024-06-03")];
  const paidOverTheMonthEnd = (w: World, settle?: false) => {
    receipt();
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, OPENED, PRINCIPAL);
    hand(w, "2024-05-31", -PAYOUT);
    cartola(w.corriente, "2024-03", [charge()], 9_000_000, { settle });
    cartola(w.corriente, "2024-06", june, 8_000_000, { settle });
  };
  const transfers = (w: World) => db.prepare(`SELECT id FROM movements WHERE @dap IN (from_account_id, to_account_id) ORDER BY occurred_on`).pluck().all(w) as number[];

  it("write nothing, and a fuller cartola adds only its new line", world((w) => {
    paidOverTheMonthEnd(w);
    const before = stored(w);
    expect(transfers(w)).toHaveLength(2);
    cartola(w.corriente, "2024-06", june, 8_000_000, { again: true });
    cartola(w.corriente, "2024-03", [charge()], 9_000_000, { again: true });
    receipt();
    expect(stored(w)).toEqual(before);
    cartola(w.corriente, "2024-06", [...june, line("2024-06-05", 50, "Invented credit")], 8_000_000, { again: true });
    expect(stored(w).filter((r) => (r as { amount_minor: number }).amount_minor !== 50)).toEqual(before);
  }));

  it("an undone pair is the two rows it was, and stays refused when the cartola is read again", world((w) => {
    paidOverTheMonthEnd(w, false);
    const before = stored(w);
    settleAutomaticMirrorPairs();
    const made = transfers(w);
    expect(made).toHaveLength(2);
    for (const id of made) undoAutomaticMirrorPair(id);
    expect(stored(w)).toEqual(before);
    cartola(w.corriente, "2024-03", [charge()], 9_000_000, { again: true });
    cartola(w.corriente, "2024-06", [...june, line("2024-06-05", 50, "Invented credit")], 8_000_000, { again: true });
    expect(transfers(w)).toEqual([]);
  }));
});

describe("what the ledger already covered never arrives again", () => {
  const [R1, R2, LAST] = ["2024-04-03", "2024-05-03", "2024-06-03"];
  const opening = () => receipt({ end_on: R1 });
  const payout = () => receipt({ event: "collected", principal: 1_006_000, payout: 1_009_000, start_on: R2, end_on: LAST });
  const p1 = period({ end_on: R1 });
  const p2 = period({ start_on: R1, end_on: R2, principal: 1_003_000, payout: 1_006_000 });
  const p3 = period({ start_on: R2, end_on: LAST, principal: 1_006_000, payout: 1_009_000 });
  type Row = { id: number; day: string; part: string; renewed_on: string; seq: number | null };
  const rows = () =>
    db
      .prepare(
        `SELECT m.id, m.occurred_on AS day, d.part, d.renewed_on, s.first_seen_seq AS seq FROM term_deposit_movements d JOIN movements m ON m.id = d.movement_id
         LEFT JOIN flow_first_seen s ON s.flow_id = m.flow_id WHERE d.deposit_number = ? ORDER BY m.occurred_on, d.part, m.id`
      )
      .all(NUMBER) as Row[];
  const of = (day: string) => rows().filter((r) => r.day === day);
  const row = (day: string, part: string) => of(day).find((r) => r.part === part)!;
  /** Something else reaches the app: the deposit's rows are no longer on top. */
  const somethingNew = (w: World) => insertMovement({ accountId: w.vista, amount: 77_000, currency: "clp", occurredOn: TODAY, note: "vitest later", evidence: APP_EVIDENCE });
  const top = (n: number) => buildLatestMovementsOrder(n).map((r) => r.row.arrival_key);
  const changes = () => db.prepare(`SELECT total_changes()`).pluck().get();

  it("hidden renewals a certificate states later take the place of the end that covered them", world((w) => {
    opening();
    payout();
    expect(rows().map((r) => r.day)).toEqual([OPENED, LAST, LAST]);
    const covering = movementArrival(row(LAST, "interest").id);
    somethingNew(w);
    const [seq, first] = [maxFirstSeenSeq(), top(1)];
    expect(certificate([p1, p2, p3]).rows_changed).toBe(7);
    expect([...of(R1), ...of(R2)].map((r) => movementArrival(r.id))).toEqual(Array(6).fill(covering));
    expect([maxFirstSeenSeq(), top(1)]).toEqual([seq, first]);
    const before = changes();
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    expect(changes()).toBe(before);
  }));

  it("takes the arrival of an end from before the stamps: none", world(() => {
    opening();
    payout();
    for (const r of of(LAST)) setFlowArrival(movementFlowId(r.id), { kind: "before_stamps" });
    certificate([p1, p2, p3]);
    expect([...of(R1), ...of(R2)].map((r) => flowArrival(movementFlowId(r.id)).kind)).toEqual(Array(6).fill("before_stamps"));
  }));

  it("a renewal later than everything booked leads, once", world((w) => {
    opening();
    somethingNew(w);
    const seq = maxFirstSeenSeq();
    certificate([p1, p2, p3]);
    expect([...of(R1), ...of(R2), ...of(LAST)].every((r) => r.seq! > seq)).toBe(true);
    expect(row(OPENED, "principal").seq).toBeLessThan(seq);
    const placed = rows();
    settleTermDeposits(TODAY);
    expect(rows()).toEqual(placed);
  }));

  it("the certificate first: the mails after it bring nothing new", world(() => {
    certificate([p1, p2, p3]);
    const placed = rows();
    opening();
    payout();
    expect(rows()).toEqual(placed);
  }));

  it("an end that was a renewal keeps its rows, and the later end leads", world((w) => {
    certificate([p1]);
    const booked = of(R1);
    expect(booked.map((r) => r.part)).toEqual(["interest", "payout"]);
    somethingNew(w);
    const seq = maxFirstSeenSeq();
    certificate([p1, p2], 2024, TODAY, "700012024");
    expect(of(R1).filter((r) => r.part !== "principal")).toEqual(booked.map((r) => ({ ...r, renewed_on: R1 })));
    // It was thought to have ended: that it went on is as new as its later end.
    expect(row(R1, "principal").seq).toBeGreaterThan(seq);
    expect(of(R2).map((r) => [r.part, r.renewed_on, r.seq! > seq])).toEqual([["interest", "", true], ["payout", "", true]]);
  }));

  it("an opening that was a renewal keeps its row, and the periods before it are new", world((w) => {
    payout();
    const { id, seq } = row(R2, "principal");
    somethingNew(w);
    const last = maxFirstSeenSeq();
    certificate([p1, p2, p3]);
    expect(row(R2, "principal")).toEqual({ id, day: R2, part: "principal", renewed_on: R2, seq });
    expect(row(OPENED, "principal").seq).toBeGreaterThan(last);
  }));

  it("a new period is new, and the renewals before it that arrive with it are not", world((w) => {
    opening();
    payout();
    const booked = of(LAST).map((r) => movementArrival(r.id));
    const covering = booked.reduce(olderArrival);
    somethingNew(w);
    const seq = maxFirstSeenSeq();
    // The end it had turns out a renewal, and the next period ends just now.
    const NOW = "2024-12-30";
    db.prepare(`DELETE FROM term_deposit_receipts WHERE deposit_number = ? AND event = 'collected'`).run(NUMBER);
    db.prepare(
      `INSERT INTO term_deposit_receipts (bank, deposit_number, event, currency, principal_minor, payout_minor, start_on, end_on, renewable, message_id)
       VALUES ('santander', ?, 'collected', 'clp', 1009000, 1012000, ?, ?, 1, '<vitest-dap-later@test>')`
    ).run(NUMBER, LAST, NOW);
    certificate([p1, p2, p3, period({ start_on: LAST, end_on: NOW, principal: 1_009_000, payout: 1_012_000 })], 2024, NOW);
    expect([...of(R1), ...of(R2)].map((r) => movementArrival(r.id))).toEqual(Array(6).fill(covering));
    expect(of(NOW).map((r) => r.seq! > seq)).toEqual([true, true]);
    expect(row(LAST, "principal").seq).toBeGreaterThan(seq);
    expect(["interest", "payout"].map((part) => movementArrival(row(LAST, part).id))).toEqual(booked);
  }));

  it("migration 607 leaves the periods before the opening a deposit had, as the settle does", world(() => {
    payout();
    certificate([p1, p2, p3]);
    const placed = rows();
    runRestatedDepositArrivals607(db);
    expect(rows()).toEqual(placed);
  }));

  it("migration 607 carries an arrival through renewals split off one after another, and once is enough", world(() => {
    const [FIRST, SECOND, THIRD] = ["2023-10-03", "2023-11-06", "2024-01-08"];
    receipt({ start_on: FIRST, end_on: SECOND });
    receipt({ event: "collected", principal: 1_006_000, payout: 1_009_000, start_on: THIRD, end_on: LAST });
    const covering = of(LAST).map((r) => movementArrival(r.id)).reduce(olderArrival);
    certificate([period({ start_on: SECOND, end_on: THIRD, principal: 1_003_000, payout: 1_006_000 }), period({ start_on: THIRD, end_on: LAST, principal: 1_006_000, payout: 1_009_000 })]);
    certificate([period({ start_on: FIRST, end_on: SECOND })], 2023);
    const stamps = () => rows().map((r) => r.seq);
    const right = stamps();
    const split = [...of(THIRD), ...of(SECOND)];
    expect(split).toHaveLength(6);
    for (const r of split) setFlowArrival(movementFlowId(r.id), { kind: "stamped", stamp: { on: "2099-01-01", at: "2099-01-01T00:00:00.000Z", seq: maxFirstSeenSeq() + 1 } });
    runRestatedDepositArrivals607(db);
    expect(split.map((r) => movementArrival(r.id))).toEqual(split.map(() => covering));
    expect(stamps()).toEqual(right);
    const settled = changes();
    runRestatedDepositArrivals607(db);
    expect(changes()).toBe(settled);
  }));

  it("migration 607 puts back what was stamped again, the paired end included, and nothing else", world((w) => {
    opening();
    payout();
    cartola(w.corriente, "2024-03", [charge()]);
    certificate([p1, p2, p3]);
    cartola(w.corriente, "2024-06", [credit(NUMBER, LAST, 1_009_000)]);
    expect(db.prepare(`SELECT COUNT(*) FROM movement_mirror_merges WHERE transfer_movement_id = ?`).pluck().get(row(LAST, "payout").id)).toBe(1);
    const all = () => db.prepare(`SELECT * FROM flow_first_seen ORDER BY flow_id`).all();
    const right = all();
    const settled = changes();
    runRestatedDepositArrivals607(db);
    expect(changes()).toBe(settled);
    // As the settle left them before: each with a stamp of its own.
    for (const r of [...of(R1), ...of(R2)]) setFlowArrival(movementFlowId(r.id), { kind: "stamped", stamp: { on: "2099-01-01", at: "2099-01-01T00:00:00.000Z", seq: maxFirstSeenSeq() + 1 } });
    runRestatedDepositArrivals607(db);
    expect(all()).toEqual(right);
  }));

  it("migration 607 leaves the renewals booked with their end, or before it, where they are", world(() => {
    certificate([p1, p2, p3]);
    const placed = rows();
    runRestatedDepositArrivals607(db);
    expect(rows()).toEqual(placed);
  }));
});

describe("a deposit whose first periods no certificate states yet", () => {
  const [FIRST, SECOND, TYPED, LAST] = ["2023-10-03", "2023-11-06", "2023-12-05", "2024-01-08"];
  const typed = (w: World) => {
    hand(w, TYPED, PAYOUT);
    hand(w, LAST, 3_000, "savings_earnings");
    hand(w, LAST, -1_009_000);
  };
  const mail = () => receipt({ start_on: FIRST, end_on: SECOND });
  const of2024 = () => certificate([period({ start_on: TYPED, end_on: LAST, principal: PAYOUT, payout: 1_009_000 })]);
  const of2023 = (second: Partial<Period> = {}, today = TODAY) =>
    certificate([period({ start_on: FIRST, end_on: SECOND }), period({ start_on: SECOND, end_on: TYPED, principal: 1_003_000, payout: PAYOUT, ...second })], 2023, today);
  const row = (day: string, amount: number, part: string | null) => ({ day, amount, f: null, t: null, kind: part === "interest" ? "savings_earnings" : null, rule: null, number: part && NUMBER, part });
  const REAL = (w: World) => [
    { ...row(FIRST, PRINCIPAL, "principal"), f: w.corriente, t: w.dap, rule: "term_deposit" },
    row(SECOND, -1_003_000, "payout"),
    row(SECOND, 3_000, "interest"),
    row(SECOND, 1_003_000, "principal"),
    row(TYPED, -PAYOUT, "payout"),
    row(TYPED, 3_000, "interest"),
    row(TYPED, PAYOUT, null),
    row(LAST, -1_009_000, null),
    { ...row(LAST, 3_000, "interest"), number: null, part: null },
  ];
  const documents: Record<string, (w: World) => void> = {
    mail,
    charge: (w) => cartola(w.corriente, "2023-10", [charge(NUMBER, FIRST)]),
    "2023": () => of2023(),
    "2024": of2024,
  };
  it.each(permutations(Object.keys(documents)).map((order) => [order.join(", "), order] as const))("has each month's interest in its month, %s", (_name, order) =>
    world((w) => {
      typed(w);
      for (const d of order) documents[d]!(w);
      // Every poll that imports a statement ends with this.
      settleTermDeposits(TODAY);
      expect(ledger(w)).toEqual(REAL(w));
      expect(offered(w)).toEqual([]);
      expect(waiting(w).map((l) => l.occurred_on)).toEqual([LAST]);
      const before = stored(w);
      expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
      expect(of2023().rows_changed + of2024().rows_changed).toBe(0);
      expect(stored(w)).toEqual(before);
    })()
  );

  const marks = (w: World) => db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? ORDER BY as_of_date`).all(w.dap);
  const total = (w: World, kind: string | null) => (ledger(w) as { amount: number; kind: string | null; t: number | null }[]).filter((r) => r.kind === kind).reduce((n, r) => n + r.amount, 0);

  it.each(["the rule", "a person", "a refusal"])("the earlier certificate restates only the stretch it states, and what %s said of the opening stays", (who) =>
    world((w) => {
      typed(w);
      mail();
      of2024();
      cartola(w.corriente, "2023-10", [who === "a person" ? line(FIRST, -PRINCIPAL, DESK, "7654321") : charge(NUMBER, FIRST)]);
      settleTermDeposits(TODAY);
      if (who === "a person") convertMirrorPairs(offered(w).map((c) => ({ out_movement_id: c.out.movement_id, in_movement_id: c.in.movement_id })));
      const opening = () => db.prepare(`SELECT id FROM movements WHERE @dap IN (account_id, to_account_id) ORDER BY occurred_on, id LIMIT 1`).pluck().get(w) as number;
      if (who === "a refusal") undoAutomaticMirrorPair(opening());
      const [id, value, interest, others] = [opening(), marks(w), total(w, "savings_earnings"), total(w, null)];
      const ids = db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all() as number[];
      // With the renewal not stated, both months' interest is one row on the last day.
      expect(ledger(w)).toContainEqual(row(TYPED, 6_000, "interest"));
      expect(of2023().rows_changed).toBe(4);
      expect(opening()).toBe(id);
      expect(db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all()).toEqual([...ids, ...[1, 2, 3].map((n) => Math.max(...ids) + n)]);
      expect(ledger(w)[0]).toMatchObject(who === "a refusal" ? { day: FIRST, f: null } : { day: FIRST, f: w.corriente, t: w.dap });
      expect(ledger(w).slice(1)).toEqual(REAL(w).slice(1));
      expect([total(w, "savings_earnings"), total(w, null)]).toEqual([interest, others]);
      expect(marks(w)).toEqual(value);
      settleAutomaticMirrorPairs();
      expect(opening()).toBe(id);
    })()
  );

  it.each<[string, Partial<Period>, { deposit_number: string; on: string; payout: number; principal: number }]>([
    ["another capital than the first period reached", { principal: 1_002_000 }, { deposit_number: NUMBER, on: SECOND, payout: 1_003_000, principal: 1_002_000 }],
    ["another amount than the account's row has", { payout: PAYOUT + 1 }, { deposit_number: NUMBER, on: TYPED, payout: PAYOUT + 1, principal: PAYOUT }],
  ])("a certificate that states %s is refused while a cartola may explain it, and listed after", (_what, second, difference) =>
    world((w) => {
      typed(w);
      mail();
      of2024();
      cartola(w.corriente, "2023-10", [charge(NUMBER, FIRST)]);
      const before = stored(w);
      expect(() => rolledBack(() => of2023(second, "2024-01-20"))).toThrow(IngestConflict);
      expect(stored(w)).toEqual(before);
      expect(of2023(second).open_differences).toEqual([difference]);
      expect(settleTermDeposits(TODAY)).toMatchObject({ rows_changed: 0, open_differences: [difference] });
      // Both rows of the day wait for a line, and nothing after the account's own first row moved.
      const ofDay = waiting(w).filter((l) => l.occurred_on === difference.on).map((l) => l.amount_clp);
      expect(ofDay.sort()).toEqual([-difference.payout, difference.principal].sort());
      expect(total(w, null) + total(w, "savings_earnings")).toBe(0);
    })()
  );
});

it("a renewal that crosses a year end pays each year's interest in its year, whichever certificate comes first", () => {
  const first = period({ start_on: "2023-11-06", end_on: "2023-12-11" });
  const second = period({ start_on: "2023-12-11", end_on: "2024-01-15", principal: 1_003_000, payout: 1_007_000 });
  const years: Record<string, () => unknown> = { "2023": () => certificate([first], 2023), "2024": () => certificate([second], 2024), mail: () => receipt({ start_on: "2023-11-06", end_on: "2023-12-11" }) };
  for (const order of permutations(Object.keys(years))) {
    world((w) => {
      for (const day of ["2023-11-06", "2023-12-11", "2024-01-15"]) db.prepare(`INSERT OR IGNORE INTO uf_daily (date, clp_per_uf) VALUES (?, 36000)`).run(day);
      for (const d of order) years[d]!();
      const interest = (ledger(w) as { day: string; amount: number; kind: string | null }[]).filter((r) => r.kind === "savings_earnings");
      expect(interest.map((r) => [r.day, r.amount])).toEqual([["2023-12-11", 3_000], ["2024-01-15", 4_000]]);
      const paid = (year: number) => {
        const { deposits, unknown } = expectedBankInterest(year, TODAY);
        return { paid: deposits.map((d) => [d.paid_on, d.payout - d.principal]), unknown };
      };
      expect([paid(2023), paid(2024)]).toEqual([{ paid: [["2023-12-11", 3_000]], unknown: [] }, { paid: [["2024-01-15", 4_000]], unknown: [] }]);
    })();
  }
});

describe("a renewal with money added or taken out", () => {
  const [ADDED, TAKEN] = [200_000, 203_000];
  const REACHED = 1_003_000;
  const x = () => receipt({ end_on: RENEWED, renewable: false });
  const y = (principal: number) => receipt({ deposit_number: OTHER, principal, payout: principal + 4_000, start_on: RENEWED, end_on: ENDED });
  const april = (w: World, movements: ParsedCheckingMovement[], again?: true) => cartola(w.corriente, "2024-04", movements, 8_000_000, { again });
  const march = (w: World) => cartola(w.corriente, "2024-03", [charge()]);
  const row = (amount: number, number: string | null, part: string | null) => ({ day: RENEWED, amount, f: null, t: null, kind: part === "interest" ? "savings_earnings" : null, rule: null, number, part });
  const moved = (w: World, amount: number, into: boolean) => ({ ...row(amount, null, null), f: into ? w.corriente : w.dap, t: into ? w.dap : w.corriente, rule: "term_deposit" });
  const ofRenewal = (w: World) => (ledger(w) as { day: string }[]).filter((r) => r.day === RENEWED);
  const added = (w: World, [ended, began] = [NUMBER, OTHER]) => [row(-REACHED, ended, "payout"), row(3_000, ended, "interest"), moved(w, ADDED, true), row(REACHED, began, "principal")];
  const taken = (w: World, [ended, began] = [NUMBER, OTHER]) => [row(-(REACHED - TAKEN), ended, "payout"), row(3_000, ended, "interest"), moved(w, TAKEN, false), row(REACHED - TAKEN, began, "principal")];
  const income = (w: World) => buildFlowsCheckingIncomePayload().lines.filter((l) => l.account_id === w.corriente);
  const balances = (w: World) =>
    db
      .prepare(
        `SELECT occurred_on AS day, SUM(CASE WHEN from_account_id IS NOT NULL AND from_account_id = @dap THEN -amount_minor ELSE amount_minor END) AS n FROM movements
         WHERE @dap IN (account_id, from_account_id, to_account_id) GROUP BY occurred_on ORDER BY 1`
      )
      .all(w);
  const marks = (w: World) => db.prepare(`SELECT as_of_date, value FROM valuations WHERE account_id = ? ORDER BY as_of_date`).all(w.dap);

  const cases = [
    ["added", "began"], ["added", "ended"], ["taken out", "began"], ["taken out", "ended"],
  ].flatMap(([what, named]) => permutations(["ended", "began", "charge", "line"]).map((order) => [what!, named!, order.join(", "), order] as const));
  it.each(cases)("money %s, the line naming the deposit that %s, is one transfer: %s", (what, named, _order, order) =>
    world((w) => {
      const number = named === "began" ? OTHER : NUMBER;
      const into = what === "added";
      const documents: Record<string, () => void> = {
        ended: x,
        began: () => y(into ? REACHED + ADDED : REACHED - TAKEN),
        charge: () => march(w),
        line: () => april(w, [into ? charge(number, RENEWED, ADDED) : credit(number, RENEWED, TAKEN)]),
      };
      for (const d of order) documents[d]!();
      expect(ofRenewal(w)).toEqual(into ? added(w) : taken(w));
      expect(waiting(w)).toEqual([]);
      expect(offered(w)).toEqual([]);
      expect(spent(w)).toEqual([]);
      expect(income(w)).toEqual([]);
      const before = stored(w);
      expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
      expect(settleAutomaticMirrorPairs()).toEqual({ converted: [], withdrawn: 0 });
      expect(stored(w)).toEqual(before);
    })()
  );

  it("moves no balance and no mark, is undone whole, and stays refused", world((w) => {
    x();
    y(REACHED + ADDED);
    march(w);
    const values = [balances(w), marks(w)];
    const lines = [charge(OTHER, RENEWED, ADDED)];
    cartola(w.corriente, "2024-04", lines, 8_000_000, { settle: false });
    const before = stored(w);
    settleAutomaticMirrorPairs();
    expect(ofRenewal(w)).toEqual(added(w));
    // The pesos taken off the renewal's row were on file with it.
    const parts = db.prepare(`SELECT f.transfer_movement_id AS taken, f.row_movement_id AS id FROM term_deposit_differences f`).get() as { taken: number; id: number };
    expect(movementArrival(parts.taken)).toEqual(movementArrival(parts.id));
    expect([balances(w), marks(w)]).toEqual(values);
    april(w, lines, true);
    expect(ofRenewal(w)).toEqual(added(w));

    undoAutomaticMirrorPair(db.prepare(`SELECT transfer_movement_id FROM term_deposit_differences`).pluck().get() as number);
    expect(stored(w)).toEqual(before);
    settleAutomaticMirrorPairs();
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    april(w, [...lines, line("2024-04-10", 50, "Invented credit")], true);
    expect(stored(w).filter((r) => (r as { amount_minor: number }).amount_minor !== 50)).toEqual(before);
    expect(offered(w)).toEqual([]);
    expect(spent(w).map((l) => l.amount_clp)).toEqual([ADDED]);
  }));

  const pairOf = (c: ReturnType<typeof offered>[number]) => ({ out_movement_id: c.out.movement_id, in_movement_id: c.in.movement_id });

  it("two lines that fit wait for a person, also when the second comes after the pair", world((w) => {
    x();
    y(REACHED + ADDED);
    march(w);
    const one = charge(OTHER, RENEWED, ADDED);
    april(w, [one]);
    expect(ofRenewal(w)).toEqual(added(w));
    cartola(w.vista, "2024-04", [charge(NUMBER, RENEWED, ADDED)]);
    const whole = [row(-REACHED, NUMBER, "payout"), row(3_000, NUMBER, "interest"), row(REACHED + ADDED, OTHER, "principal")];
    expect(ofRenewal(w)).toEqual(whole);
    const [c] = offered(w);
    expect(c).toMatchObject({ confidence: "ambiguous", out: { amount: -ADDED }, in: { amount: ADDED }, renewed_amount: REACHED + ADDED, out_alternatives: [{ leg: { amount: -ADDED } }] });
    // The other one, in place of the one offered.
    const before = stored(w);
    const { converted } = convertMirrorPairs([{ out_movement_id: c!.out_alternatives[0]!.leg.movement_id, in_movement_id: c!.in.movement_id }]);
    expect(ofRenewal(w)).toMatchObject([{ amount: -REACHED }, { amount: 3_000 }, { amount: ADDED, t: w.dap, rule: null }, { amount: REACHED }]);
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    expect(settleAutomaticMirrorPairs()).toEqual({ converted: [], withdrawn: 0 });
    expect(waiting(w).map((l) => l.amount_clp)).toEqual([-ADDED]);
    undoConfirmedMirrorPair(converted[0]!.transfer_movement_id, null);
    expect(stored(w)).toEqual(before);
  }));

  it("a line that does not close the sum waits for a person, who may still say it is the renewal's", world((w) => {
    x();
    y(REACHED + ADDED);
    march(w);
    april(w, [charge(OTHER, RENEWED, 150_000)]);
    expect(ofRenewal(w)).toHaveLength(3);
    expect(waiting(w).map((l) => l.amount_clp).sort()).toEqual([-REACHED, -150_000, REACHED + ADDED].sort());
    expect(offered(w)).toMatchObject([{ confidence: "ambiguous", out: { amount: -150_000 }, renewed_amount: REACHED + ADDED }]);
    convertMirrorPairs(offered(w).map(pairOf));
    expect(ofRenewal(w)).toMatchObject([{ amount: -REACHED }, { amount: 3_000 }, { amount: 150_000, t: w.dap }, { amount: REACHED + ADDED - 150_000 }]);
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    // What the payout did not go to is still open.
    expect(waiting(w).map((l) => l.amount_clp)).toEqual([-REACHED]);
  }));

  it("a deposit paid out and another opened, each with its own line, take no third one", world((w) => {
    x();
    y(REACHED + ADDED);
    march(w);
    april(w, [credit(NUMBER, RENEWED, REACHED), charge(OTHER, RENEWED, REACHED + ADDED), charge(OTHER, RENEWED, ADDED)]);
    expect(ofRenewal(w)).toMatchObject([{ amount: 3_000 }, { amount: REACHED, f: w.dap }, { amount: REACHED + ADDED, t: w.dap }]);
    expect(offered(w)).toEqual([]);
    expect(waiting(w).map((l) => l.amount_clp)).toEqual([-ADDED]);
  }));

  it.each([["added", REACHED + ADDED], ["taken out", REACHED - TAKEN]] as const)("money %s between rows a person had entered is paired too", (what, principal) =>
    world((w) => {
      hand(w, OPENED, PRINCIPAL);
      hand(w, RENEWED, 3_000, "savings_earnings");
      hand(w, RENEWED, -REACHED);
      hand(w, RENEWED, principal);
      hand(w, ENDED, -principal);
      x();
      y(principal);
      march(w);
      april(w, [what === "added" ? charge(OTHER, RENEWED, ADDED) : credit(NUMBER, RENEWED, TAKEN)]);
      expect(ofRenewal(w)).toEqual((what === "added" ? added(w) : taken(w)).map((r) => ({ ...r, number: null, part: null })));
      expect(settleTermDeposits(TODAY)).toMatchObject({ rows_changed: 0, covered: [NUMBER, OTHER] });
      const undone = undoAutomaticMirrorPair(db.prepare(`SELECT transfer_movement_id FROM term_deposit_differences`).pluck().get() as number);
      expect(ofRenewal(w)).toMatchObject([{ amount: -REACHED }, { amount: 3_000 }, { amount: principal }]);
      expect(undone).toEqual({ out_movement_id: expect.any(Number), in_movement_id: expect.any(Number) });
    })()
  );

  it.each([["added", REACHED + ADDED], ["taken out", REACHED - TAKEN]] as const)("money %s under the deposit's own number is one transfer whichever comes first, and a certificate waits for a line that may still come", (what, principal) =>
    world((w) => {
      const cert = (today?: string) => certificate([period(), period({ start_on: RENEWED, end_on: ENDED, principal, payout: principal + 4_000 })], 2024, today);
      receipt();
      march(w);
      // The certificate waits, and is sent again on every run.
      expect(() => rolledBack(() => cert("2024-05-20"))).toThrow(IngestConflict);
      april(w, [what === "added" ? charge(NUMBER, RENEWED, ADDED) : credit(NUMBER, RENEWED, TAKEN)]);
      // No document states the renewal yet: the line is no payout, and is listed.
      expect(ledger(w)).toHaveLength(1);
      if (what === "taken out") expect(waiting(w).map((l) => l.amount_clp)).toEqual([TAKEN]);
      expect(cert().awaiting_payout).toEqual([]);
      expect(ofRenewal(w)).toEqual(what === "added" ? added(w, [NUMBER, NUMBER]) : taken(w, [NUMBER, NUMBER]));
      expect((ledger(w) as { day: string; amount: number }[]).filter((r) => r.day === ENDED)).toMatchObject([{ amount: -(principal + 4_000) }, { amount: 4_000 }]);
      const days = new Map((marks(w) as { as_of_date: string; value: number }[]).map((m) => [m.as_of_date, m.value]));
      expect([days.get(RENEWED), days.get(ENDED)]).toEqual([principal, 0]);
      // It grew to what it had reached, not to what it went on with.
      expect(days.get("2024-04-05")).toBeGreaterThan(1_002_000);
      expect(days.get("2024-04-05")).toBeLessThan(REACHED);
      cartola(w.corriente, "2024-05", [credit(NUMBER, ENDED, principal + 4_000)], 8_000_000 + REACHED - principal);
      expect(waiting(w)).toEqual([]);
      expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    })()
  );

  it.each([["added", REACHED + ADDED], ["taken out", REACHED - TAKEN]] as const)("an old renewal with money %s and no line on file stands as stated, until its line comes and after it goes", (what, principal) =>
    world((w) => {
      const difference = { deposit_number: NUMBER, on: RENEWED, payout: REACHED, principal };
      receipt();
      march(w);
      expect(certificate([period(), period({ start_on: RENEWED, end_on: ENDED, principal, payout: principal + 4_000 })]).open_differences).toEqual([difference]);
      const whole = ofRenewal(w);
      expect((whole as unknown as { amount: number }[]).map((r) => r.amount).sort()).toEqual([-REACHED, 3_000, principal].sort());
      expect(waiting(w).filter((l) => l.occurred_on === RENEWED).map((l) => l.amount_clp).sort()).toEqual([-REACHED, principal].sort());
      const [interest, value] = [termDepositPeriods(TODAY), marks(w)];
      expect(interest.paid.map((p) => p.payout - p.principal)).toEqual([3_000, 4_000]);

      april(w, [what === "added" ? charge(NUMBER, RENEWED, ADDED) : credit(NUMBER, RENEWED, TAKEN)]);
      expect(ofRenewal(w)).toEqual(what === "added" ? added(w, [NUMBER, NUMBER]) : taken(w, [NUMBER, NUMBER]));
      expect(settleTermDeposits(TODAY)).toMatchObject({ rows_changed: 0, open_differences: [] });

      const pair = undoMirrorConversion(db.prepare(`SELECT transfer_movement_id FROM term_deposit_differences`).pluck().get() as number);
      deleteMovements([what === "added" ? pair.restored_out_id : pair.restored_in_id]);
      expect(settleTermDeposits(TODAY)).toMatchObject({ rows_changed: 0, open_differences: [difference] });
      expect(ofRenewal(w)).toEqual(whole);
      expect([termDepositPeriods(TODAY), marks(w)]).toEqual([interest, value]);
    })()
  );

  /** What a person can file on a checking line, whatever it lists. */
  const fileOn = (movementId: number, accountId: number) => {
    const flow = movementFlowId(movementId);
    db.prepare(`INSERT INTO cc_expense_big_groups (slug, label) VALUES ('vitest-dap-pair', 'Vitest')`).run();
    db.prepare(`INSERT INTO flow_big_groups (flow_id, group_slug) VALUES (?, 'vitest-dap-pair')`).run(flow);
    db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) VALUES (?, ?, 'invented')`).run(flow, accountId);
  };
  const filedOn = (table: string) => db.prepare(`SELECT m.account_id, m.amount_minor FROM ${table} x JOIN movements m ON m.flow_id = x.flow_id WHERE ${table === "flow_notes" ? "x.notes = 'invented'" : "x.group_slug = 'vitest-dap-pair'"}`).all();

  it.each(["added", "taken out"])("what a person filed on the line goes back to it when the pair is undone, money %s", (what) =>
    world((w) => {
      const pesos = what === "added" ? ADDED : -TAKEN;
      x();
      y(REACHED + pesos);
      march(w);
      cartola(w.corriente, "2024-04", [what === "added" ? charge(OTHER, RENEWED, ADDED) : credit(OTHER, RENEWED, TAKEN)], 8_000_000, { settle: false });
      const [c] = offered(w).filter((p) => p.renewed_amount != null);
      fileOn((what === "added" ? c!.out : c!.in).movement_id, w.corriente);
      const before = stored(w);
      const { converted } = convertMirrorPairs([pairOf(c!)]);
      undoConfirmedMirrorPair(converted[0]!.transfer_movement_id, null);
      expect(stored(w)).toEqual(before);
      for (const table of ["flow_notes", "flow_big_groups"]) expect(filedOn(table)).toEqual([{ account_id: w.corriente, amount_minor: -pesos }]);
    })()
  );

  const slugId = (slug: string) => db.prepare(`SELECT id FROM cc_expense_categories WHERE slug = ?`).pluck().get(slug) as number;
  const category = (movementId: number, accountId: number, setBy: CategorySetBy) =>
    db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id, set_by) VALUES (?, ?, ?, ?)`).run(movementFlowId(movementId), accountId, slugId("deposits"), setBy);
  const categories = (movementId: number) => db.prepare(`SELECT account_id, set_by FROM flow_categories WHERE flow_id = ?`).all(movementFlowId(movementId));
  const differenceTransfer = () => db.prepare(`SELECT transfer_movement_id FROM term_deposit_differences`).pluck().get() as number;
  const pesosOf = (what: string) => (what === "added" ? ADDED : -TAKEN);
  const differenceLine = (what: string, number = OTHER) => (what === "added" ? charge(number, RENEWED, ADDED) : credit(number, RENEWED, TAKEN));
  const checkingSide = (what: string, pair: { restored_out_id: number; restored_in_id: number }) => (what === "added" ? pair.restored_out_id : pair.restored_in_id);

  it.each(["added", "taken out"])("a category of a person's on the line keeps the pair from being made, the app's own does not, and both come back with an undo, money %s", (what) => {
    for (const setBy of ["person", "automatic"] as const) {
      world((w) => {
        x();
        y(REACHED + pesosOf(what));
        march(w);
        cartola(w.corriente, "2024-04", [differenceLine(what)], 8_000_000, { settle: false });
        const [c] = offered(w).filter((p) => p.renewed_amount != null);
        category((what === "added" ? c!.out : c!.in).movement_id, w.corriente, setBy);
        settleAutomaticMirrorPairs();
        if (setBy === "person") {
          expect(differenceTransfer()).toBeUndefined();
          convertMirrorPairs([pairOf(c!)]);
        }
        expect(categories(differenceTransfer())).toEqual([{ account_id: w.corriente, set_by: setBy }]);
        expect(categories(checkingSide(what, undoMirrorConversion(differenceTransfer())))).toEqual([{ account_id: w.corriente, set_by: setBy }]);
      })();
    }
  });

  it.each(["added", "taken out"])("an undo is refused for what a person filed under the deposit account, never for the app's own, money %s", (what) =>
    world((w) => {
      x();
      y(REACHED + pesosOf(what));
      march(w);
      april(w, [differenceLine(what)]);
      const transfer = differenceTransfer();
      category(transfer, w.dap, "person");
      const paired = stored(w);
      expect(() => undoAutomaticMirrorPair(transfer)).toThrow(/something filed on it/);
      // A second line that fits: the rule would not make the pair now, and it stands for the answer on it.
      cartola(w.vista, "2024-04", [differenceLine(what, NUMBER)]);
      expect(differenceTransfer()).toBe(transfer);
      expect(categories(transfer)).toEqual([{ account_id: w.dap, set_by: "person" }]);
      expect(stored(w).filter((r) => (r as { account_id: number | null }).account_id !== w.vista)).toEqual(paired);

      db.prepare(`UPDATE flow_categories SET set_by = 'automatic' WHERE flow_id = ?`).run(movementFlowId(transfer));
      const retired = db.prepare(`SELECT COUNT(*) FROM flows WHERE retired_on IS NOT NULL`).pluck();
      const before = retired.get();
      settleAutomaticMirrorPairs();
      expect(differenceTransfer()).toBeUndefined();
      expect(retired.get()).toBe(before);
      expect(waiting(w).filter((l) => l.occurred_on === RENEWED)).toHaveLength(4);
    })()
  );

  it.each(["added", "taken out"])("a difference no line proves is on the reconciliation page, with its line, until they are paired, money %s", (what) => {
    const listed = () => {
      const { own_transfers } = buildDepositsReconciliationPagePayload("clp");
      return own_transfers.months.flatMap((m) => m.rows.map((r) => r.movement_id));
    };
    const open = (w: World) => (db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = ? AND flow_kind IS NULL`).pluck().all(w.dap, RENEWED) as number[]);
    const principal = REACHED + pesosOf(what);
    for (const byHand of [false, true]) {
      world((w) => {
        if (byHand) for (const [day, amount] of [[OPENED, PRINCIPAL], [RENEWED, -REACHED], [RENEWED, principal], [ENDED, -principal]] as const) hand(w, day, amount);
        x();
        y(principal);
        march(w);
        const differences = settleTermDeposits(TODAY).open_differences;
        // No renewal of one deposit into another states a difference of its own; its rows wait all the same.
        expect(differences).toEqual([]);
        expect(open(w)).toHaveLength(2);
        expect(listed()).toEqual(expect.arrayContaining(open(w)));
        // Two lines that fit: neither is paired.
        cartola(w.corriente, "2024-04", [differenceLine(what)], 8_000_000, { settle: false });
        cartola(w.vista, "2024-04", [differenceLine(what, NUMBER)]);
        const lines = db.prepare(`SELECT id FROM movements WHERE account_id IN (?, ?) AND occurred_on = ?`).pluck().all(w.corriente, w.vista, RENEWED) as number[];
        expect(lines).toHaveLength(2);
        expect(listed()).toEqual(expect.arrayContaining([...open(w), ...lines]));
        convertMirrorPairs([pairOf(offered(w)[0]!)]);
        const left = listed();
        expect(open(w).filter((id) => left.includes(id))).toEqual([]);
        expect(lines.filter((id) => left.includes(id))).toHaveLength(1);
      })();
      world((w) => {
        if (byHand) for (const [day, amount] of [[OPENED, PRINCIPAL], [RENEWED, -REACHED], [RENEWED, principal], [ENDED, -principal]] as const) hand(w, day, amount);
        march(w);
        const { open_differences } = certificate([period(), period({ start_on: RENEWED, end_on: ENDED, principal, payout: principal + 4_000 })]);
        expect(open_differences).toHaveLength(1);
        expect(open(w)).toHaveLength(2);
        expect(listed()).toEqual(expect.arrayContaining(open(w)));
      })();
    }
  });

  it("the charge of money added is no deposit's of another account while it waits, whatever its pesos", world((w) => {
    x();
    y(REACHED + ADDED);
    march(w);
    const goal = account("brokerage_mutual_funds__fintual_risky_norris");
    const elsewhere = insertMovement({ accountId: goal, amount: ADDED, currency: "clp", occurredOn: RENEWED, note: "by hand", evidence: APP_EVIDENCE });
    cartola(w.corriente, "2024-04", [charge(OTHER, RENEWED, ADDED)], 8_000_000, { settle: false });
    cartola(w.vista, "2024-04", [charge(NUMBER, RENEWED, ADDED)]);
    syncExpenseLinksNow();
    expect(db.prepare(`SELECT COUNT(*) FROM flow_links WHERE counterpart_flow_id = ?`).pluck().get(movementFlowId(elsewhere))).toBe(0);
    expect(waiting(w).filter((l) => l.occurred_on === RENEWED)).toHaveLength(4);
    expect(spent(w).map((l) => l.amount_clp)).toEqual([ADDED]);
  }));

  it.each([["added", REACHED + ADDED], ["taken out", REACHED - TAKEN]] as const)("money %s on a weekend moves the marks on the bank day, and the days before grow to what it had reached", (_what, principal) =>
    world((w) => {
      receipt();
      // Both mails state the Saturday; the bank moves on the Monday.
      receipt({ event: "collected", principal, payout: principal + 4_000, start_on: "2024-04-06", end_on: ENDED });
      const days = new Map((marks(w) as { as_of_date: string; value: number }[]).map((m) => [m.as_of_date, m.value]));
      expect(days.get("2024-04-05")).toBeGreaterThan(1_002_000);
      expect(days.get("2024-04-05")).toBeLessThan(REACHED);
      expect(days.get(RENEWED)).toBe(principal);
    })()
  );

  it("a person's pair stays theirs when a document restates the row's day", world((w) => {
    x();
    certificate([period(), period({ deposit_number: OTHER, start_on: RENEWED, end_on: ENDED, principal: REACHED + ADDED, payout: REACHED + ADDED + 4_000 })]);
    march(w);
    april(w, [line(RENEWED, -ADDED, DESK, "7654321")]);
    convertMirrorPairs(offered(w).map(pairOf));
    // The receipt states the Saturday before the bank day.
    expect(receipt({ deposit_number: OTHER, principal: REACHED + ADDED, payout: REACHED + ADDED + 4_000, start_on: "2024-04-06", end_on: ENDED }).rows_changed).toBe(1);
    expect(ledger(w)).toContainEqual({ day: "2024-04-06", amount: REACHED, f: null, t: null, kind: null, rule: null, number: OTHER, part: "principal" });
    expect(ledger(w)).toContainEqual(expect.objectContaining({ day: RENEWED, amount: ADDED, f: w.corriente, t: w.dap, rule: null }));
    expect(waiting(w)).toMatchObject([{ occurred_on: ENDED }]);
  }));
});

describe("a line that does not prove the deposit", () => {
  it("another charge of the desk for the same pesos and day is offered, never paired by itself", world((w) => {
    receipt();
    cartola(w.corriente, "2024-03", [line(OPENED, -PRINCIPAL, DESK, "7654321")]);
    expect(ledger(w)).toMatchObject([{ rule: null, part: "principal" }]);
    expect(offered(w)).toMatchObject([{ out: { account_id: w.corriente }, in: { account_id: w.dap } }]);
    expect(waiting(w)).toMatchObject([{ account_id: w.dap, occurred_on: OPENED }]);
    // The one that names it comes later, on the other account.
    cartola(w.vista, "2024-03", [charge()]);
    expect(ledger(w)).toMatchObject([{ f: w.vista, t: w.dap, rule: "term_deposit" }]);
    expect(offered(w)).toEqual([]);
  }));

  it("two equal rows by hand that two deposits could be wait for a person", world((w) => {
    receipt();
    receipt({ deposit_number: OTHER });
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, OPENED, PRINCIPAL);
    hand(w, OPENED, PRINCIPAL);
    cartola(w.corriente, "2024-03", [charge(), charge(OTHER)]);
    expect(ledger(w)).toMatchObject([{ rule: null }, { rule: null }]);
    expect(offered(w).map((c) => c.confidence)).toEqual(["ambiguous", "ambiguous"]);
    expect(waiting(w)).toHaveLength(4);
  }));

  it("one payout by hand that two deposits could be waits for a person, whichever the line names", world((w) => {
    const ends = { renewable: false, end_on: ENDED, payout: PAYOUT };
    receipt(ends);
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, ENDED, -PAYOUT);
    cartola(w.corriente, "2024-05", [credit(OTHER)]);
    // The other deposit's document comes last: until then no document gives the credit's number.
    expect(ledger(w)).toMatchObject([{ rule: null }]);
    receipt({ ...ends, deposit_number: OTHER });
    expect(ledger(w)).toMatchObject([{ rule: null }]);
    expect(offered(w)).toHaveLength(1);
  }));

  it("two deposits that end in the same digits are told apart by their pesos, and with the same ones wait for a person", world((w) => {
    const [a, b, c] = ["099911111111", "099921111111", "099931111111"] as const;
    receipt({ deposit_number: a });
    receipt({ deposit_number: b });
    receipt({ deposit_number: c, principal: 2_000_000, payout: 2_003_000 });
    cartola(w.corriente, "2024-03", [charge(a), charge(b), charge(c, OPENED, 2_000_000)]);
    expect(ledger(w)).toMatchObject([{ rule: null }, { rule: null }, { number: c, rule: "term_deposit" }]);
    expect(offered(w).map((o) => o.confidence)).toEqual(["ambiguous", "ambiguous"]);
  }));

  it("a row and the line of another deposit are never offered to each other, nor the line to another account", world((w) => {
    receipt();
    receipt({ deposit_number: OTHER, principal: 2_000_000, payout: 2_003_000 });
    insertMovement({ accountId: w.vista, amount: PRINCIPAL, currency: "clp", occurredOn: OPENED, note: "by hand", evidence: APP_EVIDENCE });
    cartola(w.corriente, "2024-03", [charge(OTHER, OPENED, 2_000_000), line(OPENED, PRINCIPAL, `DAP ${OTHER} ABONADO`, OTHER.slice(-7))]);
    expect(ledger(w)).toMatchObject([{ number: NUMBER, rule: null }, { number: OTHER, rule: "term_deposit" }]);
    expect(offered(w)).toEqual([]);
  }));
});

describe("a person's answer", () => {
  it("a refused pair is not made again, and both sides are listed", world((w) => {
    receipt();
    cartola(w.corriente, "2024-03", [charge()]);
    undoAutomaticMirrorPair(db.prepare(`SELECT transfer_movement_id FROM automatic_mirror_rules r JOIN movements m ON m.id = r.transfer_movement_id WHERE m.to_account_id = ?`).pluck().get(w.dap) as number);
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
    settleAutomaticMirrorPairs();
    expect(ledger(w)).toMatchObject([{ day: OPENED, rule: null, number: NUMBER, part: "principal" }]);
    expect(waiting(w).map((l) => l.account_id).sort()).toEqual([w.corriente, w.dap].sort());
  }));

  it("a pair a person made stays theirs when a document restates the row's day", world((w) => {
    // The certificate states the bank day of the Saturday the receipt then prints.
    certificate([period({ start_on: "2024-03-11", end_on: "2024-04-15" })]);
    cartola(w.corriente, "2024-03", [line("2024-03-08", -PRINCIPAL, DESK, "7654321")]);
    const [pair] = offered(w);
    convertMirrorPairs([{ out_movement_id: pair!.out.movement_id, in_movement_id: pair!.in.movement_id }]);
    expect(receipt({ start_on: "2024-03-09", end_on: "2024-04-13" }).rows_changed).toBe(1);
    expect(ledger(w)[0]).toMatchObject({ day: "2024-03-08", f: w.corriente, t: w.dap, rule: null, part: "principal" });
    const legs = undoMirrorConversion(db.prepare(`SELECT id FROM movements WHERE to_account_id = ?`).pluck().get(w.dap) as number);
    expect(db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).pluck().get(legs.restored_in_id)).toBe("2024-03-09");
    rejectMirrorPairs([{ out_movement_id: legs.restored_out_id, in_movement_id: legs.restored_in_id }]);
    expect(settleTermDeposits(TODAY).rows_changed).toBe(0);
  }));
});

describe("a charge a person linked to another deposit", () => {
  const chargeId = (w: World) => db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor < 0`).pluck().get(w.corriente) as number;
  const savingsDeposit = (amount: number) => insertMovement({ accountId: account("cash_eqs__cuenta_ahorro_vivienda"), amount, currency: "clp", occurredOn: "2024-03-31", note: "invented", flowKind: "deposit", evidence: APP_EVIDENCE });
  const link = (out: number, deposit: number, amount: number) =>
    db
      .prepare(`INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source)
                SELECT flow_id, 'gastos', -1, 'funded_deposit', ?, account_id, ?, ?, 'manual' FROM movements WHERE id = ?`)
      .run(movementFlowId(deposit), amount, amount, out);
  const linksOf = (out: number) => db.prepare(`SELECT counterpart_flow_id AS deposit, payment_clp AS pesos, link_source AS source FROM flow_links WHERE flow_id = ?`).all(movementFlowId(out));
  /** The expenses' lines of the charge: pesos, category and what they add to spending. */
  const lines = (w: World) => {
    clearAggregationCache();
    return spent(w).map((l) => {
      const share = gastosShareOfLine(l, "split", "clp");
      return [l.amount_clp, l.category_slug, share.kind === "spend" ? share.gastos : null];
    });
  };

  it.each([["the receipt first", true], ["the receipt last", false]] as const)("is that deposit's and no term deposit's until the link is taken back, %s", (_name, receiptFirst) =>
    world((w) => {
      const [other] = [savingsDeposit(PRINCIPAL)];
      if (receiptFirst) receipt();
      cartola(w.corriente, "2024-03", [charge()], 9_000_000, { settle: false });
      const out = chargeId(w);
      link(out, other, PRINCIPAL);
      if (!receiptFirst) receipt();
      syncExpenseLinksNow();
      // The certificate settles too: the opening waits for a person, and the link stands.
      certificate([period()]);
      expect(ledger(w)[0]).toMatchObject({ day: OPENED, rule: null, part: "principal" });
      expect(linksOf(out)).toEqual([{ deposit: movementFlowId(other), pesos: PRINCIPAL, source: "manual" }]);
      expect(waiting(w).map((l) => l.account_id)).not.toContain(w.corriente);
      // Its line is a deposit by the link, and a category can still be filed on it.
      expect(lines(w)).toEqual([[PRINCIPAL, "deposits", 0]]);
      expect(checkingGastosMovementBelongs(out).ok).toBe(true);
      const [offer] = offered(w);
      expect([offer?.out.movement_id, offer?.in.account_id, offer?.blocked_reason]).toEqual([out, w.dap, "linked_to_other_deposit"]);

      unlinkHandDeposit({ debit_movement_id: out, deposit_movement_id: other });
      settleTermDeposits(TODAY);
      expect(ledger(w)[0]).toMatchObject({ f: w.corriente, t: w.dap, rule: "term_deposit" });
    })()
  );

  it("for part of its pesos pairs with none either, and its text still says the rest is no spending", world((w) => {
    receipt();
    cartola(w.corriente, "2024-03", [charge()], 9_000_000, { settle: false });
    const out = chargeId(w);
    link(out, savingsDeposit(400_000), 400_000);
    syncExpenseLinksNow();
    settleAutomaticMirrorPairs();
    expect(ledger(w)).toMatchObject([{ rule: null, part: "principal" }]);
    expect(linksOf(out)).toHaveLength(1);
    expect(lines(w)).toEqual([]);
  }));

  it("does not pay the first periods of a deposit the account held before its documents", world((w) => {
    receipt({ start_on: "2023-10-03", end_on: "2023-11-06" });
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, "2023-12-05", PAYOUT);
    hand(w, "2024-01-08", -1_009_000);
    cartola(w.corriente, "2023-10", [charge(NUMBER, "2023-10-03")], 9_000_000, { settle: false });
    link(chargeId(w), savingsDeposit(PRINCIPAL), PRINCIPAL);
    certificate([period({ start_on: "2023-12-05", end_on: "2024-01-08", principal: PAYOUT, payout: 1_009_000 })]);
    expect(ledger(w)[0]).toMatchObject({ day: "2023-10-03", kind: "opening_balance", rule: null, part: "principal" });
  }));

  it("is no money added at a renewal until the link is taken back, and is listed blocked beside it", world((w) => {
    const [REACHED, ADDED] = [1_003_000, 200_000];
    cartola(w.corriente, "2024-03", [charge()]);
    cartola(w.corriente, "2024-04", [charge(NUMBER, RENEWED, ADDED)], 8_000_000, { settle: false });
    const out = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ?`).pluck().get(w.corriente, -ADDED) as number;
    const other = savingsDeposit(ADDED);
    link(out, other, ADDED);
    receipt();
    const renewal = [period(), period({ start_on: RENEWED, end_on: ENDED, principal: REACHED + ADDED, payout: REACHED + ADDED + 4_000 })];
    // The linked line does not say the money was added: the renewal is listed as one with no line.
    expect(certificate(renewal).open_differences).toEqual([{ deposit_number: NUMBER, on: RENEWED, payout: REACHED, principal: REACHED + ADDED }]);
    syncExpenseLinksNow();
    settleAutomaticMirrorPairs();
    expect(db.prepare(`SELECT COUNT(*) FROM term_deposit_differences`).pluck().get()).toBe(0);
    expect(linksOf(out)).toEqual([{ deposit: movementFlowId(other), pesos: ADDED, source: "manual" }]);
    expect(lines(w)).toEqual([[ADDED, "deposits", 0]]);
    expect(offered(w)).toMatchObject([{ out: { movement_id: out }, in: { account_id: w.dap, amount: ADDED }, renewed_amount: REACHED + ADDED, blocked_reason: "linked_to_other_deposit" }]);
    const [blocked] = offered(w);
    expect(() => convertMirrorPairs([{ out_movement_id: out, in_movement_id: blocked!.in.movement_id }])).toThrow(/linked by hand to another deposit/);
    expect(ledger(w)).toContainEqual(expect.objectContaining({ amount: REACHED + ADDED, part: "principal" }));

    unlinkHandDeposit({ debit_movement_id: out, deposit_movement_id: other });
    expect(settleTermDeposits(TODAY).open_differences).toEqual([]);
    expect(ledger(w)).toContainEqual(expect.objectContaining({ amount: ADDED, f: w.corriente, t: w.dap, rule: "term_deposit" }));
    expect(lines(w)).toEqual([]);
  }));

  it("a savings deposit someone else paid in leaves the charge of its pesos to the term deposit", world((w) => {
    const outside = savingsDeposit(PRINCIPAL);
    markOutsideDeposits([outside], "parent_gift");
    cartola(w.corriente, "2024-03", [charge()]);
    syncExpenseLinksNow();
    receipt();
    expect(ledger(w)).toMatchObject([{ f: w.corriente, rule: "term_deposit" }]);
    expect(savingsDepositOf(outside)?.funding).toBe("outside");
    expect(offered(w)).toEqual([]);
  }));
});

describe("a category filed on a deposit's charge", () => {
  const chargeId = (w: World) => db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor < 0`).pluck().get(w.corriente) as number;
  const filed = (movementId: number) =>
    db.prepare(`SELECT c.slug, f.set_by FROM flow_categories f JOIN cc_expense_categories c ON c.id = f.category_id WHERE f.flow_id = ?`).all(movementFlowId(movementId));
  const file = (w: World, setBy: CategorySetBy) =>
    putFlowCategory(w.corriente, checkingGastosMovementPurchaseKey(chargeId(w), "gastos"), db.prepare(`SELECT id FROM cc_expense_categories WHERE slug = 'deposits'`).pluck().get() as number, "replace", setBy);

  it("keeps the pair from being made only when a person filed it, and stays theirs through a pair by hand and its undo",
    world((w) => {
      const setBy = "person";
      cartola(w.corriente, "2024-03", [charge()]);
      file(w, setBy);
      receipt();
      settleAutomaticMirrorPairs();
      expect(ledger(w)).toMatchObject([{ rule: null, part: "principal" }]);
      const [pair] = offered(w);
      const [made] = convertMirrorPairs([{ out_movement_id: pair!.out.movement_id, in_movement_id: pair!.in.movement_id }]).converted;
      expect(filed(made!.transfer_movement_id)).toEqual([{ slug: "deposits", set_by: setBy }]);
      expect(filed(undoMirrorConversion(made!.transfer_movement_id).restored_out_id)).toEqual([{ slug: "deposits", set_by: setBy }]);
    })
  );

  it("the app's own reading of the expenses keeps no pair from being made", world((w) => {
    cartola(w.corriente, "2024-03", [charge()]);
    file(w, "automatic");
    receipt();
    settleAutomaticMirrorPairs();
    expect(ledger(w)).toMatchObject([{ rule: "term_deposit", part: "principal" }]);
  }));
});

describe("what a person sees", () => {
  it("the charge of a deposit still open is no spending, and one that opened none is", world((w) => {
    cartola(w.corriente, "2024-03", [charge(), line(OPENED, -50_000, DESK, "7654321")]);
    expect(spent(w).map((l) => l.amount_clp).sort()).toEqual([50_000, PRINCIPAL].sort());
    receipt();
    expect(spent(w).map((l) => l.amount_clp)).toEqual([50_000]);
    // Refused by a person, the money is still in the deposit.
    undoAutomaticMirrorPair(db.prepare(`SELECT id FROM movements WHERE to_account_id = ?`).pluck().get(w.dap) as number);
    expect(spent(w).map((l) => l.amount_clp)).toEqual([50_000]);
  }));

  it("a recent opening with no line is a condition once its statement is late, an old one is only listed", world((w) => {
    receipt();
    const found = (today: string) => checkOwnTransfers(waiting(w), today).findings.map((f) => f.key);
    expect(waiting(w)).toMatchObject([{ account_id: w.dap }]);
    expect(found("2024-03-06")).toEqual([]);
    expect(found("2024-05-02")).toEqual([`own-transfer:${w.dap}`]);
    expect(found(TODAY)).toEqual([]);
  }));
});
