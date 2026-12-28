/**
 * Fintual's fund mails → goal movements (`fintualGoalMails.ts`), through the notifications apply. Every
 * case runs in a transaction that is rolled back, on days of 2024 no fixture's checking line shares an
 * amount with. Goals are known by name only: the mails create them.
 */
import { describe, expect, it } from "vitest";
import type { BrokerNotification, BrokerNotificationsApplyDetails, GoalAllocation } from "nw-tracker-contracts";
import { fintualClpBalanceAccountId } from "./brokerAdapter.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { fintualGoalAccountsNamed } from "./fintualNamedGoals.js";
import { rolledBack } from "./ingestReceiver.js";
import { eventTimeMessageId } from "./movementEventTimes.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";

const CASA = "Vitest Ahorro Casa";
const RETIRO = "Vitest Retiro APV-A";

const alloc = (o: Partial<GoalAllocation> & Pick<GoalAllocation, "amount" | "units">): GoalAllocation => ({
  goal_name: CASA,
  fund_name: "Fondo Sintético",
  serie: "A",
  apv_regime: null,
  ...o,
});

function investment(day: string, allocations: GoalAllocation[], o: Partial<BrokerNotification> = {}): BrokerNotification {
  return brokerNotification({
    kind: "goal_investment",
    subject: "Invertimos tu depósito",
    occurred_at: `${day}T22:30:00.000Z`,
    amount: allocations.reduce((sum, a) => sum + a.amount, 0),
    currency: "clp",
    funded_from: "deposit",
    allocations,
    executed_on: day,
    ...o,
  });
}

const announced = (day: string, amount: number, goal: string | null = null) =>
  brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", occurred_at: `${day}T15:00:00.000Z`, amount, currency: "clp", goal_name: goal });

function checkingLine(day: string, amount: number): number {
  return Number(
    db
      .prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note) VALUES (?, ?, 'clp', ?, 'vitest goal mail line')`)
      .run(checkingAccountId(), amount, day).lastInsertRowid
  );
}

const send = (...notifications: BrokerNotification[]): BrokerNotificationsApplyDetails => applyBrokerNotifications({ broker: "fintual", notifications });
const states = (d: BrokerNotificationsApplyDetails) => d.planned.map((r) => r.state);

function goalId(name: string): number {
  const ids = fintualGoalAccountsNamed(name);
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

type Row = { id: number; account_id: number | null; from_account_id: number | null; to_account_id: number | null; amount_minor: number; units_delta: number | null; flow_kind: string | null; occurred_on: string };
const rowsOf = (accountId: number): Row[] =>
  db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id, amount_minor, units_delta, flow_kind, occurred_on FROM movements
       WHERE ? IN (account_id, from_account_id, to_account_id) ORDER BY occurred_on, id`
    )
    .all(accountId) as Row[];

/** Sends the mails twice: the second time writes nothing. */
function sendTwice(...mails: BrokerNotification[]): BrokerNotificationsApplyDetails {
  const first = send(...mails);
  const again = send(...mails);
  expect(again.written).toBe(0);
  expect(states(again).filter((s) => s !== "duplicate" && s !== "manual")).toEqual([]);
  return first;
}

describe("a deposit that went to one goal", () => {
  it("turns the wire's checking line into the transfer, with the cuotas, on the goal the mail creates", () => {
    rolledBack(() => {
      const line = checkingLine("2024-05-06", -7_654_321);
      const d = sendTwice(announced("2024-05-06", 7_654_321, CASA), investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })]));
      expect(d.written).toBe(1);
      expect(d.covered).toHaveLength(1);
      expect(rowsOf(goalId(CASA))).toEqual([
        { id: line, account_id: null, from_account_id: checkingAccountId(), to_account_id: goalId(CASA), amount_minor: 7_654_321, units_delta: 123.4567, flow_kind: null, occurred_on: "2024-05-06" },
      ]);
    });
  });

  it("books the inflow on the goal alone when no line, or more than one, is the wire", () => {
    rolledBack(() => {
      sendTwice(investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })]));
      expect(rowsOf(goalId(CASA))).toMatchObject([{ account_id: goalId(CASA), from_account_id: null, amount_minor: 7_654_321, units_delta: 123.4567 }]);
    });
    rolledBack(() => {
      const lines = [checkingLine("2024-05-06", -7_654_321), checkingLine("2024-05-07", -7_654_321)];
      sendTwice(investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })]));
      expect(rowsOf(goalId(CASA))).toMatchObject([{ account_id: goalId(CASA), from_account_id: null }]);
      for (const id of lines) expect(rowsOf(checkingAccountId()).find((r) => r.id === id)?.account_id).toBe(checkingAccountId());
    });
  });

  it("names the goal from the assignment mail when the investment prints none, and refuses with neither", () => {
    rolledBack(() => {
      const unnamed = investment("2024-05-07", [alloc({ goal_name: null, serie: null, amount: 7_654_321, units: "123.4567" })]);
      expect(states(send(unnamed))).toEqual(["manual"]);
      sendTwice(announced("2024-05-05", 7_654_321, CASA), unnamed);
      expect(rowsOf(goalId(CASA))).toMatchObject([{ units_delta: 123.4567 }]);
    });
  });

  it("is the row already on file, whether the certificado wrote it under this goal's name or an older one", () => {
    rolledBack(() => {
      send(investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })]));
      const other = send(investment("2024-05-08", [alloc({ goal_name: "Vitest Nombre Viejo", amount: 7_654_321, units: "123.4567" })], { executed_on: "2024-05-08" }));
      expect(states(other)).toEqual(["duplicate"]);
      expect(fintualGoalAccountsNamed("Vitest Nombre Viejo")).toEqual([]);
    });
  });
});

