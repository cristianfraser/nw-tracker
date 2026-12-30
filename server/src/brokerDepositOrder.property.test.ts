/**
 * The ledger that deposits to a broker and the bank's lines leave may not depend on the order their
 * documents arrive in: every order of a small generated set ends with the same links. Each example runs in
 * a transaction that is rolled back, on days of 2097 no fixture uses.
 */
import fc from "fast-check";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification, FundTransaction, TransferNotice } from "nw-tracker-contracts";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { applyBankTransferNotices, settleBankTransferNotices } from "./bankTransferNotices.js";
import { transferDayOfLine } from "./bankLineDay.js";
import { confirmCashWithdrawal } from "./capitalReturnAnswers.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId, importCheckingCartola } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import { undoConfirmedMirrorPair } from "./confirmedMirrorPairs.js";
import { confirmDepositLine, openDepositLineTies } from "./depositLineTies.js";
import { importFintualCertificado } from "./fintualCertImport.js";
import { fundSalesOnFile } from "./fintualFundSaleRows.js";
import { recordCertificadoSales, settleFundSales } from "./fintualFundSales.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { rolledBack } from "./ingestReceiver.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { buildDepositsReconciliationPagePayload, cashDepositSearch, classifyDepositsReconciliation } from "./flowsDepositsReconciliation.js";
import type { ParsedDepositMatchSegment } from "./ccExpenseDepositMatchNotes.js";
import { syncExpenseDepositLinksFromGastosLines } from "./expenseDepositLinks.js";
import { syncExpenseLinksNow } from "./expenseAssignmentWrites.js";
import { handReturnLinks } from "./handReturnLinks.js";
import { markOutsideDeposits } from "./flowsCheckingIncomeOverrides.js";
import { unlinkHandDeposit } from "./handDepositLinks.js";
import { rejectMirrorPairs } from "./movementMirrorConvert.js";
import { mirrorEligibleOutflowsOf } from "./movementMirrorPairs.js";
import { insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
import { insertSavingsRow } from "./savingsRows.js";
import { applyTermDepositReceipt } from "./termDeposits.js";
import { brokerNotification, fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const GOALS = ["Vitest Orden Uno", "Vitest Orden Dos"] as const;
const FORMER_NAME = "Vitest Meta Antigua";
const NUMBER = "9900990077";
const AMOUNT = 1_234_500;
const NOW = "2097-04-02T15:00:00.000Z";

/** `racional`: into that broker's peso cash; the others are Fintual's. */
type DepositShape = "balance" | "goal" | "split" | "racional";
/** `formerly`: straight to the first goal, whose mail prints a name it had before the certificado's. */
type Deposit = { what: "deposit"; shape: DepositShape; day: number; double: boolean; formerly?: true };
type Line = { what: "line"; day: number; double: boolean; named: boolean; credit?: boolean; /** Of a second checking account. */ other?: boolean; /** What it prints when it is no broker's money. */ prints?: "person" | "card" | "charge" | "term_deposit" };
/** The mail that announces a goal's deposit, before the investment's own. */
type Announcement = { what: "announcement"; day: number; double: boolean };
/** A retiro paid from one of the goals, and a bank credit (`Line` with `credit`). */
type Retiro = { what: "retiro"; goal: 0 | 1; day: number; double: boolean };
/** The month's cartola: every line of the example at once, listed one by one before it or not. `lines`: these, which nothing else lists. */
type Cartola = { what: "cartola"; lines?: readonly Line[] };
/** The bank's mails of two of the lines' transfers: one names the broker, the other somebody else. */
type Notices = { what: "notices"; broker_day: number; other_day: number };
/** The bank's mail of one wire to the broker. */
type Wire = { what: "wire"; day: number };
/** The bank's mail of the term deposit that a line printed as one opened. */
type TermDeposit = { what: "term_deposit"; day: number };
/** One of the two receipts of a term deposit renewed with `AMOUNT` added or taken out: the line of it is the `term_deposit` one. */
type Renewal = { what: "renewal"; receipt: "ended" | "began"; money: "added" | "taken out"; day: number };
/** The investment of a deposit that arrived in the peso balance (`balance`), from there. */
type Investment = { what: "investment"; day: number; double: boolean };
/** Fintual's certificado: every deposit to a goal, investment and retiro of the example, a retiro `early` days before its payment. */
type Certificado = { what: "certificado"; early: number };
type Doc = Certificado | Investment | Announcement | Deposit | Retiro | Line | Cartola | Notices | Wire | TermDeposit | Renewal;

const ymd = (day: number) => `2097-03-${String(10 + day).padStart(2, "0")}`;
const pesos = (d: { double: boolean }) => (d.double ? 2 : 1) * AMOUNT;

type Mailed = Deposit | Retiro | Announcement | Investment;
function mailOf(d: Mailed, n: number): BrokerNotification {
  if (d.what === "retiro") {
    return fintualRetiroPaid({ goal: GOALS[d.goal]!, amount_clp: pesos(d), units: `${20 * (n + 1)}.3457`, at: `${ymd(d.day)}T16:0${n}:00.000Z`, destination_account: NUMBER, message_id: `<vitest-order-${n}@test>` });
  }
  const base = { occurred_at: `${ymd(d.day)}T16:0${n}:00.000Z`, message_id: `<vitest-order-${n}@test>`, amount: pesos(d), currency: "clp" as const };
  if (d.what === "announcement") return brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", ...base, goal_name: null });
  if (d.what === "investment") {
    const allocations = [{ goal_name: GOALS[0], fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount: pesos(d), units: `${10 * (n + 1)}.3457` }];
    return brokerNotification({ kind: "goal_investment", subject: "Invertimos tu plata", ...base, funded_from: "broker_balance", executed_on: ymd(d.day), allocations });
  }
  if (d.shape === "balance" || d.shape === "racional") return brokerNotification({ kind: "deposit", subject: "Tu depósito está listo para invertir", ...base });
  const parts = d.shape === "goal" ? [pesos(d)] : [pesos(d) / 5, (pesos(d) * 4) / 5];
  return brokerNotification({
    kind: "goal_investment", subject: "Invertimos tu depósito", ...base, funded_from: "deposit", executed_on: ymd(d.day),
    allocations: parts.map((amount, i) => ({ goal_name: d.formerly ? FORMER_NAME : GOALS[i]!, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount, units: `${10 * (n + 1) + i}.3457` })),
  });
}

/** How often a poll ended with a row of the certificado paired to a bank line: a case that never sees one proves nothing of it. */
let certificadoPairsSeen = 0;

/** The rows of the goals the examples' mails also state, and of the purchase long ago. */
function sendCertificado(d: Certificado, docs: readonly { doc: Doc; n: number }[]): void {
  const goals = GOALS.map((name, i) => ({ id: `99008810${i}`, name }));
  const transactions: FundTransaction[] = goals.map((investment) => ({ date: "2090-01-02", investment, medio: null, clp_in: 1_000_000, clp_out: 0, units_in: 1_000_000, units_out: 0, unit_value: 1 }));
  const add = (goal: string, day: number, amount: number, units: number) => {
    const investment = goals.find((g) => g.name === goal)!;
    const [i, o] = amount > 0 ? [1, 0] : [0, 1];
    transactions.push({ date: ymd(day), investment, medio: "Transferencia electronica", clp_in: i * amount, clp_out: -o * amount, units_in: i * units, units_out: o * units, unit_value: 1 });
  };
  for (const { doc, n } of docs) {
    if (doc.what !== "deposit" && doc.what !== "investment" && doc.what !== "retiro") continue;
    const mail = mailOf(doc, n);
    if (doc.what === "retiro") add(GOALS[doc.goal]!, doc.day - d.early, -pesos(doc), Number(mail.units));
    for (const a of mail.allocations ?? []) if (a.goal_name != null) add(a.goal_name === FORMER_NAME ? GOALS[0] : a.goal_name, doc.day, a.amount, Number(a.units));
  }
  const closing = new Map(goals.map((g) => [g.id, { lastDay: "2097-03-31", units: transactions.filter((t) => t.investment.id === g.id).reduce((s, t) => s + t.units_in - t.units_out, 0) }]));
  const { waiting } = importFintualCertificado(transactions, { maxMonth: "2097-12", automatic: { closing, otherSerie: new Map() } });
  expect(waiting).toEqual([]);
  // As the document's own apply does: it proves the day of every retiro it prints.
  recordCertificadoSales(transactions);
  settleFundSales();
}

const TERM_DEPOSIT_NUMBER = "099900000001";
const EXPLAINED = { person: "0222222230 Transf. a Ana Rojas", card: "Pago Tarjeta De Credito", charge: "COM.MANTENCION PLAN" };
const termDepositText = (l: Line) => (l.credit ? `DAP ${TERM_DEPOSIT_NUMBER} ABONADO` : "Cargo Mercado Capitales");
const descriptionOf = (l: Line) => (l.prints === "term_deposit" ? termDepositText(l) : l.prints != null ? EXPLAINED[l.prints] : l.named ? "Transf a Fintual Adm" : "Transf. Internet a otro Bancos");
const printed = (l: Line) => ({ occurred_on: ymd(l.day), amount_clp: l.credit ? pesos(l) : -pesos(l), description: descriptionOf(l), document_no: l.prints === "term_deposit" ? TERM_DEPOSIT_NUMBER.slice(-7) : "" });

function otherCheckingId(): number {
  const id = listMovementBalanceCashAccountIds().find((a) => a !== checkingAccountId());
  if (id == null) throw new Error("the test database has one checking account");
  return id;
}

function sendLines(lines: readonly Line[]): void {
  for (const [id, own] of [[checkingAccountId(), lines.filter((l) => !l.other)], [otherCheckingId(), lines.filter((l) => l.other)]] as const) {
    if (own.length > 0) importCheckingPartialMovements(id, own.map(printed), { fetchedAt: new Date(NOW) });
  }
}

function sendCartola(lines: readonly Line[]): void {
  importCheckingCartola(checkingAccountId(), {
    source_file: "vitest-order.xlsx",
    period_month: "2097-03",
    period_from: "2097-03-01",
    period_to: "2097-03-31",
    saldo_inicial_clp: 10_000_000,
    saldo_final_clp: 10_000_000 + lines.reduce((s, l) => s + printed(l).amount_clp, 0),
    movements: [...lines].sort((a, b) => a.day - b.day).map((l) => ({ ...printed(l), branch: "Principal" })),
    skipped: [],
    notes: [],
  });
}

function sendNotices(d: Notices | Wire): void {
  const broker = db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = 'fintual' AND kind = 'rut'`).pluck().get() as string;
  const party = (rut: string | null, number: string) => ({ name: "Ana Rojas", rut, bank: null, account_type: null, account_number: number, email: null });
  const notice = (day: number, rut: string, number: string): TransferNotice => ({
    message_id: `<vitest-order-notice-${number}@test>`, sent_at_chile: `${ymd(day)} 11:02`, subject: "Transferencia", kind: "outgoing", date: ymd(day),
    amount: AMOUNT, from: party(null, NUMBER), to: party(rut, number), comment: null, scheduled: false,
  });
  if (d.what === "wire") {
    applyBankTransferNotices({ issuer: "santander", notices: [{ ...notice(d.day, broker, "555001"), message_id: `<vitest-order-wire-${d.day}@test>` }] });
    return;
  }
  applyBankTransferNotices({ issuer: "santander", notices: [notice(d.broker_day, broker, "555001"), notice(d.other_day, "222222230", "555002")] });
}

function sendTermDeposit(d: TermDeposit): void {
  const payload = { bank: "santander", deposit_number: TERM_DEPOSIT_NUMBER, event: "opened", currency: "clp", principal: AMOUNT, payout: AMOUNT + 3_000, start_on: ymd(d.day), end_on: "2097-04-15", renewable: true } as const;
  applyTermDepositReceipt(payload, "<vitest-order-term-deposit@test>", NOW.slice(0, 10));
}

const [ENDED_NUMBER, REACHED] = ["099900000002", 5_003_000];
function sendRenewal(d: Renewal): void {
  const principal = REACHED + (d.money === "added" ? AMOUNT : -AMOUNT);
  const payload =
    d.receipt === "ended"
      ? { deposit_number: ENDED_NUMBER, principal: REACHED - 3_000, payout: REACHED, start_on: "2097-02-08", end_on: ymd(d.day), renewable: false }
      : { deposit_number: TERM_DEPOSIT_NUMBER, principal, payout: principal + 4_000, start_on: ymd(d.day), end_on: "2097-04-15", renewable: true };
  applyTermDepositReceipt({ bank: "santander", event: "opened", currency: "clp", ...payload }, `<vitest-order-renewal-${d.receipt}@test>`, NOW.slice(0, 10));
}

/** The links between two movements of the month, and the transfers that are a renewal's difference with the pesos left on their row. */
const joined = () => ({
  links: db.prepare(`SELECT l.link_source, a.amount_minor AS a, b.amount_minor AS b FROM flow_links l JOIN movements a ON a.flow_id = l.flow_id JOIN movements b ON b.flow_id = l.counterpart_flow_id WHERE a.occurred_on LIKE '2097-03-%' ORDER BY 1, 2, 3`).all(),
  differences: db.prepare(`SELECT t.amount_minor AS pesos, r.amount_minor AS rest FROM term_deposit_differences d JOIN movements t ON t.id = d.transfer_movement_id JOIN movements r ON r.id = d.row_movement_id WHERE t.occurred_on LIKE '2097-03-%'`).all(),
});

/** Every movement of the month on checking and on the broker's accounts, with the document its evidence states, without its id. Of two lines
 * that print the same, which became the transfer says nothing: a key is read without its place among them. */
const ledger = () => [
  // A flow says what its movement is now, whatever the movement was first written as.
  ...db
    .prepare(
      `SELECT 'stale flow' AS flow, m.occurred_on, m.amount_minor FROM movements m JOIN flows f ON f.id = m.flow_id
       WHERE m.occurred_on LIKE '2097-03-%' AND (f.occurred_on <> m.occurred_on OR f.amount_minor <> abs(m.amount_minor)
         OR (m.account_id IS NULL AND (f.from_account_id, f.to_account_id) IS NOT (m.from_account_id, m.to_account_id))
         OR (m.account_id IS NOT NULL AND COALESCE(f.from_account_id, f.to_account_id) IS NOT m.account_id))`
    )
    .all(),
  ...db
    .prepare(
      `SELECT occurred_on AS day, amount_minor AS pesos, account_id AS alone, from_account_id AS f, to_account_id AS t, units_delta AS units, flow_kind AS kind,
              (SELECT f.kind FROM flows f WHERE f.id = movements.flow_id) AS flow,
              (SELECT COALESCE(c.rut, c.name) FROM bank_row_counterparts c WHERE c.movement_id = movements.id) AS counterpart,
              e.source_kind AS document, rtrim(e.document_key, '0123456789') AS document_key, e.authority, e.stated_on, e.stated_amount_minor AS stated_pesos, e.stated_period, e.stated_document_no,
              IIF(e.source_kind = 'manual', NULL, e.stated_description) AS stated_text
       FROM movements JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = movements.id WHERE occurred_on LIKE '2097-03-%' AND COALESCE(note, '') NOT LIKE 'import:cartola|anchor|%' AND COALESCE(flow_kind, '') NOT IN ('opening_balance', 'history_gap')
       ORDER BY 1, 2, 3, 4, 5, 6, 7, document, document_key`
    )
    .all(),
];

/** What waits for a person: how many conditions of each family are open. */
const waiting = () =>
  db
    .prepare(
      `SELECT substr(condition_key, 1, instr(condition_key, ':')) AS family, COUNT(*) AS n FROM app_messages
       WHERE kind = 'notification' AND resolved_at IS NULL AND condition_key LIKE '%:%' GROUP BY 1 ORDER BY 1`
    )
    .all();

/**
 * The ledger and what waits for a person after the documents arrive one by one, each followed by the poll that
 * sends every mail read so far. `then`: what a person does after, followed by one more poll. `settled`: the money the
 * certificado states, when not every mail of it is among the documents.
 */
function after(docs: readonly { doc: Doc; n: number }[], then?: (poll: () => void, arrives: (doc: Doc, n: number) => void) => void, settled = docs) {
  return rolledBack(() => {
    GOALS.forEach((name, i) =>
      goalBoughtLongAgo(declareFintualGoal({ goalId: `99008810${i}`, name, fundName: "Vitest Fund", publicSerie: 990188 + i, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId)
    );
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
    // Whose the accounts are: without it no mail says that a transfer went to somebody else.
    db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
    db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', '11111112k')`).run();
    clearAggregationCache();
    const mails: Record<"fintual" | "racional", BrokerNotification[]> = { fintual: [], racional: [] };
    const lines: Line[] = [];
    let certificado: Certificado | null = null;
    const poll = () => {
      if (lines.length > 0) sendLines(lines);
      // The app reads the expenses between any two documents: that files categories and links of its own.
      syncExpenseLinksNow();
      settleBankTransferNotices();
      settleAutomaticMirrorPairs();
      for (const broker of ["fintual", "racional"] as const) if (mails[broker].length > 0) applyBrokerNotifications({ broker, notifications: mails[broker] });
      // The installed certificado is sent whole by every poll, after the mails.
      if (certificado != null) sendCertificado(certificado, settled);
      settleAutomaticMirrorPairs();
      certificadoPairsSeen += db.prepare(`SELECT COUNT(*) FROM movement_mirror_merges WHERE automatic = 1 AND 'fintual-certificado' IN (substr(out_document_key, 1, 19), substr(in_document_key, 1, 19))`).pluck().get() as number;
    };
    const arrives = (doc: Doc, n: number) => {
      if (doc.what === "deposit" || doc.what === "retiro" || doc.what === "announcement" || doc.what === "investment") mails[doc.what === "deposit" && doc.shape === "racional" ? "racional" : "fintual"].push(mailOf(doc, n));
      else if (doc.what === "line") lines.push(doc);
      else if (doc.what === "notices" || doc.what === "wire") sendNotices(doc);
      else if (doc.what === "certificado") certificado = doc;
      else if (doc.what === "term_deposit") sendTermDeposit(doc);
      else if (doc.what === "renewal") sendRenewal(doc);
      else sendCartola(doc.lines ?? docs.flatMap(({ doc: d }) => (d.what === "line" && !d.other ? [d] : [])));
      poll();
    };
    for (const { doc, n } of docs) arrives(doc, n);
    poll();
    if (then != null) {
      then(poll, arrives);
      poll();
    }
    // The expenses are read once more: the last settle may have joined what they had linked by its pesos.
    syncExpenseLinksNow();
    const names = db.prepare(`SELECT goal_id, name_key FROM fintual_goal_names WHERE goal_id LIKE '99008810_' ORDER BY 1, 2`);
    const state = () => ({ ledger: ledger(), waiting: waiting(), joined: joined(), names: names.all() });
    const left = state();
    poll();
    syncExpenseLinksNow();
    expect(state(), "a poll with nothing new").toEqual(left);
    return left;
  });
}

