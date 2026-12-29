/**
 * A broker's money against the bank lines that may be it (`brokerBankLines.ts`), through the imports and
 * in both arrival orders: the ledger a mail and a bank document leave must not depend on which came
 * first. Each case runs in a transaction that is rolled back, on days of 2097 no fixture uses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { printedCounterpart } from "./bankCounterpart.js";
import { brokerCashAccountIdIn } from "./brokerAdapter.js";
import { openAppMessageKeys } from "./appMessages.js";
import { recordBankListingRead } from "./bankDataCoverage.js";
import { brokerPrintedIn } from "./brokerBankLines.js";
import { openMailTransfers } from "./brokerMailTransfers.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import type { BrokerSlug } from "./brokerSlug.js";
import { checkingAccountId, importCheckingCartola } from "./checkingCartolaImport.js";
import { importCheckingPartialMovements } from "./checkingPartialMovementsImport.js";
import { supersedeImportedCheckingRowsForTransfer } from "./checkingTransferLegReconcile.js";
import { db } from "./db.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { flowArrival, maxFirstSeenSeq, movementArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { rolledBack } from "./ingestReceiver.js";
import { BANK_POSTED_ON_SQL, BANK_POSTING_JOIN_SQL } from "./movementBankPostings.js";
import { cartolaCashAccountIdOptional } from "./movementBalanceCashAccounts.js";
import { deleteMovements, insertMovement, promoteSingleLegToTransfer } from "./movementWrites.js";
import { convertMirrorPairs } from "./movementMirrorConvert.js";
import { reportUnlistedDeposits } from "./retiroUnlistedCondition.js";
import { runBankRowCounterparts500 } from "./migrationHooks/bankRowCounterparts500.js";
import { brokerNotification, fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const GOAL = "Vitest Linea Corredora";
const NUMBER = "9900990088";
const AMOUNT = 1_234_567;
/** A RUT of nobody, its verifier holding. */
const SOMEONE = "0111111111";

/** The broker's own RUT as the bank pads it. */
const rutOf = (broker: BrokerSlug): string =>
  (db.prepare(`SELECT value FROM broker_bank_identities WHERE broker = ? AND kind = 'rut'`).get(broker) as { value: string }).value.padStart(10, "0");

type Line = { day: string; description: string; amount: number };
type Order = "mail first" | "bank first";
const ORDERS: readonly Order[] = ["mail first", "bank first"];

const byCartola = (lines: Line[]) => {
  const checking = checkingAccountId();
  importCheckingCartola(checking, {
    source_file: "vitest-broker-lines.xlsx",
    period_month: "2097-03",
    period_from: "2097-03-01",
    period_to: "2097-03-31",
    saldo_inicial_clp: 10_000_000,
    saldo_final_clp: 10_000_000 + lines.reduce((s, l) => s + l.amount, 0),
    movements: lines.map((l) => ({ occurred_on: l.day, amount_clp: l.amount, branch: "Principal", description: l.description, document_no: "" })),
    skipped: [],
    notes: [],
  });
};
const byListing = (lines: Line[]) => {
  importCheckingPartialMovements(
    checkingAccountId(),
    lines.map((l) => ({ occurred_on: l.day, amount_clp: l.amount, description: l.description, document_no: "" })),
    { fetchedAt: new Date("2097-04-02T15:00:00.000Z") }
  );
};
const BANK = { cartola: byCartola, "daily listing": byListing };

/** What the month's rows of checking are, by the bank's day: a transfer names its other end. */
const ledger = () => {
  const checking = checkingAccountId();
  return db
    .prepare(
      `SELECT ${BANK_POSTED_ON_SQL} AS bank_day, m.occurred_on AS day, m.amount_minor AS amount, COALESCE(m.from_account_id, 0) AS f, COALESCE(m.to_account_id, 0) AS t, m.units_delta AS units
       FROM movements m ${BANK_POSTING_JOIN_SQL}
       WHERE (m.account_id = ? OR m.from_account_id = ? OR m.to_account_id = ?) AND m.occurred_on LIKE '2097-03-%' AND COALESCE(m.note, '') NOT LIKE 'import:cartola|anchor|%'
       ORDER BY 1, 4, 5`
    )
    .all(checking, checking, checking, checking) as { bank_day: string; day: string; amount: number; f: number; t: number; units: number | null }[];
};