describe("a deposit split over goals", () => {
  const split = (o: Partial<BrokerNotification> = {}) =>
    investment(
      "2024-05-07",
      [alloc({ amount: 5_000_111, units: "80.5" }), alloc({ goal_name: RETIRO, serie: "APV", apv_regime: "a", amount: 2_000_222, units: "32.25" })],
      { executed_at: "2024-05-07T12:34:00-04:00", ...o }
    );

  it("goes through the peso balance when checking lists the wire, once for the mails of the same minute", () => {
    rolledBack(() => {
      const line = checkingLine("2024-05-06", -7_000_333);
      const d = sendTwice(split(), split());
      expect(d.written).toBe(3);
      expect(d.covered).toHaveLength(1);
      const balance = fintualClpBalanceAccountId();
      expect(rowsOf(balance).find((r) => r.id === line)).toMatchObject({ from_account_id: checkingAccountId(), to_account_id: balance, units_delta: null });
      expect(rowsOf(goalId(CASA))).toMatchObject([{ from_account_id: balance, amount_minor: 5_000_111, units_delta: 80.5 }]);
      expect(rowsOf(goalId(RETIRO))).toMatchObject([{ from_account_id: balance, amount_minor: 2_000_222, units_delta: 32.25 }]);
      const leaf = db.prepare(`SELECT g.slug FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ?`).get(goalId(RETIRO));
      expect(leaf).toEqual({ slug: "retirement_apv_a__apv" });
    });
  });

  it("keeps the earliest mail's time on the wire and on the goals' parts, whichever copy is read first", () => {
    const early = split({ occurred_at: "2024-05-07T16:35:04.000Z", message_id: "<vitest-goal-copy-early>" });
    const late = split({ occurred_at: "2024-05-07T16:35:05.000Z", message_id: "<vitest-goal-copy-late>" });
    for (const order of [[early, late], [late, early]]) {
      rolledBack(() => {
        const line = checkingLine("2024-05-06", -7_000_333);
        const [first, second] = order.map((mail) => send(mail));
        expect([first!.written, second!.written]).toEqual([3, 0]);
        const parts = [CASA, RETIRO].flatMap((goal) => rowsOf(goalId(goal)).map((r) => r.id));
        const stamps = [line, ...parts].map((id) => eventTimeMessageId(id));
        expect(stamps).toEqual(Array(3).fill(early.message_id));
      });
    }
  });

  it("is each goal's own inflow when it does not, so the peso balance never goes below what it held", () => {
    rolledBack(() => {
      sendTwice(split());
      expect(rowsOf(goalId(CASA))).toMatchObject([{ account_id: goalId(CASA), from_account_id: null }]);
      expect(rowsOf(goalId(RETIRO))).toMatchObject([{ account_id: goalId(RETIRO), from_account_id: null }]);
    });
  });

  it("two investments of the same pesos at different minutes are two", () => {
    rolledBack(() => {
      const one = [alloc({ amount: 7_654_321, units: "123.4567" })];
      const d = sendTwice(investment("2024-05-07", one, { executed_at: "2024-05-07T10:00:00-04:00" }), investment("2024-05-07", one, { executed_at: "2024-05-07T10:05:00-04:00" }));
      expect(d.written).toBe(2);
    });
  });
});

