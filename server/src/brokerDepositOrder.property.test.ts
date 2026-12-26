/**
 * The ledger that deposits to a broker and the bank's lines leave may not depend on the order their
 * documents arrive in: every order of a small generated set ends with the same links. Each example runs in
 * a transaction that is rolled back, on days of 2097 no fixture uses.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId, importCheckingCartola } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { rolledBack } from "./ingestReceiver.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";

const GOALS = ["Vitest Orden Uno", "Vitest Orden Dos"] as const;
const NUMBER = "9900990077";
const AMOUNT = 1_234_500;
const NOW = "2097-04-02T15:00:00.000Z";

/** `racional`: into that broker's peso cash; the others are Fintual's. */
type DepositShape = "balance" | "goal" | "split" | "racional";
type Deposit = { what: "deposit"; shape: DepositShape; day: number; double: boolean };
type Line = { what: "line"; day: number; double: boolean; named: boolean; credit?: boolean };
/** A retiro paid from one of the goals, and a bank credit (`Line` with `credit`). */
type Retiro = { what: "retiro"; goal: 0 | 1; day: number; double: boolean };
/** The month's cartola: every line of the example at once, listed one by one before it or not. */
type Cartola = { what: "cartola" };
type Doc = Deposit | Retiro | Line | Cartola;

const ymd = (day: number) => `2097-03-${String(10 + day).padStart(2, "0")}`;
const pesos = (d: { double: boolean }) => (d.double ? 2 : 1) * AMOUNT;

function mailOf(d: Deposit | Retiro, n: number): BrokerNotification {
  if (d.what === "retiro") {
    return fintualRetiroPaid({ goal: GOALS[d.goal]!, amount_clp: pesos(d), units: `${20 * (n + 1)}.3457`, at: `${ymd(d.day)}T16:0${n}:00.000Z`, destination_account: NUMBER, message_id: `<vitest-order-${n}@test>` });
  }
  const base = { occurred_at: `${ymd(d.day)}T16:0${n}:00.000Z`, message_id: `<vitest-order-${n}@test>`, amount: pesos(d), currency: "clp" as const };
  if (d.shape === "balance" || d.shape === "racional") return brokerNotification({ kind: "deposit", subject: "Tu depósito está listo para invertir", ...base });
  const parts = d.shape === "goal" ? [pesos(d)] : [pesos(d) / 5, (pesos(d) * 4) / 5];
  return brokerNotification({
    kind: "goal_investment", subject: "Invertimos tu depósito", ...base, funded_from: "deposit", executed_on: ymd(d.day),
    allocations: parts.map((amount, i) => ({ goal_name: GOALS[i]!, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount, units: `${10 * (n + 1) + i}.3457` })),
  });
}

const printed = (l: Line) => ({ occurred_on: ymd(l.day), amount_clp: l.credit ? pesos(l) : -pesos(l), description: l.named ? "Transf a Fintual Adm" : "Transf. Internet a otro Bancos", document_no: "" });

function sendLines(lines: readonly Line[]): void {
  importCheckingPartialMovements(checkingAccountId(), lines.map(printed), { fetchedAt: new Date(NOW) });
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

/** Every movement of the month on checking and on the broker's accounts, without its id. */
const ledger = () =>
  db
    .prepare(
      `SELECT occurred_on AS day, amount_minor AS pesos, account_id AS alone, from_account_id AS f, to_account_id AS t, units_delta AS units, flow_kind AS kind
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

/** The ledger and what waits for a person after the documents arrive one by one, each followed by the poll that sends every mail read so far. */
function after(docs: readonly { doc: Doc; n: number }[]) {
  return rolledBack(() => {
    GOALS.forEach((name, i) =>
      declareFintualGoal({ goalId: `99008810${i}`, name, fundName: "Vitest Fund", publicSerie: 990188 + i, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false })
    );
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
    const mails: Record<"fintual" | "racional", BrokerNotification[]> = { fintual: [], racional: [] };
    const lines: Line[] = [];
    const poll = () => {
      if (lines.length > 0) sendLines(lines);
      settleAutomaticMirrorPairs();
      for (const broker of ["fintual", "racional"] as const) if (mails[broker].length > 0) applyBrokerNotifications({ broker, notifications: mails[broker] });
      settleAutomaticMirrorPairs();
    };
    for (const { doc, n } of docs) {
      if (doc.what === "deposit" || doc.what === "retiro") mails[doc.what === "deposit" && doc.shape === "racional" ? "racional" : "fintual"].push(mailOf(doc, n));
      else if (doc.what === "line") lines.push(doc);
      else sendCartola(docs.flatMap(({ doc: d }) => (d.what === "line" ? [d] : [])));
      poll();
    }
    poll();
    const left = { ledger: ledger(), waiting: waiting() };
    poll();
    expect({ ledger: ledger(), waiting: waiting() }, "a poll with nothing new").toEqual(left);
    return left;
  });
}

function orders<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

function expectOneLedger(docs: readonly Doc[]) {
  const numbered = docs.map((doc, n) => ({ doc, n }));
  const [first, ...others] = orders(numbered);
  const wanted = after(first!);
  for (const o of others) expect(after(o), o.map(({ n }) => n).join(" ")).toEqual(wanted);
  return wanted;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
});

const deposit = fc.record({ what: fc.constant("deposit" as const), shape: fc.constantFrom<DepositShape>("balance", "goal", "split"), day: fc.integer({ min: 0, max: 4 }), double: fc.boolean() });
const line = fc.record({ what: fc.constant("line" as const), day: fc.integer({ min: 0, max: 5 }), double: fc.boolean(), named: fc.boolean() });

describe("deposits to a broker and the bank's lines", () => {
  it.each<{ name: string; docs: Doc[] }>([
    { name: "one deposit, one line", docs: [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }] },
    { name: "one deposit over two goals, one line", docs: [{ what: "deposit", shape: "split", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }] },
    { name: "two deposits, two lines", docs: [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "deposit", shape: "goal", day: 3, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 3, double: false, named: false }] },
  ])("leave one ledger in every order: $name", ({ docs }) => {
    expectOneLedger(docs);
  });

  it("a tie waits for a person until a line of its own settles it", () => {
    const tied: Doc[] = [{ what: "deposit", shape: "goal", day: 1, double: false }, { what: "line", day: 1, double: false, named: false }, { what: "line", day: 1, double: false, named: false }];
    const tie = expect.objectContaining({ family: "deposit-line-tie:" });
    expect(expectOneLedger(tied).waiting).toContainEqual(tie);
    expect(expectOneLedger([...tied, { what: "line", day: 1, double: false, named: true }]).waiting).not.toContainEqual(tie);
  });

  it("leave one ledger in every order", () => {
    fc.assert(
      fc.property(fc.array(deposit, { minLength: 1, maxLength: 2 }), fc.array(line, { minLength: 1, maxLength: 2 }), fc.boolean(), (deposits, lines, cartola) => {
        expectOneLedger([...deposits, ...lines, ...(cartola ? [{ what: "cartola" as const }] : [])]);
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
