/**
 * The ledger that deposits to a broker and the bank's lines leave may not depend on the order their
 * documents arrive in: every order of a small generated set ends with the same links. Each example runs in
 * a transaction that is rolled back, on days of 2097 no fixture uses.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification, TransferNotice } from "nw-tracker-contracts";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { applyBankTransferNotices, settleBankTransferNotices } from "./bankTransferNotices.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { checkingAccountId, importCheckingCartola } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { rolledBack } from "./ingestReceiver.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { checkingGastosMovementPurchaseKey } from "./flowsCheckingGastos.js";
import { putFlowCategory } from "./flows/flowCategories.js";
import type { ParsedDepositMatchSegment } from "./ccExpenseDepositMatchNotes.js";
import { syncExpenseDepositLinksFromGastosLines } from "./expenseDepositLinks.js";
import { promoteSingleLegToTransfer } from "./movementWrites.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";

const GOALS = ["Vitest Orden Uno", "Vitest Orden Dos"] as const;
const NUMBER = "9900990077";
const AMOUNT = 1_234_500;
const NOW = "2097-04-02T15:00:00.000Z";

/** `racional`: into that broker's peso cash; the others are Fintual's. */
type DepositShape = "balance" | "goal" | "split" | "racional";
type Deposit = { what: "deposit"; shape: DepositShape; day: number; double: boolean };
type Line = { what: "line"; day: number; double: boolean; named: boolean; credit?: boolean; /** Of a second checking account. */ other?: boolean };
/** The mail that announces a goal's deposit, before the investment's own. */
type Announcement = { what: "announcement"; day: number; double: boolean };
/** A retiro paid from one of the goals, and a bank credit (`Line` with `credit`). */
type Retiro = { what: "retiro"; goal: 0 | 1; day: number; double: boolean };
/** The month's cartola: every line of the example at once, listed one by one before it or not. */
type Cartola = { what: "cartola" };
/** The bank's mails of two of the lines' transfers: one names the broker, the other somebody else. */
type Notices = { what: "notices"; broker_day: number; other_day: number };
type Doc = Announcement | Deposit | Retiro | Line | Cartola | Notices;

const ymd = (day: number) => `2097-03-${String(10 + day).padStart(2, "0")}`;
const pesos = (d: { double: boolean }) => (d.double ? 2 : 1) * AMOUNT;

function mailOf(d: Deposit | Retiro | Announcement, n: number): BrokerNotification {
  if (d.what === "retiro") {
    return fintualRetiroPaid({ goal: GOALS[d.goal]!, amount_clp: pesos(d), units: `${20 * (n + 1)}.3457`, at: `${ymd(d.day)}T16:0${n}:00.000Z`, destination_account: NUMBER, message_id: `<vitest-order-${n}@test>` });
  }
  const base = { occurred_at: `${ymd(d.day)}T16:0${n}:00.000Z`, message_id: `<vitest-order-${n}@test>`, amount: pesos(d), currency: "clp" as const };
  if (d.what === "announcement") return brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", ...base, goal_name: null });
  if (d.shape === "balance" || d.shape === "racional") return brokerNotification({ kind: "deposit", subject: "Tu depósito está listo para invertir", ...base });
  const parts = d.shape === "goal" ? [pesos(d)] : [pesos(d) / 5, (pesos(d) * 4) / 5];
  return brokerNotification({
    kind: "goal_investment", subject: "Invertimos tu depósito", ...base, funded_from: "deposit", executed_on: ymd(d.day),
    allocations: parts.map((amount, i) => ({ goal_name: GOALS[i]!, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount, units: `${10 * (n + 1) + i}.3457` })),
  });
}

const printed = (l: Line) => ({ occurred_on: ymd(l.day), amount_clp: l.credit ? pesos(l) : -pesos(l), description: l.named ? "Transf a Fintual Adm" : "Transf. Internet a otro Bancos", document_no: "" });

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
    movements: [...lines].sort((a, b) => a.day - b.day).map((l) => ({ ...printed(l), branch: "Agustinas" })),
    skipped: [],
    notes: [],
  });
}

