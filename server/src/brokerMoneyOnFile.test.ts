/**
 * A broker's mails against history booked by another route (`brokerMoneyOnFile.ts`), through the
 * notifications apply, and the certificado against mail-born rows. Every case runs in a transaction that
 * is rolled back, on days of 2097 and 2098 no fixture uses.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { BrokerNotification, BrokerNotificationsApplyDetails, FundTransaction } from "nw-tracker-contracts";
import { fintualClpBalanceAccountId, fintualUsdAccountId, racionalCashAccountId, type BrokerSlug } from "./brokerAdapter.js";
import { ensureBrokerCashAccountsStated } from "./brokerAccountsFromMail.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { db } from "./db.js";
import { importFintualCertificado } from "./fintualCertImport.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { rolledBack } from "./ingestReceiver.js";
import { convertMirrorPairs, rejectMirrorPairs, undoMirrorConversion } from "./movementMirrorConvert.js";
import { insertMovement } from "./movementWrites.js";
import { markDuplicates, planRacionalMovement } from "./racionalMovementsImport.js";
import { brokerMovement } from "./test/brokerMovementFixtures.js";
import { brokerNotification, fintualRetiroPaid, goalBoughtLongAgo } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const GOAL = "Vitest Cabaña Lejana";
const GOAL_ID = "990088001";
const NUMBER = "9900880010";
const PESOS = 7_654_321;

const goalOnFile = (): number =>
  declareFintualGoal({ goalId: GOAL_ID, name: GOAL, fundName: "Vitest Fund", publicSerie: 990088, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false }).accountId;

const at = (day: string) => `${day}T16:00:00.000Z`;
const deposit = (day: string, amount = PESOS) => brokerNotification({ kind: "deposit", subject: "Recibimos tu depósito", occurred_at: at(day), amount, currency: "clp" });
const dollars = (day: string, clp: number, usd: number) =>
  brokerNotification({ kind: "wallet_funded", subject: "Compraste dólares", occurred_at: at(day), amount: usd, currency: "usd", clp_amount: clp });
const investment = (day: string, from: "deposit" | "broker_balance", units = "123.4567") =>
  brokerNotification({
    kind: "goal_investment",
    subject: "Invertimos tu depósito",
    occurred_at: at(day),
    amount: PESOS,
    currency: "clp",
    funded_from: from,
    executed_on: day,
    allocations: [{ goal_name: GOAL, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount: PESOS, units }],
  });

const transfer = (day: string, from: number, to: number, o: { amount?: number; counter?: number; units?: number; currency?: string; kind?: string } = {}) =>
  insertMovement({
    fromAccountId: from,
    toAccountId: to,
    amount: o.amount ?? PESOS,
    currency: o.currency ?? "clp",
    counterAmount: o.counter ?? null,
    counterCurrency: o.counter == null ? null : "usd",
    unitsDelta: o.units ?? null,
    flowKind: o.kind ?? null,
    occurredOn: day,
    note: "vitest on file",
    evidence: APP_EVIDENCE,
  });
const single = (day: string, accountId: number, amount: number, units: number | null = null) =>
  insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: "vitest single leg", unitsDelta: units, evidence: APP_EVIDENCE });

const send = (broker: BrokerSlug, ...notifications: BrokerNotification[]): BrokerNotificationsApplyDetails => applyBrokerNotifications({ broker, notifications });
const rows = (d: BrokerNotificationsApplyDetails) => d.planned.map((r) => [r.kind, r.state, r.detail?.match(/movements? [\d, ]*\d/)?.[0] ?? null]);
/** Every movement but the balance entry a broker's cash account derives when its documents do not add up. */
const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE flow_kind IS NOT 'opening_balance'`).get() as { n: number }).n;
const movement = (id: number) => db.prepare(`SELECT account_id, from_account_id, to_account_id, occurred_on, units_delta FROM movements WHERE id = ?`).get(id);

/** Sends to a ledger that holds the money: nothing is written, whatever the state of each row. */
function sendsNothing(broker: BrokerSlug, ...mails: BrokerNotification[]): BrokerNotificationsApplyDetails {
  const before = count();
  const d = send(broker, ...mails);
  expect(d.written).toBe(0);
  expect(count()).toBe(before);
  return d;
}

/** Runs on a ledger that has every broker cash account, rolled back. */
const onLedger = (body: () => void): void =>
  rolledBack(() => {
    for (const broker of ["fintual", "racional"] as const) ensureBrokerCashAccountsStated(broker, [deposit("2098-01-02"), dollars("2098-01-02", PESOS, 8000)]);
    body();
  });

let checking: number;
beforeAll(() => {
  checking = checkingAccountId();
});

describe("a deposit on file by another route", () => {
  it("is the wire checking → goal of its day, which is its investment's row too", () => {
    onLedger(() => {
      const wire = transfer("2098-03-12", checking, goalOnFile(), { units: 123.4567 });
      const d = sendsNothing("fintual", deposit("2098-03-12"), investment("2098-03-13", "broker_balance"));
      expect(rows(d)).toEqual([
        ["deposit", "duplicate", `movement ${wire}`],
        ["goal_investment", "duplicate", `movement ${wire}`],
      ]);
    });
  });

  it("is the transfer its own row became with its checking line, and its own row again after an undo: the mail sent again books nothing", () => {
    // The checking line up to the pairing window's five days before the mail.
    for (const lineDay of ["2098-03-11", "2098-03-07"]) {
      onLedger(() => {
        const goal = goalOnFile();
        const mail = investment("2098-03-12", "deposit");
        expect(send("fintual", mail).written).toBe(1);
        const booked = db.prepare(`SELECT id FROM movements WHERE account_id = ?`).pluck().get(goal) as number;
        const { converted } = convertMirrorPairs([{ out_movement_id: single(lineDay, checking, -PESOS), in_movement_id: booked }]);
        const transferId = converted[0]!.transfer_movement_id;
        expect(rows(sendsNothing("fintual", mail)), lineDay).toEqual([["goal_investment", "duplicate", `movement ${transferId}`]]);
        const { restored_out_id, restored_in_id } = undoMirrorConversion(transferId);
        // An undo in the app refuses the pair, or the next send of the mail would make it again.
        rejectMirrorPairs([{ out_movement_id: restored_out_id, in_movement_id: restored_in_id }]);
        expect(rows(sendsNothing("fintual", mail)), lineDay).toEqual([["goal_investment", "duplicate", `movement ${restored_in_id}`]]);
      });
    }
  });

  it("stands for one deposit only: a second of the same pesos is booked", () => {
    onLedger(() => {
      const wire = transfer("2098-03-12", checking, goalOnFile());
      const d = send("fintual", deposit("2098-03-12"), deposit("2098-03-12"));
      expect(rows(d)).toEqual([["deposit", "duplicate", `movement ${wire}`], ["deposit", "new", null]]);
    });
  });

  it("takes equal wires by their own days", () => {
    onLedger(() => {
      const goal = goalOnFile();
      const late = transfer("2098-03-14", checking, goal);
      const early = transfer("2098-03-11", checking, goal);
      expect(rows(sendsNothing("fintual", deposit("2098-03-11"), deposit("2098-03-14")))).toEqual([
        ["deposit", "duplicate", `movement ${early}`],
        ["deposit", "duplicate", `movement ${late}`],
      ]);
    });
  });

  it("is the wires of its day that add up to it", () => {
    onLedger(() => {
      const a = transfer("2098-03-12", checking, goalOnFile(), { amount: PESOS - 1_000_000 });
      const b = transfer("2098-03-12", checking, fintualUsdAccountId(), { amount: 1_000_000, counter: 1000, kind: "fx_exchange" });
      expect(rows(sendsNothing("fintual", deposit("2098-03-12")))).toEqual([["deposit", "duplicate", `movements ${a}, ${b}`]]);
    });
  });

  it("on another day is taken when it alone fits, and is a person's when a second row or a plain line does", () => {
    onLedger(() => {
      const wire = transfer("2098-03-14", checking, goalOnFile());
      expect(rows(sendsNothing("fintual", deposit("2098-03-12")))).toEqual([["deposit", "duplicate", `movement ${wire}`]]);
      const other = transfer("2098-03-10", checking, fintualUsdAccountId(), { counter: 8000, kind: "fx_exchange" });
      expect(rows(sendsNothing("fintual", deposit("2098-03-12")))).toEqual([["deposit", "manual", `movements ${wire}, ${other}`]]);
    });
    onLedger(() => {
      transfer("2098-03-14", checking, goalOnFile());
      const line = single("2098-03-12", checking, -PESOS);
      expect(sendsNothing("fintual", deposit("2098-03-12")).planned[0]!.state).toBe("manual");
      expect(movement(line)).toMatchObject({ account_id: checking });
    });
  });

  it("ignores a transfer to an account that is not the broker's", () => {
    onLedger(() => {
      transfer("2098-03-12", checking, racionalCashAccountId("clp"));
      expect(send("fintual", deposit("2098-03-12")).planned.map((r) => r.state)).toEqual(["new"]);
    });
  });

  it("sends a wire a mail says bought a goal's cuotas on from the peso balance that holds it", () => {
    onLedger(() => {
      const goal = goalOnFile();
      const arrival = transfer("2098-03-12", checking, fintualClpBalanceAccountId());
      const mail = investment("2098-03-12", "deposit");
      expect(send("fintual", mail).written).toBe(1);
      expect(movement(arrival)).toMatchObject({ to_account_id: fintualClpBalanceAccountId() });
      expect(db.prepare(`SELECT from_account_id, units_delta FROM movements WHERE to_account_id = ?`).all(goal)).toEqual([{ from_account_id: fintualClpBalanceAccountId(), units_delta: 123.4567 }]);
      sendsNothing("fintual", mail);
    });
  });
});

describe("two equal wires of one day into two accounts", () => {
  it("leave the goal's inflow for a person: nothing says which wire bought its cuotas", () => {
    onLedger(() => {
      goalOnFile();
      const toBalance = transfer("2098-03-12", checking, fintualClpBalanceAccountId());
      const toWallet = transfer("2098-03-12", checking, fintualUsdAccountId(), { counter: 8000, kind: "fx_exchange" });
      expect(rows(sendsNothing("fintual", investment("2098-03-12", "deposit")))).toEqual([["goal_investment", "manual", `movements ${toBalance}, ${toWallet}`]]);
    });
  });
});

describe("a purchase of dollars or shares on file by another route", () => {
  it("one wire checking → dollar wallet is the deposit, on the day before, and the funding; a plain line of the same pesos stays a line", () => {
    for (const broker of ["fintual", "racional"] as const) {
      onLedger(() => {
        const wallet = broker === "fintual" ? fintualUsdAccountId() : racionalCashAccountId("usd");
        const wire = transfer("2098-03-13", checking, wallet, { counter: 8123.45, kind: "fx_exchange" });
        const decoy = single("2098-03-12", checking, -PESOS);
        expect(rows(sendsNothing(broker, deposit("2098-03-12"), dollars("2098-03-13", PESOS, 8123.45)))).toEqual([
          ["deposit", "duplicate", `movement ${wire}`],
          ["wallet_funded", "duplicate", `movement ${wire}`],
        ]);
        expect(movement(decoy)).toMatchObject({ account_id: checking });
      });
    }
  });

  it("a funding is on file with both figures only: other dollars for the same pesos are another purchase", () => {
    onLedger(() => {
      transfer("2098-03-13", checking, racionalCashAccountId("usd"), { counter: 8000, kind: "fx_exchange" });
      expect(send("racional", dollars("2098-03-13", PESOS, 8123.45)).planned.map((r) => r.state)).toEqual(["new"]);
    });
  });

  it("a funding and a buy stored as two rows that add up to them are on file; parts whose shares do not add up are a person's", () => {
    onLedger(() => {
      const [clp, usd] = [racionalCashAccountId("clp"), racionalCashAccountId("usd")];
      const group = db.prepare(`SELECT asset_group_id AS id FROM accounts WHERE id = ?`).get(usd) as { id: number };
      const stock = Number(db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key, equity_ticker) VALUES (?, 'vitest parts', 'import:vitest|parts', 'VITPARTS')`).run(group.id).lastInsertRowid);
      const parts = [
        transfer("2098-03-12", clp, usd, { amount: 700_000, counter: 700.25, kind: "fx_exchange" }),
        transfer("2098-03-12", clp, usd, { amount: 300_000, counter: 300.5, kind: "fx_exchange" }),
        transfer("2098-03-12", usd, stock, { amount: 600.25, currency: "usd", units: 3.25, kind: "stock_buy" }),
        transfer("2098-03-12", usd, stock, { amount: 400.5, currency: "usd", units: 2.125, kind: "stock_buy" }),
      ];
      const buy = (units: string) => brokerNotification({ kind: "buy", subject: "Invertiste en Vitest (VITPARTS)", occurred_at: at("2098-03-12"), ticker: "VITPARTS", units, amount: 1000.75, currency: "usd" });
      expect(rows(sendsNothing("racional", dollars("2098-03-12", 1_000_000, 1000.75), buy("5.375")))).toEqual([
        ["wallet_funded", "duplicate", `movements ${parts[0]}, ${parts[1]}`],
        ["buy", "duplicate", `movements ${parts[2]}, ${parts[3]}`],
      ]);
      expect(sendsNothing("racional", buy("6")).planned.map((r) => r.state)).toEqual(["manual"]);
    });
  });
});

