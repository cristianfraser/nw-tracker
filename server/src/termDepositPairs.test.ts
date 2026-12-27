/** Term deposits against their checking lines. Invented deposits and accounts, each case in a rolled-back transaction. */
import type { TermDepositCertificatePayload, TermDepositReceiptPayload } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import { accountKindSlugForAccountId } from "./accountBucket.js";
import { settleAutomaticMirrorPairs, undoAutomaticMirrorPair } from "./automaticMirrorSettle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { finishCartolaImportRun, importCartolaList } from "./checkingCartolaImport.js";
import type { ParsedCheckingMovement } from "./checkingCartolaParse.js";
import { db } from "./db.js";
import "./checkingRestatementCarry.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { putFlowCategory, type CategorySetBy } from "./flows/flowCategories.js";
import { checkingGastosMovementBelongs, checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { markOutsideDeposits } from "./flowsCheckingIncomeOverrides.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { gastosShareOfLine } from "./flowsExpensesGastos.js";
import { unlinkHandDeposit } from "./handDepositLinks.js";
import { rolledBack } from "./ingestReceiver.js";
import { checkOwnTransfers } from "./ledgerIntegrity.js";
import { convertMirrorPairs, rejectMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { listMirrorPairCandidates } from "./movementMirrorPairs.js";
import { insertMovement } from "./movementWrites.js";
import { oneSidedOwnTransfers } from "./oneSidedOwnTransfers.js";
import { savingsDepositOf } from "./outsideDeposits.js";
import { applyTermDepositCertificate, applyTermDepositReceipt, settleTermDeposits } from "./termDeposits.js";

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

const line = (day: string, amount: number, description: string, document_no = ""): ParsedCheckingMovement => ({ occurred_on: day, amount_clp: amount, branch: "Agustinas", description, document_no });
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
const certificate = (periods: Period[] = [period(), period({ start_on: RENEWED, end_on: ENDED, principal: 1_003_000, payout: PAYOUT })], year = 2024) =>
  applyTermDepositCertificate(
    { bank: "santander", year, certificate_number: `70000${year}`, periods, totals: { currency: "clp", real_positive: 1_000 * periods.length, real_negative: 0, adjusted_positive: 1_000 * periods.length, adjusted_negative: 0 }, other_rows: 0 },
    TODAY
  );
const hand = (w: World, day: string, amount: number, flowKind: string | null = null) => insertMovement({ accountId: w.dap, amount, currency: "clp", occurredOn: day, note: "by hand", flowKind });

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
  { day: ENDED, amount: 6_000, f: null, t: null, kind: "savings_earnings", rule: null, number: NUMBER, part: "interest" },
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

  it("a certificate after the mail and the cartola adds nothing and pairs nothing again", world((w) => {
    receipt();
    collected();
    cartola(w.corriente, "2024-03", [charge()]);
    cartola(w.corriente, "2024-05", [credit()]);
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

describe("a deposit whose first periods no certificate states yet", () => {
  it("is opened from its charge, and the earlier year's certificate changes no row", world((w) => {
    receipt({ start_on: "2023-10-03", end_on: "2023-11-06" });
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(w.dap);
    hand(w, "2023-12-05", PAYOUT);
    hand(w, "2024-01-08", -1_009_000);
    cartola(w.corriente, "2023-10", [charge(NUMBER, "2023-10-03")]);
    certificate([period({ start_on: "2023-12-05", end_on: "2024-01-08", principal: PAYOUT, payout: 1_009_000 })]);
    const rows = ledger(w);
    expect(rows[0]).toMatchObject({ day: "2023-10-03", f: w.corriente, t: w.dap, rule: "term_deposit", part: "principal" });
    // The renewal in between is not stated: both months' interest is one row, on the last day.
    expect(rows).toContainEqual(expect.objectContaining({ day: "2023-12-05", amount: 6_000, part: "interest" }));
    const ids = db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all();
    const first = period({ start_on: "2023-10-03", end_on: "2023-11-06" });
    expect(certificate([first, period({ start_on: "2023-11-06", end_on: "2023-12-05", principal: 1_003_000, payout: PAYOUT })], 2023).rows_changed).toBe(0);
    expect(db.prepare(`SELECT id FROM movements ORDER BY id`).pluck().all()).toEqual(ids);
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
    insertMovement({ accountId: w.vista, amount: PRINCIPAL, currency: "clp", occurredOn: OPENED, note: "by hand" });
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
  const savingsDeposit = (amount: number) => insertMovement({ accountId: account("cash_eqs__cuenta_ahorro_vivienda"), amount, currency: "clp", occurredOn: "2024-03-31", note: "invented", flowKind: "deposit" });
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