function orders<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/** Every order of up to four documents, one in five of five's 120 (each document comes first in some). */
function expectOneLedger(docs: readonly Doc[], happens: (order: readonly number[]) => boolean = () => true) {
  const numbered = docs.map((doc, n) => ({ doc, n }));
  const [first, ...others] = orders(numbered).filter((_, i) => docs.length < 5 || i % 5 === 0);
  const wanted = after(first!);
  for (const o of others) if (happens(o.map(({ n }) => n))) expect(after(o), o.map(({ n }) => n).join(" ")).toEqual(wanted);
  return wanted;
}

/**
 * A replay polls after every document, and each poll reads all of history: the synthetic person's months,
 * which no example reads, were most of what this file cost. They are taken out in a transaction around the
 * whole file that is rolled back (each replay is a savepoint inside it), so no other file sees them gone.
 */
beforeAll(() => {
  db.exec("BEGIN");
  // The first four hold rows that a movement cannot be deleted under.
  for (const table of ["flow_income_overrides", "payroll_work_earnings", "f22_settlements", "us_f1040_settlements", "cc_statement_lines", "cc_statements", "cc_installment_purchases", "movements"]) db.prepare(`DELETE FROM ${table}`).run();
  clearAggregationCache();
});
afterAll(() => {
  db.exec("ROLLBACK");
  clearAggregationCache();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  clearAggregationCache();
});