const fintualGoal = (): number => {
  const goal = goalBoughtLongAgo(declareFintualGoal({ goalId: "990088001", name: GOAL, fundName: "Vitest Fund", publicSerie: 990088, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId);
  db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
  db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
  return goal;
};
const retiro = (day: string) =>
  fintualRetiroPaid({ goal: GOAL, amount_clp: AMOUNT, units: "92.3457", at: `${day}T16:00:00.000Z`, destination_account: NUMBER, message_id: `<vitest-lines-retiro-${day}@test>` });
const deposit = (day: string, n = 1) =>
  brokerNotification({ kind: "deposit", subject: "Tu depósito está listo para invertir", occurred_at: `${day}T16:0${n}:00.000Z`, message_id: `<vitest-lines-deposit-${day}-${n}@test>`, amount: AMOUNT, currency: "clp" });
/** A deposit announced on `day` and invested in the goal on `invested`. */
const goalDeposit = (day: string, invested: string) => [
  brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", occurred_at: `${day}T15:00:00.000Z`, message_id: `<vitest-lines-told-${day}@test>`, amount: AMOUNT, currency: "clp", goal_name: GOAL }),
  brokerNotification({
    kind: "goal_investment", subject: "Invertimos tu depósito", occurred_at: `${invested}T22:30:00.000Z`, message_id: `<vitest-lines-goal-${invested}@test>`,
    amount: AMOUNT, currency: "clp", funded_from: "deposit", executed_on: invested,
    allocations: [{ goal_name: GOAL, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount: AMOUNT, units: "92.3457" }],
  }),
];

/** The ledger one order leaves, and the state of the mails. */
function run(order: Order, broker: BrokerSlug, mails: BrokerNotification[], bank: () => void) {
  return rolledBack(() => {
    const goal = fintualGoal();
    const send = () => applyBrokerNotifications({ broker, notifications: mails });
    const first = order === "mail first" ? (send(), bank(), null) : (bank(), send());
    const rows = ledger();
    // The mails sent again book nothing, whatever came first, and neither do the lines listed again.
    const again = send();
    expect(again.written).toBe(0);
    bank();
    expect(ledger()).toEqual(rows);
    return { rows: rows.map((r) => ({ ...r, f: r.f === goal ? "goal" : r.f, t: r.t === goal ? "goal" : r.t })), planned: (first ?? again).planned, waiting: openMailTransfers(checkingAccountId()).length };
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2097-04-02T15:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each(Object.entries(BANK))("a broker's mail and two bank lines that fit it, listed by a %s", (name, importLines) => {
  it("books a retiro on the credit that prints Fintual's RUT, in both orders", () => {
    const lines = (): Line[] => [
      { day: "2097-03-13", description: `${SOMEONE} Transf. Otra Empresa`, amount: AMOUNT },
      { day: "2097-03-12", description: `${rutOf("fintual")} Transf.`, amount: AMOUNT },
    ];
    const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, "fintual", [retiro("2097-03-12")], () => importLines(lines())));
    expect(bankFirst!.rows).toEqual(mailFirst!.rows);
    expect(bankFirst!.rows.map((r) => [r.bank_day, r.f])).toEqual([["2097-03-12", "goal"], ["2097-03-13", 0]]);
  });

  it("books a deposit on the debit that names the broker, in both orders, whichever is printed first", () => {
    for (const swap of [false, true]) {
      const lines = (): Line[] => {
        const two = [
          { day: "2097-03-12", description: "Traspaso a Cuenta de Otro Banco", amount: -AMOUNT },
          { day: "2097-03-12", description: "Transf a RACIONAL APP", amount: -AMOUNT },
        ];
        return swap ? two.reverse() : two;
      };
      const ends = ORDERS.map((o) =>
        rolledBack(() => {
          const send = () => applyBrokerNotifications({ broker: "racional", notifications: [deposit("2097-03-12")] });
          if (o === "mail first") send();
          importLines(lines());
          if (o === "bank first") send();
          // The plain line left is the one that names nobody.
          const plain = db
            .prepare(`SELECT e.stated_description AS d FROM movements m JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id WHERE m.account_id = ? AND m.occurred_on = '2097-03-12'`)
            .all(checkingAccountId());
          return { plain, rows: ledger() };
        })
      );
      expect(ends[1]).toEqual(ends[0]);
      expect(ends[0]!.plain).toEqual([{ d: "Traspaso a Cuenta de Otro Banco" }]);
      expect(ends[0]!.rows.filter((r) => r.t !== 0)).toHaveLength(1);
    }
  });

  it("leaves the mail for a person when no line, or more than one, prints the broker", () => {
    const nobody = (day: string): Line => ({ day, description: `${SOMEONE} Transf. Otra Empresa`, amount: AMOUNT });
    const named = (day: string): Line => ({ day, description: `${rutOf("fintual")} Transf.`, amount: AMOUNT });
    for (const line of [nobody, named]) {
      const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, "fintual", [retiro("2097-03-12")], () => importLines([line("2097-03-12"), line("2097-03-13")])));
      expect(mailFirst).toEqual(bankFirst);
      expect(bankFirst!.planned.map((p) => p.state)).toEqual(["manual"]);
      expect(bankFirst!.rows.map((r) => r.f)).toEqual([0, 0]);
      expect(bankFirst!.waiting).toBe(0);
    }
  });

  it("leaves a deposit for a person when two debits fit it and neither names the broker, in both orders", () => {
    const lines = ["2097-03-12", "2097-03-13"].map((day): Line => ({ day, description: "Transf. Internet a otro Bancos", amount: -AMOUNT }));
    const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, "racional", [deposit("2097-03-12")], () => importLines(lines)));
    expect(mailFirst).toEqual(bankFirst);
    expect(bankFirst!.planned.map((p) => [p.state, p.code])).toEqual([["manual", "checking_line_ambiguous"]]);
    expect(bankFirst!.rows.map((r) => r.t)).toEqual([0, 0]);
  });

  it("books as many retiros as there are credits that fit them, and leaves one more than the credits waiting for its own", () => {
    const credits = (...days: string[]) => days.map((day): Line => ({ day, description: "Transf. recibida", amount: AMOUNT }));
    const mails = [retiro("2097-03-12"), retiro("2097-03-13")];
    const both = ORDERS.map((o) => run(o, "fintual", mails, () => importLines(credits("2097-03-12", "2097-03-13"))));
    expect(both[0]!.rows).toEqual(both[1]!.rows);
    expect(both[1]!.rows.map((r) => r.f)).toEqual(["goal", "goal"]);
    const short = ORDERS.map((o) => run(o, "fintual", mails, () => importLines(credits("2097-03-13"))));
    if (name === "cartola") {
      // It answers for every day the credit may have: a retiro already written stands until its overdue condition, one not written is a person's.
      expect(short.map((e) => [e.waiting, e.rows.length])).toEqual([[1, 2], [0, 1]]);
      return;
    }
    expect(short[0]!.rows).toEqual(short[1]!.rows);
    // The nearer mail has the credit; the other's transfer stands from its mail alone, unlisted.
    expect(short[1]!.rows.map((r) => [r.bank_day, r.f])).toEqual([["2097-03-12", "goal"], ["2097-03-13", "goal"]]);
    expect(short.map((e) => e.waiting)).toEqual([1, 1]);
  });

  it("reaches the same days from the bank's side as from the mail's, and takes the same day", () => {
    // Three days after the mail's (a retiro) and three before it (a deposit): beyond the posting window of one bank day.
    const late = ORDERS.map((o) => run(o, "fintual", [retiro("2097-03-12")], () => importLines([{ day: "2097-03-15", description: "Transf. recibida", amount: AMOUNT }])));
    expect(late[0]!.rows).toEqual(late[1]!.rows);
    expect(late[1]!.rows.map((r) => [r.day, r.f])).toEqual([["2097-03-15", "goal"]]);
    const early = ORDERS.map((o) => run(o, "racional", [deposit("2097-03-15")], () => importLines([{ day: "2097-03-12", description: "Transf. enviada", amount: -AMOUNT }])));
    expect(early[0]!.rows).toEqual(early[1]!.rows);
    expect(early[1]!.rows.map((r) => [r.day, r.t !== 0])).toEqual([["2097-03-12", true]]);
    // Every day around each window, its edges included.
    for (const [broker, mail, sign] of [["racional", deposit("2097-03-20"), -1], ["fintual", retiro("2097-03-20"), 1]] as const) {
      const booked = Array.from({ length: 16 }, (_, i) => `2097-03-${13 + i}`).filter((day) => {
        const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, broker, [mail], () => byListing([{ day, description: "Transf. Internet a otro Bancos", amount: sign * AMOUNT }])));
        expect(mailFirst!.rows, `${broker} ${day}`).toEqual(bankFirst!.rows);
        return bankFirst!.rows.length === 1;
      });
      expect([booked[0], booked.includes("2097-03-28")], broker).toEqual([broker === "racional" ? "2097-03-15" : "2097-03-20", false]);
    }
  });

  it("ends the pending mail once the person enters its deposit and pairs it with a line", () => {
    for (const order of ORDERS) {
      rolledBack(() => {
        const send = () => applyBrokerNotifications({ broker: "racional", notifications: [deposit("2097-03-12")] });
        const bank = () => importLines(["2097-03-12", "2097-03-13"].map((day) => ({ day, description: "Transf. Internet a otro Bancos", amount: -AMOUNT })));
        if (order === "mail first") send();
        bank();
        expect(send().planned.map((p) => p.state)).toEqual(["manual"]);
        const arrival = insertMovement({ accountId: brokerCashAccountIdIn("racional", "clp"), amount: AMOUNT, currency: "clp", occurredOn: "2097-03-12", evidence: APP_EVIDENCE });
        const debit = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = '2097-03-12' AND amount_minor = ?`).get(checkingAccountId(), -AMOUNT) as { id: number };
        expect(convertMirrorPairs([{ out_movement_id: debit.id, in_movement_id: arrival }]).refused).toEqual([]);
        expect(send()).toMatchObject({ written: 0, planned: [{ state: "duplicate" }] });
        expect(ledger().filter((r) => r.t !== 0)).toHaveLength(1);
      });
    }
  });

  it("keeps a mail-written transfer a person filed something on, for the overdue check to name", () => {
    rolledBack(() => {
      applyBrokerNotifications({ broker: "racional", notifications: [deposit("2097-03-12")] });
      const [open] = openMailTransfers(checkingAccountId());
      db.prepare(`INSERT INTO flow_notes (flow_id, account_id, notes) SELECT flow_id, from_account_id, 'vitest' FROM movements WHERE id = ?`).run(open!.id);
      importLines(["2097-03-12", "2097-03-13"].map((day) => ({ day, description: "Transf. Internet a otro Bancos", amount: -AMOUNT })));
      expect(openMailTransfers(checkingAccountId()).map((t) => t.id)).toEqual([open!.id]);
      for (const day of ["2097-03-12", "2097-03-20"]) recordBankListingRead(checkingAccountId(), day, ["2097-03-01"]);
      expect(reportUnlistedDeposits("2097-04-02")).toHaveLength(1);
      expect(openAppMessageKeys("deposit-unlisted:")).toEqual([`deposit-unlisted:${open!.id}`]);
    });
  });

  it("books two deposits on two debits of which one names the broker, in both orders", () => {
    const lines = (): Line[] => [
      { day: "2097-03-12", description: "Transf. Internet a otro Bancos", amount: -AMOUNT },
      { day: "2097-03-13", description: `${rutOf("racional")} Transf a Racional App`, amount: -AMOUNT },
    ];
    const [mailFirst, bankFirst] = ORDERS.map((o) =>
      run(o, "racional", [deposit("2097-03-12"), deposit("2097-03-13")], () => importLines(lines()))
    );
    expect(bankFirst!.rows).toEqual(mailFirst!.rows);
    expect(bankFirst!.rows.every((r) => r.t !== 0)).toBe(true);
  });
});

describe("money on file under a mail's transfer that is taken back", () => {
  const sendTo = (broker: BrokerSlug, ...notifications: BrokerNotification[]) => applyBrokerNotifications({ broker, notifications });
  const send = (...notifications: BrokerNotification[]) => sendTo("racional", ...notifications);
  const arrivals = (): FlowArrival[] =>
    (db.prepare(`SELECT flow_id FROM movements WHERE ? IN (account_id, from_account_id, to_account_id) AND occurred_on LIKE '2097-03-%' AND amount_minor IN (?, ?) ORDER BY id`).pluck().all(checkingAccountId(), AMOUNT, -AMOUNT) as number[]).map((id) => flowArrival(id));
  const transfers = () => ledger().filter((r) => r.t !== 0 && r.f !== 0);
  const silent = (day: string): Line => ({ day, description: "Transf. Internet a otro Bancos", amount: -AMOUNT });

  it.each(Object.entries(BANK))("the line it had is written again in its place, by a %s, and only the new line is new", (_name, bank) =>
    rolledBack(() => {
      fintualGoal();
      const named: Line = { day: "2097-03-12", description: `${rutOf("racional")} Transf a Racional App`, amount: -AMOUNT };
      send(deposit("2097-03-12"));
      byListing([silent("2097-03-12")]);
      expect(transfers()).toHaveLength(1);
      const [arrived] = arrivals();
      bank([silent("2097-03-12"), named]);
      send(deposit("2097-03-12"));
      expect(db.prepare(`SELECT description FROM broker_transfer_lines WHERE stored_day LIKE '2097-03-%'`).pluck().all()).toEqual([named.description]);
      const now = arrivals();
      expect(now).toHaveLength(2);
      expect(now.filter((a) => JSON.stringify(a) === JSON.stringify(arrived))).toHaveLength(1);
    })
  );

  it.each([
    ["racional", deposit, -AMOUNT],
    ["fintual", retiro, AMOUNT],
  ] as const)("its mail booked again in the same send is no new arrival, of %s", (broker, mail, amount) =>
    rolledBack(() => {
      fintualGoal();
      sendTo(broker, mail("2097-03-12"));
      byListing([{ ...silent("2097-03-13"), amount }]);
      const [arrived] = arrivals();
      expect(transfers()).toHaveLength(1);
      // The second mail is nearer to the line, on file already: it is that one's, and the first waits for its own.
      sendTo(broker, mail("2097-03-12"), mail("2097-03-13"));
      expect(transfers().map((r) => r.bank_day)).toEqual(["2097-03-12", "2097-03-13"]);
      expect(arrivals()).toEqual([arrived, arrived]);
    })
  );

  it("a second deposit of the same day and pesos is new", () =>
    rolledBack(() => {
      send(deposit("2097-03-12"));
      byListing([silent("2097-03-12")]);
      const [arrived] = arrivals();
      const seq = maxFirstSeenSeq();
      send(deposit("2097-03-12"), deposit("2097-03-12", 2));
      const [first, second, ...more] = arrivals();
      expect([first, more]).toEqual([arrived, []]);
      expect(second).toMatchObject({ kind: "stamped", stamp: { seq: seq + 1 } });
    }));

  it("the line that takes the place of a deposit's row on its goal takes its arrival", () =>
    rolledBack(() => {
      const goal = fintualGoal();
      const mails = goalDeposit("2097-03-12", "2097-03-13");
      sendTo("fintual", ...mails);
      const onGoal = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ?`).pluck().get(goal, AMOUNT) as number;
      const arrived = movementArrival(onGoal);
      byListing([silent("2097-03-12"), silent("2097-03-13")]);
      const [one, other] = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND amount_minor = ? AND occurred_on LIKE '2097-03-%' ORDER BY occurred_on`).pluck().all(checkingAccountId(), -AMOUNT) as [number, number];
      deleteMovements([other]);
      sendTo("fintual", ...mails);
      expect(transfers()).toHaveLength(1);
      expect(db.prepare(`SELECT 1 FROM movements WHERE id = ?`).get(onGoal)).toBeUndefined();
      expect(movementArrival(one)).toEqual(arrived);
    }));
});

/** Every order of `items`. */
function orders<T>(items: readonly T[]): T[][] {
  return items.length === 0 ? [[]] : items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

it("joins a deposit on a goal alone to the line a later document lists, with the day and cuotas the bank first gives it", () => {
  for (const bank of Object.values(BANK)) {
    const lines: Line[] = [{ day: "2097-03-12", description: "Transf. Internet a otro Bancos", amount: -AMOUNT }];
    const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, "fintual", goalDeposit("2097-03-12", "2097-03-13"), () => bank(lines)));
    expect(bankFirst!.rows).toMatchObject([{ day: "2097-03-12", t: "goal", units: 92.3457 }]);
    expect(mailFirst).toMatchObject({ rows: bankFirst!.rows, waiting: 0 });
  }
});

describe("a broker's mail and two lines that fit it, listed by two documents", () => {
  const A = "2097-03-12";
  const B = "2097-03-14";
  const texts = {
    neither: ["Transf. Internet a otro Bancos", "Traspaso a Cuenta de Otro Banco"],
    both: ["RUT Transf a cuenta", "RUT Transf a cuenta"],
    "the first": ["RUT Transf a cuenta", "Traspaso a Cuenta de Otro Banco"],
    "the second": ["Transf. Internet a otro Bancos", "RUT Transf a cuenta"],
  };
  const cases = Object.entries(texts).flatMap(([which, two]) => [true, false].map((again) => ({ which, two, again })));
  const kinds = [
    { broker: "racional", mail: () => [deposit(A)], sign: -1 },
    { broker: "fintual", mail: () => [retiro(A)], sign: 1 },
    // Straight to a goal: on the goal alone until one line is it.
    { broker: "fintual", mail: () => goalDeposit(A, B), sign: -1 },
  ] as const;

  it.each(cases)("leaves one ledger in every order: $which prints the broker, the second document lists the first's line again: $again", ({ which, two, again }) => {
    for (const { broker, mail, sign } of kinds) {
      const line = (day: string, text: string): Line => ({ day, description: text.replace("RUT", rutOf(broker)), amount: sign * AMOUNT });
      const [a, b] = [line(A, two[0]!), line(B, two[1]!)];
      const steps = {
        mail: () => void applyBrokerNotifications({ broker, notifications: mail() }),
        first: () => byListing([a]),
        second: () => byListing(again ? [a, b] : [b]),
      };
      const run = (order: (keyof typeof steps)[]) =>
        rolledBack(() => {
          const goal = fintualGoal();
          for (const step of order) steps[step]();
          // The next run sends every mail again.
          steps.mail();
          const rows = ledger().map((r) => ({ ...r, f: r.f === goal ? "goal" : r.f, t: r.t === 0 ? 0 : r.t === checkingAccountId() ? "checking" : "broker" }));
          const plain = db
            .prepare(`SELECT m.occurred_on AS day, e.stated_description AS d FROM movements m JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id WHERE m.account_id = ? AND m.occurred_on LIKE '2097-03-%' ORDER BY 1`)
            .all(checkingAccountId());
          const onGoal = db.prepare(`SELECT account_id IS NOT NULL AS alone, occurred_on, units_delta FROM movements WHERE ? IN (account_id, from_account_id, to_account_id)`).all(goal);
          for (const step of ["first", "second", "mail"] as const) steps[step]();
          expect(ledger()).toHaveLength(rows.length);
          return { rows, plain, onGoal };
        });
      const bankFirst = run(["first", "second", "mail"]);
      expect(bankFirst.rows, broker).toHaveLength(2);
      expect(bankFirst.plain, broker).toHaveLength(which.startsWith("the") ? 1 : 2);
      for (const order of orders(["mail", "first", "second"] as const)) expect(run(order), `${broker}: ${order.join(", ")}`).toEqual(bankFirst);
    }
  });
});

it("never gives one broker the line that prints the other", () => {
  const lines = (): Line[] => [{ day: "2097-03-12", description: `${rutOf("fintual")} Transf a Fintual Adm`, amount: -AMOUNT }];
  const [mailFirst, bankFirst] = ORDERS.map((o) => run(o, "racional", [deposit("2097-03-12")], () => byListing(lines())));
  expect(bankFirst!.rows).toEqual(mailFirst!.rows);
  // The line stays Fintual's, plain, and the deposit is a transfer of its own.
  expect(bankFirst!.rows.filter((r) => r.t !== 0)).toHaveLength(1);
  expect(bankFirst!.rows).toHaveLength(2);
});

it("a transfer entered by hand takes the row that names its broker, not the earlier one", () => {
  rolledBack(() => {
    byListing([
      { day: "2097-03-12", description: "Traspaso a Cuenta de Otro Banco", amount: -AMOUNT },
      { day: "2097-03-12", description: `${rutOf("racional")} Transf a Racional App`, amount: -AMOUNT },
    ]);
    const checking = checkingAccountId();
    // Racional's accounts are created by its first mail.
    applyBrokerNotifications({ broker: "racional", notifications: [deposit("2097-01-15")] });
    const racional = brokerCashAccountIdIn("racional", "clp");
    const id = insertMovement({ fromAccountId: checking, toAccountId: racional, amount: AMOUNT, currency: "clp", occurredOn: "2097-03-12", evidence: APP_EVIDENCE });
    const { removed_ids } = supersedeImportedCheckingRowsForTransfer(id, checking, racional, AMOUNT, "2097-03-12");
    expect(removed_ids).toHaveLength(1);
    const left = db
      .prepare(`SELECT e.stated_description AS d FROM movements m JOIN flow_evidence e ON e.source_table = 'movements' AND e.source_row_id = m.id WHERE m.account_id = ? AND m.occurred_on = '2097-03-12'`)
      .all(checking);
    expect(left).toEqual([{ d: "Traspaso a Cuenta de Otro Banco" }]);
  });
});

describe("a retiro whose mail names no destination account", () => {
  const nowhere = (day: string, over: Partial<BrokerNotification> = {}): BrokerNotification => ({ ...retiro(day), destination_account: null, message_id: `<vitest-lines-nowhere-${day}@test>`, ...over });
  const credit = (day: string, description = `${rutOf("fintual")} Transf.`): Line => ({ day, description, amount: AMOUNT });
  const vista = (): number => {
    const id = cartolaCashAccountIdOptional("cuenta_vista");
    if (id == null) throw new Error("the test person has no cuenta vista");
    return id;
  };
  const listed = (accountId: number, lines: Line[]) =>
    importCheckingPartialMovements(accountId, lines.map((l) => ({ occurred_on: l.day, amount_clp: l.amount, description: l.description, document_no: "" })), { fetchedAt: new Date("2097-04-02T15:00:00.000Z") });

  /** What the steps leave once the mails are sent a last time, as every full run does. */
  const after = (steps: (tools: { send: () => void; goal: number }) => void, mails: BrokerNotification[]) =>
    rolledBack(() => {
      const goal = fintualGoal();
      const send = () => applyBrokerNotifications({ broker: "fintual", notifications: mails });
      steps({ send, goal });
      const { planned } = send();
      expect(send().written).toBe(0);
      const rows = db
        .prepare(`SELECT to_account_id AS t, occurred_on AS day, units_delta AS units FROM movements WHERE from_account_id = ? AND occurred_on LIKE '2097-03-%' ORDER BY id`)
        .all(goal) as { t: number; day: string; units: number }[];
      return { rows, states: planned.map((p) => p.state) };
    });
  const both = (mails: BrokerNotification[], bank: () => void) => {
    const ends = [after(({ send }) => (send(), bank()), mails), after(() => bank(), mails)];
    expect(ends[1]!.rows).toEqual(ends[0]!.rows);
    return ends[1]!;
  };

  it("takes the one credit that prints the broker, on whichever account, before or after the mail", () => {
    for (const account of [checkingAccountId(), vista()]) {
      const { rows } = both([nowhere("2097-03-12")], () => void listed(account, [credit("2097-03-13")]));
      expect(rows.map((r) => [r.t, Math.abs(r.units)])).toEqual([[account, 92.3457]]);
    }
  });

  it("asks when no credit prints the broker, or the one that does is outside the payment window", () => {
    for (const line of [credit("2097-03-13", `${SOMEONE} Transf. Otra Empresa`), credit("2097-03-11"), credit("2097-03-28")]) {
      expect(both([nowhere("2097-03-12")], () => void listed(vista(), [line]))).toEqual({ rows: [], states: ["manual"] });
    }
  });

  it("asks when two credits fit it, whichever arrives first and also once it was paired with the first", () => {
    const a = () => void listed(vista(), [credit("2097-03-13")]);
    const b = () => void listed(checkingAccountId(), [credit("2097-03-12")]);
    for (const [first, second] of [[a, b], [b, a]] as const) {
      const mails = [nowhere("2097-03-12")];
      expect(after(() => (first(), second()), mails)).toEqual({ rows: [], states: ["manual"] });
      expect(after(({ send }) => (send(), first(), send(), second()), mails)).toEqual({ rows: [], states: ["manual"] });
    }
  });

  it("asks when another retiro of the same pesos may be the one the credit is of", () => {
    const one = nowhere("2097-03-12");
    const other = nowhere("2097-03-13");
    const bank = () => void listed(vista(), [credit("2097-03-13")]);
    expect(both([one, other], bank)).toEqual({ rows: [], states: ["manual", "manual"] });
    // One of an account nobody declared waits for a person too.
    expect(both([one, { ...other, destination_account: "9990009777" }], bank)).toEqual({ rows: [], states: ["manual", "manual"] });
    // Paired while it was the only one, and taken back when the other's mail arrives.
    expect(after(({ send: _all }) => (applyBrokerNotifications({ broker: "fintual", notifications: [one] }), bank(), applyBrokerNotifications({ broker: "fintual", notifications: [one] })), [one, other])).toEqual({ rows: [], states: ["manual", "manual"] });
  });

  it("leaves a credit to the retiro whose mail names its account", () => {
    const mails = [nowhere("2097-03-12"), retiro("2097-03-12")];
    const { rows, states } = both(mails, () => void listed(checkingAccountId(), [credit("2097-03-12")]));
    expect(rows).toHaveLength(1);
    expect(states[0]).toBe("manual");
  });

  it("leaves a pairing a person made alone when a second credit arrives", () => {
    const end = after(({ goal }) => {
      listed(vista(), [credit("2097-03-13")]);
      const row = db.prepare(`SELECT id FROM movements WHERE account_id = ? AND occurred_on = '2097-03-13'`).get(vista()) as { id: number };
      promoteSingleLegToTransfer(row.id, { fromAccountId: goal, toAccountId: vista(), note: null, evidence: "kept", unitsDelta: "-92.3457", occurredOn: null });
      listed(checkingAccountId(), [credit("2097-03-12")]);
    }, [nowhere("2097-03-12")]);
    expect(end.rows.map((r) => r.t)).toEqual([vista()]);
  });
});

describe("the counterpart a bank row prints", () => {
  it("reads the RUT and the name, and no name where the text names nobody", () => {
    expect(printedCounterpart(`${SOMEONE}  TRANSF. Persona  De Prueba`)).toEqual({ rut: "111111111", name: "Persona De Prueba" });
    expect(printedCounterpart(`${SOMEONE} Transf a Empresa`)).toEqual({ rut: "111111111", name: "Empresa" });
    expect(printedCounterpart(`${SOMEONE} Transf.`)).toEqual({ rut: "111111111", name: null });
    expect(printedCounterpart("Transf. a EMPRESA DE PRUEBA")).toEqual({ rut: null, name: "EMPRESA DE PRUEBA" });
    for (const text of ["Transf. Internet a otro Bancos", "Traspaso a Cuenta de Otro Banco", "0111111112 Transf. Persona", "Compra Nacional"]) {
      expect(printedCounterpart(text), text).toBeNull();
    }
  });

  it("is a broker by its RUT, by its name only with no RUT printed, and by whole words", () => {
    expect(brokerPrintedIn(`${rutOf("racional")} Transf a cualquiera`)).toBe("racional");
    expect(brokerPrintedIn("Transf a Racional App")).toBe("racional");
    expect(brokerPrintedIn(`${SOMEONE} Transf a Racional App`)).toBeNull();
    expect(brokerPrintedIn("Transf a Racionales")).toBeNull();
  });

  it("is stated for the rows on file by the migration as the importer states it", () => {
    rolledBack(() => {
      byListing([
        { day: "2097-03-12", description: `${SOMEONE} Transf. Persona De Prueba`, amount: 1 },
        { day: "2097-03-12", description: "Transf a Racional App", amount: -2 },
        { day: "2097-03-12", description: `${rutOf("fintual")} Transf.`, amount: 3 },
        { day: "2097-03-12", description: "Compra", amount: -4 },
      ]);
      // Its own rows: the migration states no transfer's, and the generated person has some.
      const all = () => db.prepare(`SELECT c.* FROM bank_row_counterparts c JOIN movements m ON m.id = c.movement_id WHERE m.occurred_on = '2097-03-12' ORDER BY c.movement_id`).all();
      const written = all();
      expect(written.length).toBeGreaterThanOrEqual(3);
      db.prepare(`DELETE FROM bank_row_counterparts`).run();
      runBankRowCounterparts500(db);
      expect(all()).toEqual(written);
    });
  });
});