describe("pesos that did not come from a wire", () => {
  it("leave the peso balance when the mail says «tu plata», and are the State's when it says the bonus", () => {
    rolledBack(() => {
      const apv = [alloc({ goal_name: RETIRO, serie: "APV", apv_regime: "a", amount: 300_123, units: "4.5" })];
      sendTwice(
        investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })], { funded_from: "broker_balance" }),
        investment("2024-05-09", apv, { funded_from: "state_bonus" })
      );
      expect(rowsOf(goalId(CASA))).toMatchObject([{ from_account_id: fintualClpBalanceAccountId(), to_account_id: goalId(CASA) }]);
      expect(rowsOf(goalId(RETIRO))).toMatchObject([{ account_id: goalId(RETIRO), flow_kind: "state_bonus", amount_minor: 300_123 }]);
    });
  });

  it("an APV goal whose régimen no mail states is not filed by a guess", () => {
    rolledBack(() => {
      const d = send(investment("2024-05-07", [alloc({ goal_name: "Vitest Sin Regimen", serie: "APV", amount: 300_123, units: "4.5" })]));
      expect(states(d)).toEqual(["manual"]);
      expect(fintualGoalAccountsNamed("Vitest Sin Regimen")).toEqual([]);
    });
  });

  it("an arrival mail with no amount takes its investment's only when a checking line says it too", () => {
    const arrival = () => brokerNotification({ kind: "deposit", subject: "Recibimos tu depósito", occurred_at: "2024-05-07T14:00:00.000Z" });
    const fromBalance = () => investment("2024-05-07", [alloc({ amount: 7_654_321, units: "123.4567" })], { funded_from: "broker_balance" });
    rolledBack(() => {
      const line = checkingLine("2024-05-07", -7_654_321);
      const d = sendTwice(arrival(), fromBalance());
      expect(d.incomplete).toEqual([]);
      expect(rowsOf(fintualClpBalanceAccountId()).find((r) => r.id === line)).toMatchObject({ from_account_id: checkingAccountId() });
    });
    rolledBack(() => {
      const d = send(arrival(), fromBalance());
      expect(d.written).toBe(1);
      expect(d.incomplete).toHaveLength(1);
    });
  });
});

describe("a move between goals", () => {
  it("is two rows through the peso balance: cuotas out of one goal, and none claimed for the other", () => {
    rolledBack(() => {
      sendTwice(
        brokerNotification({
          kind: "goal_transfer",
          subject: `Movimos $ 1.100.111 a ${RETIRO}`,
          occurred_at: "2024-05-07T14:00:00.000Z",
          amount: 1_100_111,
          currency: "clp",
          goal_name: CASA,
          to_goal_name: "Vitest Fondo Viaje",
          units: "345.678",
        })
      );
      const balance = fintualClpBalanceAccountId();
      expect(rowsOf(goalId(CASA))).toMatchObject([{ from_account_id: goalId(CASA), to_account_id: balance, units_delta: 345.678 }]);
      expect(rowsOf(goalId("Vitest Fondo Viaje"))).toMatchObject([{ from_account_id: balance, to_account_id: goalId("Vitest Fondo Viaje"), units_delta: null }]);
    });
  });
});

describe("a deposit only announced", () => {
  it("is for a person when nothing says what it bought, and not a word while it is recent", () => {
    rolledBack(() => {
      expect(states(send(announced("2024-05-07", 7_654_321)))).toEqual(["manual"]);
      const today = brokerNotification({ kind: "deposit_announced", subject: "Tu depósito se asignó", occurred_at: new Date().toISOString(), amount: 7_654_321, currency: "clp" });
      expect(send(today).planned).toEqual([]);
    });
  });
});

describe("a retiro the bank received in parts", () => {
  const checkingNumber = () => (db.prepare(`SELECT number FROM bank_account_numbers WHERE account_id = ?`).get(checkingAccountId()) as { number: string }).number;
  const retiro = () => fintualRetiroPaid({ goal: CASA, amount_clp: 9_000_000, units: "100.0001", at: "2024-05-07T15:00:00.000Z", destination_account: checkingNumber() });

  it("makes each credit a transfer with its share of the cuotas", () => {
    rolledBack(() => {
      const credits = [checkingLine("2024-05-07", 7_000_000), checkingLine("2024-05-07", 2_000_000)];
      const d = sendTwice(retiro());
      expect(states(d)).toEqual(["creates_account"]);
      const rows = rowsOf(goalId(CASA));
      expect(rows.map((r) => r.id)).toEqual(credits);
      expect(rows.map((r) => r.units_delta)).toEqual([77.7779, 22.2222]);
    });
  });

  it("is a person's when two groups of credits add up to it", () => {
    rolledBack(() => {
      for (const amount of [7_000_000, 2_000_000, 7_000_000]) checkingLine("2024-05-07", amount);
      expect(states(send(retiro()))).toEqual(["manual"]);
    });
  });
});