const deposit = fc.record({ what: fc.constant("deposit" as const), shape: fc.constantFrom<DepositShape>("balance", "goal", "split"), day: fc.integer({ min: 0, max: 4 }), double: fc.boolean() });
const line = fc.record({ what: fc.constant("line" as const), day: fc.integer({ min: 0, max: 5 }), double: fc.boolean(), named: fc.boolean(), other: fc.boolean(), prints: fc.oneof({ weight: 5, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: fc.constantFrom("person" as const, "card" as const, "charge" as const, "term_deposit" as const) }) });
const announcement = fc.record({ what: fc.constant("announcement" as const), day: fc.integer({ min: 0, max: 2 }), double: fc.boolean() });

describe("deposits to a broker and the bank's lines", () => {
  it.each<{ name: string; docs: Doc[] }>([
    { name: "one deposit, one line", docs: [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }] },
    { name: "one deposit over two goals, one line", docs: [{ what: "deposit", shape: "split", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }] },
    { name: "two deposits, two lines", docs: [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "deposit", shape: "goal", day: 3, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 3, double: false, named: false }] },
    { name: "one deposit, a line of the same day on two accounts", docs: [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false, other: true }, { what: "cartola" }] },
    { name: "a deposit announced the day before, its line dated after", docs: [{ what: "announcement", day: 0, double: false }, { what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "cartola" }] },
  ])("leave one ledger in every order: $name", ({ docs }) => {
    expectOneLedger(docs);
  }, 240_000);

  it("a tie waits for a person until a line of its own settles it", { timeout: 240_000 }, () => {
    const tied: Doc[] = [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false }];
    const tie = expect.objectContaining({ family: "deposit-line-tie:" });
    expect(expectOneLedger(tied).waiting).toContainEqual(tie);
    expect(expectOneLedger([...tied, { what: "line", day: 1, double: false, named: true }]).waiting).not.toContainEqual(tie);
  });

  it("a tie ends when the bank's mail names the broker on one of its lines, whichever came first", () => {
    const left = expectOneLedger([
      { what: "deposit", shape: "goal", day: 4, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 2, double: false, named: false },
      { what: "cartola" }, { what: "notices", broker_day: 2, other_day: 1 },
    ]);
    expect(left.ledger).toHaveLength(2);
    expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  }, 240_000);

  it("a line the bank posted a day late ties once its mail dates it on the deposit's day, though the deposit had its line by then", () => {
    const left = expectOneLedger([
      { what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 2, double: false, named: false },
      { what: "notices", broker_day: 1, other_day: 1 },
    ]);
    expect(left.ledger).toHaveLength(3);
    expect(left.waiting).toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  }, 240_000);

  it.each<{ shape: DepositShape; listed: "cartola" | "daily listing" }>([
    { shape: "balance", listed: "cartola" }, { shape: "goal", listed: "cartola" }, { shape: "split", listed: "cartola" }, { shape: "balance", listed: "daily listing" },
  ])("two equal wires of two days that the bank posts together keep a day each ($shape, $listed)", ({ shape, listed }) => {
    const lines: Line[] = [{ what: "line", day: 2, double: false, named: true }, { what: "line", day: 2, double: false, named: true }];
    const left = expectOneLedger([
      { what: "deposit", shape, day: 1, double: false }, { what: "deposit", shape, day: 2, double: false }, { what: "wire", day: 1 }, { what: "wire", day: 2 },
      ...(listed === "cartola" ? [{ what: "cartola" as const, lines }] : lines),
    ]);
    const paid = (left.ledger as { day: string; f: number | null }[]).filter((m) => m.f === checkingAccountId()).map((m) => m.day);
    expect(paid).toEqual([ymd(1), ymd(2)]);
  }, 600_000);

  it("the expenses guess no line of a tied deposit, whatever category one of them has", () => {
    const deposit = { doc: { what: "deposit" as const, shape: "goal" as const, day: 1, double: false }, n: 0 };
    const line = (n: number) => ({ doc: { what: "line" as const, day: 1, double: false, named: false }, n });
    // The matcher files «deposits» on a line while it is the only one: later that reads as a person's word.
    const linked = (docs: Parameters<typeof after>[0]) => {
      let links: number | null = null;
      after(docs, () => {
        const checking = checkingAccountId();
        const id = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ? AND occurred_on = ? ORDER BY id LIMIT 1`).pluck().get(checking, -AMOUNT, ymd(1)) as number;
        const row = { source: "checking" as const, account_id: checking, purchase_key: checkingGastosMovementPurchaseKey(id, "gastos"), category_slug: "deposits", amount_clp: AMOUNT, amount_usd: null, purchase_notes: "", merchant: "Transf. Internet a otro Bancos", purchase_on: ymd(1), occurred_on: ymd(1) };
        const goal = db.prepare(`SELECT account_id FROM movements WHERE amount_minor = ? AND occurred_on = ?`).pluck().get(AMOUNT, ymd(1)) as number;
        const count = (match: ParsedDepositMatchSegment[]) => {
          syncExpenseDepositLinksFromGastosLines([{ ...row, deposit_match: match }]);
          return db.prepare(`SELECT COUNT(*) FROM flow_links k JOIN movements m ON m.flow_id = k.flow_id WHERE k.kind = 'funded_deposit' AND m.id = ?`).pluck().get(id) as number;
        };
        links = count([]) + count([{ account_id: goal, occurred_on: ymd(1), amount_clp: AMOUNT, movement_id: null }]);
      });
      return links;
    };
    expect(linked([deposit, line(1), line(2)])).toBe(0);
  });

  it("a tie ends when one of its lines turns out to be something else", () => {
    const docs: Doc[] = [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false }];
    const left = after(docs.map((doc, n) => ({ doc, n })), () => {
      const checking = checkingAccountId();
      const [line] = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ? AND occurred_on = ? ORDER BY id`).pluck().all(checking, -AMOUNT, ymd(1)) as number[];
      const savings = db.prepare(`SELECT id FROM accounts WHERE id <> ? ORDER BY id LIMIT 1`).pluck().get(checking) as number;
      expect(promoteSingleLegToTransfer(line!, { fromAccountId: checking, toAccountId: savings, note: "vitest order", evidence: "kept", unitsDelta: null, occurredOn: null })).toBe(true);
    });
    expect(left.ledger).toHaveLength(2);
    expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  });

  it.each<DepositShape>(["goal", "split"])("a %s deposit written before its claim was kept finds its line on the next send", (shape) => {
    const deposit = { doc: { what: "deposit" as const, shape, day: 1, double: false }, n: 0 };
    const line: Line = { what: "line", day: 1, double: false, named: false };
    const found = after([deposit], (poll) => {
      db.prepare(`DELETE FROM broker_deposit_mail_claims WHERE message_id = '<vitest-order-0@test>'`).run();
      poll();
      sendLines([line]);
    });
    expect(found).toEqual(after([deposit, { doc: line, n: 1 }]));
  });

  it.each(["person", "card", "charge", "term_deposit"] as const)("a line whose text explains it (%s) is no deposit's, alone or beside another", (prints) => {
    const deposit: Doc = { what: "deposit", shape: "goal", day: 1, double: false };
    const explained: Doc = { what: "line", day: 1, double: false, named: false, prints };
    const alone = expectOneLedger([deposit, explained]);
    expect(alone.ledger).toHaveLength(2);
    // Beside the one that is it there is no tie: the deposit is that line's.
    const beside = expectOneLedger([deposit, explained, { what: "line", day: 1, double: false, named: false }]);
    expect(beside.ledger).toHaveLength(2);
    expect(beside.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  });

  it("a term deposit's charge is the term deposit's and never the broker's, whichever document comes first", { timeout: 240_000 }, () => {
    const goal: Doc = { what: "deposit", shape: "goal", day: 1, double: false };
    const charge: Doc = { what: "line", day: 1, double: false, named: false, prints: "term_deposit" };
    const opened: Doc = { what: "term_deposit", day: 1 };
    const pair = (left: { ledger: unknown[] }) =>
      left.ledger.filter((m) => (m as { f: number | null }).f === checkingAccountId()).map((m) => (m as { units: number | null }).units);
    const alone = expectOneLedger([goal, charge, opened, { what: "cartola" }]);
    // One transfer into the term deposit, and the broker's deposit still waiting on its goal.
    expect([alone.ledger.length, pair(alone)]).toEqual([2, [null]]);
    const beside = expectOneLedger([goal, charge, opened, { what: "cartola" }, { what: "line", day: 1, double: false, named: false }]);
    expect(beside.ledger).toHaveLength(2);
    expect(pair(beside).sort()).toEqual([10.3457, null]);
    // The expenses had linked the charge to the goal by its pesos while no document said what it was.
    after([goal, charge, opened].map((doc, n) => ({ doc, n })), () => {
      syncExpenseLinksNow();
      expect(db.prepare(`SELECT COUNT(*) FROM flow_links k JOIN movements m ON m.flow_id IN (k.flow_id, k.counterpart_flow_id) WHERE m.occurred_on LIKE '2097-03-%'`).pluck().get()).toBe(0);
    });
    for (const left of [alone, beside]) expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  });

  it("a term deposit's payout is no retiro's credit, alone or beside the one that is", { timeout: 240_000 }, () => {
    const retiro: Doc = { what: "retiro", goal: 0, day: 1, double: false };
    const payout: Doc = { what: "line", day: 1, double: false, named: false, credit: true, prints: "term_deposit" };
    const arrivals = (left: { ledger: unknown[] }) => left.ledger.filter((m) => (m as { t: number | null }).t === checkingAccountId()).length;
    const plain = (left: { ledger: unknown[] }) => left.ledger.filter((m) => (m as { alone: number | null }).alone === checkingAccountId()).length;
    const alone = expectOneLedger([retiro, payout]);
    const beside = expectOneLedger([retiro, payout, { what: "line", day: 1, double: false, named: false, credit: true }]);
    // The retiro written from its mail, then the one with its credit: the payout is a row of its own in both.
    for (const left of [alone, beside]) expect([arrivals(left), plain(left)]).toEqual([1, 1]);
  });

  describe.each([
    ["added", { what: "deposit", shape: "goal", day: 1, double: false }],
    ["taken out", { what: "retiro", goal: 0, day: 1, double: false }],
  ] as const)("the line of what a renewal %s, beside a broker's money of the same pesos and day", (money, broker) => {
    const credit = money === "taken out";
    const line: Line = { what: "line", day: 1, double: false, named: false, credit };
    const difference: Line = { ...line, prints: "term_deposit" };
    const [ended, began] = (["ended", "began"] as const).map((receipt): Doc => ({ what: "renewal", receipt, money, day: 1 })) as [Doc, Doc];
    const rest = credit ? -(REACHED - AMOUNT) : REACHED;
    type Row = { alone: number | null; f: number | null; t: number | null; pesos: number; };
    const onChecking = (left: { ledger: unknown[] }) => (left.ledger as Row[]).filter((m) => [m.alone, m.f, m.t].includes(checkingAccountId()));

    it("is the term deposit's in every order, and the broker's finds none", { timeout: 240_000 }, () => {
      // With a cartola on file first, a retiro none of its credits is, is never written.
      const left = expectOneLedger([broker, { what: "cartola", lines: [difference] }, ended, began], (order) => !credit || order.indexOf(0) < order.indexOf(1));
      expect(left.joined).toEqual({ links: [], differences: [{ pesos: AMOUNT, rest }] });
      // A retiro is written from its mail alone; a deposit waits on its goal.
      expect(onChecking(left)).toHaveLength(credit ? 2 : 1);
      expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
    });

    it("leaves the broker's own line to it in every order", { timeout: 240_000 }, () => {
      const left = expectOneLedger([broker, { what: "cartola", lines: [difference, line] }, ended, began]);
      // Listed one by one first, and settled by the cartola at the end.
      expect(expectOneLedger([broker, difference, line, ended, began, { what: "cartola" }], (order) => order[5] === 5)).toEqual(left);
      expect(left.joined).toEqual({ links: [], differences: [{ pesos: AMOUNT, rest }] });
      expect(onChecking(left).filter((m) => m.alone != null)).toEqual([]);
      expect(onChecking(left)).toHaveLength(2);
      expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
    });

    it("is no broker's while nothing says what the renewal was", { timeout: 240_000 }, () => {
      const left = expectOneLedger([broker, difference, began]);
      expect(left.joined).toEqual({ links: [], differences: [] });
      expect(onChecking(left).filter((m) => m.alone != null)).toHaveLength(1);
    });
  });

  it("a tie of old history raises nothing, and one raised in time stays until it is settled", () => {
    const tied: Doc[] = [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false }];
    const tie = expect.objectContaining({ family: "deposit-line-tie:" });
    vi.setSystemTime(new Date("2097-07-02T15:00:00.000Z"));
    const listed = after(tied.map((doc, n) => ({ doc, n })), () => expect(openDepositLineTies()).toMatchObject([{ lines: [expect.anything(), expect.anything()] }]));
    expect(listed.waiting).not.toContainEqual(tie);
    vi.setSystemTime(new Date(NOW));
    expect(after(tied.map((doc, n) => ({ doc, n })), () => vi.setSystemTime(new Date("2097-07-02T15:00:00.000Z"))).waiting).toContainEqual(tie);
  });

  it("leave one ledger in every order", () => {
    fc.assert(
      fc.property(fc.array(deposit, { minLength: 1, maxLength: 2 }), fc.array(line, { minLength: 1, maxLength: 2 }), fc.constantFrom("none", "cartola", "announcement"), announcement, (deposits, lines, extra, announced) => {
        expectOneLedger([...deposits, ...lines, ...(extra === "cartola" ? [{ what: "cartola" as const }] : extra === "announcement" ? [announced] : [])]);
      }),
      { numRuns: 6 }
    );
  }, 240_000);

  // Two brokers' mails never share a line here: each broker's send is judged on its own.
  it("leave one ledger in every order, for the other broker", () => {
    const racional = deposit.map((d): Deposit => ({ ...d, shape: "racional" }));
    fc.assert(
      fc.property(fc.array(racional, { minLength: 1, maxLength: 2 }), fc.array(line, { minLength: 1, maxLength: 2 }), (deposits, lines) => {
        expectOneLedger([...deposits, ...lines]);
      }),
      { numRuns: 6 }
    );
  }, 240_000);

  // By the daily listing: with a cartola on file first, a retiro none of its credits is, is never written.
  it("leave one ledger in every order of retiros and credits", () => {
    const retiro = fc.record({ what: fc.constant("retiro" as const), goal: fc.constantFrom<0 | 1>(0, 1), day: fc.integer({ min: 0, max: 4 }), double: fc.constant(false) });
    const credit = line.map((l): Line => ({ ...l, double: false, credit: true, prints: l.prints && (l.prints === "term_deposit" ? l.prints : "person") }));
    fc.assert(
      fc.property(fc.array(retiro, { minLength: 1, maxLength: 2 }), fc.array(credit, { minLength: 1, maxLength: 2 }), (retiros, credits) => {
        expectOneLedger([...retiros, ...credits]);
      }),
      { numRuns: 6 }
    );
  }, 240_000);
});