function sendNotices(d: Notices): void {
  const broker = db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = 'fintual' AND kind = 'rut'`).pluck().get() as string;
  const party = (rut: string | null, number: string) => ({ name: "Ana Rojas", rut, bank: null, account_type: null, account_number: number, email: null });
  const notice = (day: number, rut: string, number: string): TransferNotice => ({
    message_id: `<vitest-order-notice-${number}@test>`, sent_at_chile: `${ymd(day)} 11:02`, subject: "Transferencia", kind: "outgoing", date: ymd(day),
    amount: AMOUNT, from: party(null, NUMBER), to: party(rut, number), comment: null, scheduled: false,
  });
  applyBankTransferNotices({ issuer: "santander", notices: [notice(d.broker_day, broker, "555001"), notice(d.other_day, "222222230", "555002")] });
}

/** Every movement of the month on checking and on the broker's accounts, without its id. */
const ledger = () =>
  db
    .prepare(
      `SELECT occurred_on AS day, amount_minor AS pesos, account_id AS alone, from_account_id AS f, to_account_id AS t, units_delta AS units, flow_kind AS kind,
              (SELECT f.kind FROM flows f WHERE f.id = movements.flow_id) AS flow
       FROM movements WHERE occurred_on LIKE '2097-03-%' AND COALESCE(note, '') NOT LIKE 'import:cartola|anchor|%' AND COALESCE(flow_kind, '') NOT IN ('opening_balance', 'history_gap')
       ORDER BY 1, 2, 3, 4, 5, 6, 7`
    )
    .all();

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
 * sends every mail read so far. `then`: what a person does after, followed by one more poll.
 */
function after(docs: readonly { doc: Doc; n: number }[], then?: () => void) {
  return rolledBack(() => {
    GOALS.forEach((name, i) =>
      declareFintualGoal({ goalId: `99008810${i}`, name, fundName: "Vitest Fund", publicSerie: 990188 + i, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false })
    );
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
    // Whose the accounts are: without it no mail says that a transfer went to somebody else.
    db.prepare(`DELETE FROM owner_identity WHERE kind = 'rut'`).run();
    db.prepare(`INSERT INTO owner_identity (kind, value) VALUES ('rut', '11111112k')`).run();
    clearAggregationCache();
    const mails: Record<"fintual" | "racional", BrokerNotification[]> = { fintual: [], racional: [] };
    const lines: Line[] = [];
    // Reading the expenses files a mark on every plain transfer line that names nobody.
    const readExpenses = () => {
      const checking = checkingAccountId();
      const plain = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor < 0 AND occurred_on LIKE '2097-03-%'`).pluck().all(checking) as number[];
      for (const id of plain) putFlowCategory(checking, checkingGastosMovementPurchaseKey(id, "gastos"), null, "keep");
    };
    const poll = () => {
      if (lines.length > 0) sendLines(lines);
      readExpenses();
      settleBankTransferNotices();
      settleAutomaticMirrorPairs();
      for (const broker of ["fintual", "racional"] as const) if (mails[broker].length > 0) applyBrokerNotifications({ broker, notifications: mails[broker] });
      settleAutomaticMirrorPairs();
    };
    for (const { doc, n } of docs) {
      if (doc.what === "deposit" || doc.what === "retiro" || doc.what === "announcement") mails[doc.what === "deposit" && doc.shape === "racional" ? "racional" : "fintual"].push(mailOf(doc, n));
      else if (doc.what === "line") lines.push(doc);
      else if (doc.what === "notices") sendNotices(doc);
      else sendCartola(docs.flatMap(({ doc: d }) => (d.what === "line" && !d.other ? [d] : [])));
      poll();
    }
    poll();
    if (then != null) {
      then();
      poll();
    }
    const left = { ledger: ledger(), waiting: waiting() };
    poll();
    expect({ ledger: ledger(), waiting: waiting() }, "a poll with nothing new").toEqual(left);
    return left;
  });
}

function orders<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

function expectOneLedger(docs: readonly Doc[], happens: (order: readonly number[]) => boolean = () => true) {
  const numbered = docs.map((doc, n) => ({ doc, n }));
  const [first, ...others] = orders(numbered);
  const wanted = after(first!);
  for (const o of others) if (happens(o.map(({ n }) => n))) expect(after(o), o.map(({ n }) => n).join(" ")).toEqual(wanted);
  return wanted;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  clearAggregationCache();
});