describe("a goal's own row and the mail that says where its pesos came from or went", () => {
  const withNumber = () => {
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checking);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checking, NUMBER);
  };
  const retiro = (o: { paid_to?: "broker_balance" } = {}) => fintualRetiroPaid({ goal: GOAL, amount_clp: PESOS, units: "99.1234", at: at("2098-03-13"), destination_account: NUMBER, ...o });

  it("joins the certificado's inflow to the balance the arrival is booked on, once", () => {
    onLedger(() => {
      const goal = goalOnFile();
      const line = single("2098-03-12", checking, -PESOS);
      const inflow = single("2098-03-14", goal, PESOS, 123.4567);
      const mails = [deposit("2098-03-12"), investment("2098-03-13", "broker_balance")];
      const before = count();
      expect(send("fintual", ...mails).planned.map((r) => r.state)).toEqual(["promoted", "promoted"]);
      expect(count()).toBe(before);
      const balance = fintualClpBalanceAccountId();
      expect(movement(line)).toMatchObject({ from_account_id: checking, to_account_id: balance });
      expect(movement(inflow)).toMatchObject({ from_account_id: balance, to_account_id: goal, occurred_on: "2098-03-14", units_delta: 123.4567 });
      sendsNothing("fintual", ...mails);
    });
  });

  it("joins an inflow its cuotas matched on another goal's account where it is, and creates no account", () => {
    onLedger(() => {
      const goal = goalOnFile();
      const inflow = single("2098-03-14", goal, PESOS, 123.4567);
      const other = investment("2098-03-13", "broker_balance");
      const renamed = { ...other, allocations: other.allocations!.map((a) => ({ ...a, goal_name: "Vitest Otra Meta" })) };
      const accounts = () => (db.prepare(`SELECT COUNT(*) AS n FROM accounts`).get() as { n: number }).n;
      const before = accounts();
      send("fintual", deposit("2098-03-12"), renamed);
      expect(movement(inflow)).toMatchObject({ from_account_id: fintualClpBalanceAccountId(), to_account_id: goal });
      expect(accounts()).toBe(before);
    });
  });

  it("two retiros of the same pesos and cuotas need two rows on file: one row stands for one mail", () => {
    onLedger(() => {
      withNumber();
      const goal = goalOnFile();
      const mails = [retiro(), retiro()].map((m, i) => ({ ...m, message_id: `<vitest-equal-retiro-${i}@example.com>` }));
      goalBoughtLongAgo(goal);
      const first = transfer("2098-03-13", goal, checking, { units: 99.1234 });
      const [a, b] = send("fintual", ...mails).planned;
      expect([a!.state, b!.state]).toEqual(["duplicate", "synthesized"]);
      expect(a!.detail).toContain(String(first));
      expect(rows(sendsNothing("fintual", ...mails)).map((r) => r[1])).toEqual(["duplicate", "duplicate"]);
    });
  });

  it("two equal retiros into the peso balance each take their own row", () => {
    onLedger(() => {
      const goal = goalOnFile();
      const balance = fintualClpBalanceAccountId();
      const on = [1, 2].map(() => transfer("2098-03-13", goal, balance, { units: 99.1234 }));
      const mails = [0, 1].map((i) => ({ ...retiro({ paid_to: "broker_balance" }), message_id: `<vitest-equal-balance-${i}@example.com>` }));
      expect(rows(sendsNothing("fintual", ...mails)).map((r) => r[2])).toEqual(on.map((id) => `movement ${id}`));
    });
  });

  it("a retiro whose cuotas left the goal on file is not sold twice", () => {
    onLedger(() => {
      withNumber();
      const out = single("2098-03-11", goalOnFile(), -PESOS, -99.1234);
      const credit = single("2098-03-13", checking, PESOS);
      expect(rows(sendsNothing("fintual", retiro()))).toEqual([["withdrawal_paid", "duplicate", `movement ${out}`]]);
      expect(movement(credit)).toMatchObject({ account_id: checking });
      // Paid into the peso balance, the row takes its other end.
      expect(send("fintual", retiro({ paid_to: "broker_balance" })).planned.map((r) => r.state)).toEqual(["promoted"]);
      expect(movement(out)).toMatchObject({ to_account_id: fintualClpBalanceAccountId(), units_delta: 99.1234 });
    });
  });

  it("a retiro on file through the peso balance is on file once the pesos went on to the bank, in parts too", () => {
    onLedger(() => {
      withNumber();
      const balance = fintualClpBalanceAccountId();
      const out = transfer("2098-03-12", goalOnFile(), balance, { units: 99.1234 });
      expect(sendsNothing("fintual", retiro()).planned.map((r) => r.state)).toEqual(["manual"]);
      transfer("2098-03-13", balance, checking, { amount: PESOS - 2_000_000 });
      transfer("2098-03-13", balance, checking, { amount: 2_000_000 });
      expect(rows(sendsNothing("fintual", retiro()))).toEqual([["withdrawal_paid", "duplicate", `movement ${out}`]]);
    });
  });
});