describe("the certificado beside the mails of the same money and the bank's lines", () => {
  const listed = (day: number, credit = false): Cartola => ({ what: "cartola", lines: [{ what: "line", day, double: false, named: true, credit }] });
  const balance = (day: number): Doc[] => [{ what: "deposit", shape: "balance", day, double: false }, { what: "investment", day: day + 1, double: false }];
  const goal = (day: number): Doc => ({ what: "deposit", shape: "goal", day, double: false });
  const retiro = (day: number): Doc => ({ what: "retiro", goal: 0, day, double: false });
  it.each<{ name: string; docs: Doc[] }>([
    { name: "a deposit straight to a goal", docs: [goal(2), listed(1), { what: "certificado", early: 0 }] },
    { name: "a deposit to the balance and its investment", docs: [...balance(1), listed(1), { what: "certificado", early: 0 }] },
    { name: "a retiro paid days after it was sold", docs: [retiro(4), listed(4, true), { what: "certificado", early: 3 }] },
  ])("leave one ledger in every order: $name", ({ docs }) => {
    certificadoPairsSeen = 0;
    expectOneLedger(docs);
    expect(certificadoPairsSeen).toBeGreaterThan(0);
  }, 240_000);

  it.each([[[0, 1, 2]], [[1, 2, 0]], [[2, 1, 0]], [[2, 0, 1]]])("a retiro sold on an earlier day is one sale and one payment, in order %j", (order) => {
    const docs = [retiro(4), listed(4, true), { what: "certificado", early: 3 } as const].map((doc, n) => ({ doc, n }));
    after(order.map((i) => docs[i]!), (poll) => {
      const rows = () => db.prepare(`SELECT id, occurred_on, amount_minor, units_delta IS NOT NULL AS cuotas FROM movements WHERE from_account_id IS NOT NULL AND occurred_on LIKE '2097-03-%' ORDER BY occurred_on`).all() as { id: number; occurred_on: string; amount_minor: number; cuotas: number }[];
      const first = rows();
      expect(first.map(({ id: _id, ...r }) => r)).toEqual([{ occurred_on: ymd(1), amount_minor: AMOUNT, cuotas: 1 }, { occurred_on: ymd(4), amount_minor: AMOUNT, cuotas: 0 }]);
      expect(fundSalesOnFile().map((x) => [x.sold_on, x.paid_on, x.basis])).toEqual([[ymd(1), ymd(4), "certificado"]]);
      poll();
      expect(rows()).toEqual(first);
    });
  }, 60_000);

  // The mail first makes an account of the name, which the certificado's own import joins to the goal (`fintualCertificadoApply.ts`).
  it("a mail read after the certificado that prints the goal's former name finds the goal by the row, paired or not", () => {
    certificadoPairsSeen = 0;
    expectOneLedger([{ what: "certificado", early: 0 }, listed(1), { what: "deposit", shape: "goal", day: 2, double: false, formerly: true }], (order) => order.indexOf(0) < order.indexOf(2));
    expect(certificadoPairsSeen).toBeGreaterThan(0);
  }, 240_000);

  it("leave one ledger in every order", () => {
    const day = fc.integer({ min: 0, max: 3 });
    const money = fc.oneof(day.map(balance), day.map((d) => [goal(d)]), day.map((d) => [retiro(d + 1)]));
    const twice = fc.tuple(fc.constantFrom("goal", "retiro"), day, day).map(([what, a, b]) => (what === "goal" ? [goal(a), goal(b)] : [retiro(a + 1), retiro(b + 1)]));
    const lines = fc.array(line.map((l): Line => ({ ...l, double: false, other: false, prints: undefined })), { minLength: 1, maxLength: 2 });
    certificadoPairsSeen = 0;
    fc.assert(
      fc.property(fc.oneof(money, twice), lines, fc.boolean(), fc.integer({ min: 0, max: 3 }), (docs, some, alone, early) => {
        // A retiro its cartola does not list is never written, and one read before the cartola is: its credit is among them.
        const paid = docs.flatMap((d): Line[] => (d.what === "retiro" ? [{ what: "line", day: d.day, double: false, named: true, credit: true }] : []));
        const own = paid.length > 0 ? [...paid, ...some.slice(0, 2 - paid.length).map((l) => ({ ...l, credit: true }))] : some;
        // The cartola lists the lines, which the daily listing had one by one before it or not.
        const bank: Doc[] = alone || docs.length + own.length > 3 ? [{ what: "cartola", lines: own }] : [...own, { what: "cartola" }];
        expectOneLedger([...docs, ...bank, { what: "certificado", early }]);
      }),
      { numRuns: 40 }
    );
    expect(certificadoPairsSeen).toBeGreaterThan(0);
  }, 480_000);

  it("a deposit link the app guessed holds no transfer: a second line that fits still takes it apart", () => {
    const daily: Line = { what: "line", day: 0, double: false, named: true };
    expectOneLedger([...balance(0), daily, daily, { what: "certificado", early: 0 }]);
  }, 240_000);

  /** The month's rows and transfers on file, ids included. */
  const rowsOnFile = () => db.prepare(`SELECT id, occurred_on, account_id, from_account_id, to_account_id FROM movements WHERE occurred_on LIKE '2097-03-%' ORDER BY id`).all();
  const pairOnFile = () => db.prepare(`SELECT transfer_movement_id FROM movement_mirror_merges WHERE automatic = 1`).pluck().all() as number[];

  it("a pair a person filed something on stays as it is when its mail arrives", () => {
    const docs = [listed(1), { what: "certificado", early: 0 } as const].map((doc, n) => ({ doc, n: n + 1 }));
    // The certificado is written from the deposit's own mail, which has not arrived.
    const mail = goal(2);
    after(docs, (poll, arrives) => {
      const [transfer] = pairOnFile();
      expect(pairOnFile()).toHaveLength(1);
      db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) SELECT flow_id, from_account_id, 'Vitest nota' FROM movements WHERE id = ?`).run(transfer);
      const before = rowsOnFile();
      arrives(mail, 0);
      poll();
      expect(rowsOnFile()).toEqual(before);
    }, [{ doc: mail, n: 0 }]);
  });

  it.each([0, 1])("of two pairs of the same pesos, the mail of one (%i) takes the one whose cuotas it states", (n) => {
    const settled = [{ doc: goal(0), n: 0 }, { doc: goal(9), n: 1 }];
    const bank: Doc = { what: "cartola", lines: [0, 9].map((day) => ({ what: "line", day, double: false, named: true })) };
    const units = db.prepare(`SELECT units_delta FROM movements WHERE id IN (SELECT transfer_movement_id FROM movement_mirror_merges WHERE automatic = 1) ORDER BY 1`).pluck();
    after([{ doc: { what: "certificado", early: 0 }, n: 2 }, { doc: bank, n: 3 }], (_poll, arrives) => {
      expect(units.all()).toEqual([10.3457, 20.3457]);
      arrives(settled[n]!.doc, n);
      expect(units.all()).toEqual([n === 0 ? 20.3457 : 10.3457]);
    }, settled);
  });
});

describe("what a person answered stays, whatever arrives later", () => {
  const goalDeposit: Doc = { what: "deposit", shape: "goal", day: 1, double: false };
  const plainLine: Line = { what: "line", day: 1, double: false, named: false };
  const tie = expect.objectContaining({ family: "deposit-line-tie:" });
  const numbered = (docs: readonly Doc[]) => docs.map((doc, n) => ({ doc, n }));
  const lineIds = () => db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ? AND occurred_on = ? ORDER BY id`).pluck().all(checkingAccountId(), -AMOUNT, ymd(1)) as number[];
  const goalRow = () => db.prepare(`SELECT id FROM movements WHERE account_id IS NOT NULL AND amount_minor = ? AND occurred_on LIKE '2097-03-%' AND units_delta IS NOT NULL`).pluck().get(AMOUNT) as number;
  const transfers = () => db.prepare(`SELECT id, flow_id FROM movements WHERE from_account_id = ? AND amount_minor = ? AND occurred_on LIKE '2097-03-%' ORDER BY id`).all(checkingAccountId(), AMOUNT) as { id: number; flow_id: number }[];
  const deposits = () => db.prepare(`SELECT id FROM cc_expense_categories WHERE slug = 'deposits'`).pluck().get() as number;

  it("an automatic match gives its line back when a second one is listed; one on a line a person filed does not", () => {
    const secondLine = (setBy: "automatic" | "person") => {
      let kept: unknown;
      const left = after(numbered([goalDeposit, plainLine]), (poll, arrives) => {
        const [match] = transfers();
        db.prepare(`DELETE FROM flow_categories WHERE flow_id = ?`).run(match!.flow_id);
        db.prepare(`INSERT INTO flow_categories (flow_id, account_id, category_id, set_by) VALUES (?, ?, ?, ?)`).run(match!.flow_id, checkingAccountId(), deposits(), setBy);
        poll();
        arrives(plainLine, 2);
        poll();
        kept = transfers().some((t) => t.id === match!.id);
      });
      return { kept, tied: left.waiting.some((w) => (w as { family: string }).family === "deposit-line-tie:") };
    };
    expect(secondLine("automatic")).toEqual({ kept: false, tied: true });
    expect(secondLine("person")).toEqual({ kept: true, tied: false });
  });

  it("the line a person said paid a tied deposit is its transfer, and undoing it refuses the pair", () => {
    const answered = after(numbered([goalDeposit, plainLine, plainLine]), (poll, arrives) => {
      const [a, b] = lineIds();
      const deposit = goalRow();
      const listed = classifyDepositsReconciliation().rows.find((r) => r.movement_id === deposit);
      expect([listed?.status, listed?.lines.map((l) => l.movement_id)]).toEqual(["unlinked_for_person", [a, b]]);
      expect(() => confirmDepositLine(deposit, deposit)).toThrow(/not offered/);
      const { transfer_movement_id: transfer } = confirmDepositLine(deposit, b!);
      expect(() => confirmDepositLine(deposit, a!)).toThrow(/not offered/);
      poll();
      // Another line that fits is no reason to judge it again.
      arrives(plainLine, 3);
      expect(transfers().map((t) => t.id)).toEqual([transfer]);
      expect(openDepositLineTies()).toEqual([]);
    });
    expect(answered.waiting).not.toContainEqual(tie);

    after(numbered([goalDeposit, plainLine, plainLine]), (poll, arrives) => {
      const before = lineIds();
      undoConfirmedMirrorPair(confirmDepositLine(goalRow(), before[1]!).transfer_movement_id!, null);
      expect(transfers()).toEqual([]);
      poll();
      // The other line is the only one left that may be it.
      expect(transfers()).toHaveLength(1);
      const [refused] = lineIds();
      // A third line takes that match back, and the refused one is still refused.
      arrives(plainLine, 3);
      arrives(plainLine, 4);
      poll();
      const offered = openDepositLineTies().flatMap((t) => t.lines.map((l) => l.id));
      expect(offered).toHaveLength(3);
      expect(offered).not.toContain(refused);
    });
  });

  it("the transfer of an answer takes the day the mail states and keeps the bank's", () => {
    after(numbered([goalDeposit, { what: "announcement", day: 0, double: false }, plainLine, plainLine]), () => {
      const [tie] = openDepositLineTies();
      const line = tie!.lines[0]!;
      const { transfer_movement_id: transfer } = confirmDepositLine(tie!.movement_id, line.id);
      const day = db.prepare(`SELECT occurred_on FROM movements WHERE id = ?`).pluck().get(transfer) as string;
      expect(day).toBe(transferDayOfLine(line.occurred_on, tie!.mail_day));
      expect(bankPostedOn(transfer!, checkingAccountId())).toBe(line.occurred_on);
      expect(day).not.toBe(line.occurred_on);
    });
  });

  it("a line a person said is not the deposit is never it again", () => {
    after(numbered([goalDeposit, plainLine]), (poll, arrives) => {
      arrives(plainLine, 2);
      const refused = lineIds().map((out_movement_id) => ({ out_movement_id, in_movement_id: goalRow() }));
      expect(refused).toHaveLength(2);
      rejectMirrorPairs(refused);
      poll();
      expect(transfers()).toEqual([]);
      expect(openDepositLineTies()).toEqual([]);
      // Nor do the expenses link them.
      expect(db.prepare(`SELECT COUNT(*) FROM flow_links k JOIN movements m ON m.flow_id = k.counterpart_flow_id WHERE k.kind = 'funded_deposit' AND m.id = ?`).pluck().get(goalRow())).toBe(0);
    });
  });

  it("a line a person linked to a deposit is no candidate for another", () => {
    const left = after(numbered([goalDeposit, plainLine, plainLine]), (poll) => {
      const [a, b] = lineIds();
      const flow = db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).pluck();
      const savings = db.prepare(`SELECT id FROM accounts WHERE id <> ? ORDER BY id LIMIT 1`).pluck().get(checkingAccountId()) as number;
      const elsewhere = insertMovement({ accountId: savings, amount: AMOUNT, currency: "clp", occurredOn: ymd(1), note: "vitest order", evidence: APP_EVIDENCE });
      db.prepare(`INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source) VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`).run(flow.get(a), flow.get(elsewhere), savings, AMOUNT);
      poll();
      expect(lineIds()).toEqual([a]);
      expect(transfers()).toHaveLength(1);
      expect(b).toBeDefined();
      // Taken back, the line may be money again; the deposit keeps the line it found, since no document says otherwise.
      const free = () => mirrorEligibleOutflowsOf(checkingAccountId()).some((l) => l.id === a);
      expect(free()).toBe(false);
      unlinkHandDeposit({ debit_movement_id: a!, deposit_movement_id: elsewhere });
      expect(free()).toBe(true);
      const kept = transfers();
      poll();
      expect(transfers()).toEqual(kept);
    });
    expect(left.waiting).not.toContainEqual(tie);
  });

  it.each([["marked before", true], ["marked after", false]] as const)("a savings deposit someone else paid in is no side of the broker's, nor of its line, %s", (_name, before) => {
    after([], (poll, arrives) => {
      const { savings } = savingsWithdrawal();
      const outside = insertSavingsRow({ accountId: savings, amount: AMOUNT, currency: "clp", occurredOn: "2097-03-31", note: "vitest order" }, "deposit");
      const mark = () => markOutsideDeposits([outside], "parent_gift");
      if (before) mark();
      arrives(plainLine, 1);
      if (!before) {
        // The expenses may have linked the line to it by their pesos: that guess goes before the mark.
        db.prepare(`DELETE FROM flow_links WHERE link_source = 'auto' AND counterpart_flow_id = (SELECT flow_id FROM movements WHERE id = ?)`).run(outside);
        mark();
      }
      arrives(goalDeposit, 0);
      poll();
      expect(transfers()).toHaveLength(1);
      expect(classifyDepositsReconciliation().rows.find((r) => r.movement_id === outside)).toMatchObject({ status: "resolved_outside_deposit", lines: [] });
      expect(db.prepare(`SELECT COUNT(*) FROM flow_links k JOIN movements m ON m.flow_id = k.counterpart_flow_id WHERE m.id = ?`).pluck().get(outside)).toBe(0);
    });
  });

  it.each(["a line", "no line"])("two deposits alike but for their mails hold one mail and one time each, whichever was read first (%s)", (listed) => {
    const early = mailOf({ what: "deposit", shape: "goal", day: 1, double: false }, 1);
    const late = { ...early, occurred_at: `${ymd(1)}T16:09:00.000Z`, message_id: "<vitest-order-again@test>" };
    for (const reads of [[[early], [early, late]], [[late], [late, early]], [[late, early]]]) {
      after([], (poll) => {
        if (listed === "a line") sendLines([plainLine]);
        poll();
        for (const mails of reads) applyBrokerNotifications({ broker: "fintual", notifications: mails });
        const held = db
          .prepare(
            `SELECT c.message_id AS claim, t.message_id AS time FROM broker_deposit_mail_claims c JOIN movements m ON m.id = c.movement_id LEFT JOIN movement_event_times t ON t.movement_id = m.id
             WHERE m.occurred_on LIKE '2097-03-%' ORDER BY 1`
          )
          .all();
        expect(held).toEqual([early, late].map((mail) => ({ claim: mail.message_id, time: mail.message_id })));
      });
    }
  });

  it("two investments of the balance alike but for their mails keep a time each, whichever was read first", () => {
    const early: BrokerNotification = { ...mailOf({ what: "deposit", shape: "goal", day: 1, double: false }, 1), funded_from: "broker_balance" };
    const late = { ...early, occurred_at: `${ymd(1)}T16:09:00.000Z`, message_id: "<vitest-order-again@test>" };
    for (const reads of [[[early], [early, late]], [[late], [late, early]], [[late, early]]]) {
      after([], () => {
        for (const mails of [...reads, [early, late]]) applyBrokerNotifications({ broker: "fintual", notifications: mails });
        const times = db.prepare(`SELECT t.message_id FROM movements m JOIN movement_event_times t ON t.movement_id = m.id WHERE m.occurred_on LIKE '2097-03-%' ORDER BY t.occurred_at`);
        expect(times.pluck().all()).toEqual([early.message_id, late.message_id]);
      });
    }
  });

  const savingsWithdrawal = () => {
    const key = `import:panel|vitest-order-savings`;
    const savings = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) SELECT id, 'Vitest orden ahorro', ?, ? FROM asset_groups WHERE slug = 'cash_eqs__cuenta_ahorro_vivienda'`).run(key, key).lastInsertRowid);
    return { savings, out: insertSavingsRow({ accountId: savings, amount: -AMOUNT, currency: "clp", occurredOn: ymd(1), note: "vitest order" }, "withdrawal") };
  };

  it("a withdrawal a person said was taken in cash is never searched, and the page lists it beside the ties and the term deposits", () => {
    after([], (poll, arrives) => {
      const { savings, out } = savingsWithdrawal();
      poll();
      expect(mirrorEligibleOutflowsOf(savings).map((l) => l.id)).toEqual([out]);
      confirmCashWithdrawal(out, null);
      arrives(goalDeposit, 0);
      arrives({ ...plainLine, credit: true }, 1);
      // Neither the goal's deposit nor the credit of its pesos is its other side.
      expect(mirrorEligibleOutflowsOf(savings)).toEqual([]);
      expect(classifyDepositsReconciliation().redemptions.find((r) => r.movement_id === out)).toMatchObject({ status: "taken_in_cash", offers: [], confirmed: [] });
      expect(classifyDepositsReconciliation().rows.find((r) => r.movement_id === goalRow())?.status).not.toBe("resolved_internal_transfer");
      arrives(plainLine, 2);
      arrives(plainLine, 3);
      arrives({ what: "term_deposit", day: 2 }, 4);

      const page = buildDepositsReconciliationPagePayload("clp");
      const rows = <R>(list: { months: { rows: R[] }[] }[]) => list.flatMap((s) => s.months.flatMap((m) => m.rows));
      expect(rows(page.deposits.sections).find((r) => r.movement_id === goalRow())).toMatchObject({ status: "unlinked_for_person", lines: lineIds().map((movement_id) => ({ movement_id })) });
      expect(rows(page.redemptions.sections).find((r) => r.movement_id === out)).toMatchObject({ taken_in_cash: true, cash_spent: { amount: AMOUNT } });
      expect(cashDepositSearch(out, "clp")).toMatchObject({ from: "2097-02-01" });
      const opening = db.prepare(`SELECT movement_id FROM term_deposit_movements WHERE deposit_number = ? AND part = 'principal'`).pluck().get(TERM_DEPOSIT_NUMBER);
      expect(rows([page.own_transfers]).map((r) => r.movement_id)).toContain(opening);
      expect(db.prepare(`SELECT state FROM flow_withdrawal_answers w JOIN movements m ON m.flow_id = w.flow_id WHERE m.id = ?`).pluck().get(out)).toBe("stands");
    });
  });

  it.each(["return", "cash"] as const)("a credit a person said is another withdrawal's (%s) is no retiro's", (answer) => {
    after(numbered([{ ...plainLine, credit: true }]), (_poll, arrives) => {
      const credit = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ? AND occurred_on = ?`).pluck().get(checkingAccountId(), AMOUNT, ymd(1)) as number;
      const { out } = savingsWithdrawal();
      const flow = db.prepare(`SELECT flow_id FROM movements WHERE id = ?`).pluck();
      if (answer === "cash") db.prepare(`INSERT INTO flow_cash_withdrawals (flow_id) VALUES (?)`).run(flow.get(out));
      db.prepare(`INSERT INTO flow_links (flow_id, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, link_source) VALUES (?, 'funded_deposit', ?, ?, ?, 0, 'manual')`).run(flow.get(out), flow.get(credit), checkingAccountId(), AMOUNT);
      const answers = handReturnLinks();
      arrives({ what: "retiro", goal: 0, day: 1, double: false }, 5);
      expect(handReturnLinks()).toEqual(answers);
      expect(db.prepare(`SELECT account_id FROM movements WHERE id = ?`).pluck().get(credit)).toBe(checkingAccountId());
    });
  });
});