const deposit = fc.record({ what: fc.constant("deposit" as const), shape: fc.constantFrom<DepositShape>("balance", "goal", "split"), day: fc.integer({ min: 0, max: 4 }), double: fc.boolean() });
const line = fc.record({ what: fc.constant("line" as const), day: fc.integer({ min: 0, max: 5 }), double: fc.boolean(), named: fc.boolean(), other: fc.boolean() });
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
  });

  it("a tie waits for a person until a line of its own settles it", () => {
    const tied: Doc[] = [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false }];
    const tie = expect.objectContaining({ family: "deposit-line-tie:" });
    expect(expectOneLedger(tied).waiting).toContainEqual(tie);
    expect(expectOneLedger([...tied, { what: "line", day: 1, double: false, named: true }]).waiting).not.toContainEqual(tie);
  });

  it("a tie ends when the bank's mail names the broker on one of its lines, whichever came first", () => {
    const left = expectOneLedger([
      { what: "deposit", shape: "goal", day: 4, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 2, double: false, named: false },
      { what: "cartola" }, { what: "notices", broker_day: 2, other_day: 1 },
      // The bank lists the earlier line first: a mail read with only the later one on file would date that one.
    ], (order) => order.indexOf(1) < order.indexOf(2));
    expect(left.ledger).toHaveLength(2);
    expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  });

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
      expect(promoteSingleLegToTransfer(line!, { fromAccountId: checking, toAccountId: savings, note: "vitest order", unitsDelta: null, occurredOn: null })).toBe(true);
    });
    expect(left.ledger).toHaveLength(2);
    expect(left.waiting).not.toContainEqual(expect.objectContaining({ family: "deposit-line-tie:" }));
  });

  it.each<DepositShape>(["goal", "split"])("a %s deposit written before its claim was kept finds its line on the next send", (shape) => {
    const deposit = { doc: { what: "deposit" as const, shape, day: 1, double: false }, n: 0 };
    const line: Line = { what: "line", day: 1, double: false, named: false };
    const found = after([deposit], () => {
      db.prepare(`DELETE FROM broker_deposit_mail_claims WHERE message_id = '<vitest-order-0@test>'`).run();
      sendLines([line]);
    });
    expect(found).toEqual(after([deposit, { doc: line, n: 1 }]));
  });

  it("leave one ledger in every order", () => {
    fc.assert(
      fc.property(fc.array(deposit, { minLength: 1, maxLength: 2 }), fc.array(line, { minLength: 1, maxLength: 2 }), fc.constantFrom("none", "cartola", "announcement"), announcement, (deposits, lines, extra, announced) => {
        expectOneLedger([...deposits, ...lines, ...(extra === "cartola" ? [{ what: "cartola" as const }] : extra === "announcement" ? [announced] : [])]);
      }),
      { numRuns: 15 }
    );
  }, 240_000);

  // Two brokers' mails never share a line here: each broker's send is judged on its own.
  it("leave one ledger in every order, for the other broker", () => {
    const racional = deposit.map((d): Deposit => ({ ...d, shape: "racional" }));
    fc.assert(
      fc.property(fc.array(racional, { minLength: 1, maxLength: 2 }), fc.array(line, { minLength: 1, maxLength: 2 }), (deposits, lines) => {
        expectOneLedger([...deposits, ...lines]);
      }),
      { numRuns: 15 }
    );
  }, 240_000);

  // By the daily listing: with a cartola on file first, a retiro none of its credits is, is never written.
  it("leave one ledger in every order of retiros and credits", () => {
    const retiro = fc.record({ what: fc.constant("retiro" as const), goal: fc.constantFrom<0 | 1>(0, 1), day: fc.integer({ min: 0, max: 4 }), double: fc.constant(false) });
    const credit = line.map((l): Line => ({ ...l, double: false, credit: true }));
    fc.assert(
      fc.property(fc.array(retiro, { minLength: 1, maxLength: 2 }), fc.array(credit, { minLength: 1, maxLength: 2 }), (retiros, credits) => {
        expectOneLedger([...retiros, ...credits]);
      }),
      { numRuns: 15 }
    );
  }, 240_000);
});