describe("Racional's site after its mails", () => {
  it("finds the deposit, the funding and the buy the mails booked", () => {
    onLedger(() => {
      const group = db.prepare(`SELECT asset_group_id AS id FROM accounts WHERE id = ?`).get(racionalCashAccountId("usd")) as { id: number };
      db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key, equity_ticker) VALUES (?, 'vitest site', 'import:vitest|site', 'VITSITE')`).run(group.id);
      const day = "2098-03-12";
      const buy = { ticker: "VITSITE", units: "5.375", amount: 1000.75, currency: "usd" as const };
      expect(send("racional", deposit(day), dollars(day, PESOS, 8123.45), brokerNotification({ kind: "buy", subject: "Invertiste en Vitest (VITSITE)", occurred_at: at(day), ...buy })).written).toBe(3);
      const listed = markDuplicates(
        [
          brokerMovement({ kind: "deposit", title: "Depósito", occurred_on: day, amount: PESOS, currency: "clp" }),
          brokerMovement({ kind: "deposit", title: "Depósito", occurred_on: day, amount: 8123.45, currency: "usd" }),
          brokerMovement({ kind: "buy", title: "Compra", occurred_on: day, ...buy }),
        ].map(planRacionalMovement)
      );
      expect(listed.map((p) => [p.duplicate_of != null, p.conflict])).toEqual([[true, null], [true, null], [true, null]]);
    });
  });
});

describe("the certificado after the mails", () => {
  const cert = (date: string, o: Partial<FundTransaction> = {}): FundTransaction => ({
    date,
    investment: { id: GOAL_ID, name: GOAL },
    medio: "Transferencia electronica",
    clp_in: PESOS,
    clp_out: 0,
    units_in: 123.4567,
    units_out: 0,
    unit_value: null,
    ...o,
  });

  it("adds nothing for money a mail booked on the goal, and the mails sent again write nothing", () => {
    onLedger(() => {
      goalOnFile();
      const mails = [deposit("2097-03-12"), investment("2097-03-13", "broker_balance")];
      expect(send("fintual", ...mails).written).toBe(2);
      const before = count();
      expect(importFintualCertificado([cert("2097-03-14")], { maxMonth: "2099-12" })).toMatchObject({ matched: 1, missing: [], held: [] });
      expect(count()).toBe(before);
      sendsNothing("fintual", ...mails);
    });
  });
});
