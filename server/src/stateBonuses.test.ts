/**
 * The State's bonus of an APV régimen A that no document names: when the app asks, and what an answer does. Every case runs
 * in a transaction that is rolled back, on days of 2097 no fixture uses; names and amounts are invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { getMergedDisplayDepositInflowEventsForAccount } from "./accountDeposits.js";
import { appMessagesAttention, hasOpenAppMessage, resolveAppMessagesByHand } from "./appMessages.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { loadDepositMatchCandidates } from "./checkingCartolaLoaders.js";
import { db } from "./db.js";
import { goalRowsWithTheirLines } from "./brokerMailTransfers.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";
import { rolledBack } from "./ingestReceiver.js";
import { InputError } from "./inputError.js";
import { retryPaidWithdrawals } from "./fintualPaidWithdrawals.js";
import { deleteMovements, insertMovement, restateMovementKind } from "./movementWrites.js";
import { answerStateBonus, apvDepositsResponse, settleStateBonuses, STATE_BONUS_KEY_PREFIX, withStateBonusQuestions } from "./stateBonuses.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";

const GOAL = "Vitest Jubilación Bono";
const UTM = 70_000;
const DAY = "2097-03-12";
const BONUS = 300_111;
const UNITS = 150.1234;

const key = (id: number) => `${STATE_BONUS_KEY_PREFIX}${id}`;
const kindOf = (id: number) => db.prepare(`SELECT flow_kind FROM movements WHERE id = ?`).pluck().get(id);
const single = (accountId: number, day: string, amount: number, units: number | null = null, flowKind: string | null = null) =>
  insertMovement({ accountId, amount, currency: "clp", occurredOn: day, note: "vitest deposit", unitsDelta: units, flowKind, evidence: APP_EVIDENCE });
const covers = (accountId: number, from: string, to: string) =>
  db.prepare(`INSERT INTO checking_cartola_imports (account_id, period_month, source_file, period_from, period_to) VALUES (?, ?, 'vitest-bonus.pdf', ?, ?)`).run(accountId, to.slice(0, 7), from, to);

/** A régimen A goal with deposits of last year, and a bank whose documents cover the days around the bonus. */
function install({ covered = true, regime = "a" as "a" | "b", deposits = 4_000_000 } = {}): { goal: number; checking: number } {
  db.prepare(`DELETE FROM checking_cartola_imports`).run();
  db.prepare(`DELETE FROM bank_listing_reads`).run();
  db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES ('2097-03-01', ?)`).run(UTM);
  // The synthetic person's own APV counts as deposited before too.
  db.prepare(`UPDATE movements SET amount_minor = 1 WHERE currency = 'clp' AND COALESCE(account_id, to_account_id) IN (SELECT id FROM accounts WHERE asset_group_id IN (SELECT id FROM asset_groups WHERE slug LIKE 'retirement_apv_a%'))`).run();
  const goal = declareFintualGoal({ goalId: "990088501", name: GOAL, fundName: "Vitest Fund", publicSerie: 990885, apvRegime: regime, categorySlug: null, rnProxy: false }).accountId;
  const checking = checkingAccountId();
  single(goal, "2096-06-10", deposits, 2_000);
  if (covered) covers(checking, "2097-02-01", "2097-03-31");
  return { goal, checking };
}
const bonusRow = (goal: number, amount = BONUS) => single(goal, DAY, amount, UNITS);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2097-04-20T15:00:00.000Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a deposit of an APV régimen A that no document names", () => {
  it("is asked about when no account on file paid it, and is the person's own until they answer", () => {
    rolledBack(() => {
      const { goal } = install();
      const id = bonusRow(goal);
      settleStateBonuses();
      expect(hasOpenAppMessage(key(id))).toBe(true);
      expect(kindOf(id)).toBeNull();
      const asked = withStateBonusQuestions(appMessagesAttention()).open.find((c) => c.message.condition_key === key(id));
      expect(asked?.state_bonus_question).toEqual({ movement_id: id, account_id: goal, account_name: GOAL, occurred_on: DAY, amount: BONUS, currency: "clp", contradicted: false });
    });
  });

  it.each<[string, (i: { goal: number; checking: number }) => number]>([
    ["the bank's documents do not cover its days", ({ goal, checking }) => {
      db.prepare(`DELETE FROM checking_cartola_imports WHERE account_id = ?`).run(checking);
      covers(checking, "2097-02-01", "2097-03-10");
      return bonusRow(goal);
    }],
    ["a bank line of its pesos left in those days", ({ goal, checking }) => (single(checking, "2097-03-10", -BONUS), bonusRow(goal))],
    ["it is above six UTM", ({ goal }) => bonusRow(goal, 6 * UTM + 30_000)],
    ["it is above 15 % of what was deposited before", ({ goal }) => (db.prepare(`UPDATE movements SET amount_minor = 1000000 WHERE account_id = ?`).run(goal), bonusRow(goal))],
    ["a document says what it is", ({ goal }) => single(goal, DAY, BONUS, UNITS, "state_bonus")],
  ])("is not asked about when %s", (_why, make) => {
    rolledBack(() => {
      const id = make(install());
      settleStateBonuses();
      expect(hasOpenAppMessage(key(id))).toBe(false);
    });
  });

  it("is not asked about when it is one of the deposits an unknown bank or an employer pays regularly", () => {
    rolledBack(() => {
      const { goal } = install();
      const ids = ["2097-02-14", "2097-02-24", "2097-03-05", DAY].map((on, i) => single(goal, on, 100_000 + i, 50 + i));
      db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES ('2097-02-01', ?)`).run(UTM);
      settleStateBonuses();
      expect(ids.map((id) => hasOpenAppMessage(key(id)))).toEqual([false, false, false, false]);
      deleteMovements(ids.slice(0, 2));
      settleStateBonuses();
      expect(ids.slice(2).map((id) => hasOpenAppMessage(key(id)))).toEqual([true, true]);
    });
  });

  it("is asked about each time over years of bonuses alone, some of them paid late", () => {
    rolledBack(() => {
      const { goal, checking } = install({ covered: false });
      for (const month of ["2096-09", "2097-03", "2097-08", "2098-03"]) covers(checking, `${month}-01`, `${month}-28`);
      const days = ["2096-09-20", DAY, "2097-08-14", "2098-03-11"];
      for (const month of ["2096-09", "2097-08", "2098-03"]) db.prepare(`INSERT INTO utm_daily (date, utm_clp) VALUES (?, ?)`).run(`${month}-01`, UTM);
      const ids = days.map((on, i) => single(goal, on, BONUS + i, UNITS + i));
      settleStateBonuses();
      expect(ids.map((id) => hasOpenAppMessage(key(id)))).toEqual([true, true, true, true]);
    });
  });

  it("is not asked about in a régimen B, which has no such bonus", () => {
    rolledBack(() => {
      const id = bonusRow(install({ regime: "b" }).goal);
      settleStateBonuses();
      expect(hasOpenAppMessage(key(id))).toBe(false);
    });
  });

  it("is asked about by the bank document that closes the gap", () => {
    rolledBack(() => {
      const { goal, checking } = install({ covered: false });
      const id = bonusRow(goal);
      settleStateBonuses();
      expect(hasOpenAppMessage(key(id))).toBe(false);
      covers(checking, "2097-02-01", "2097-03-31");
      retryPaidWithdrawals();
      expect(hasOpenAppMessage(key(id))).toBe(true);
    });
  });
});

describe("a person's answer", () => {
  it("«yes» takes it out of the person's deposits, and «no» leaves it there; neither is asked again", () => {
    rolledBack(() => {
      const { goal } = install();
      const id = bonusRow(goal);
      settleStateBonuses();
      const own = () => getMergedDisplayDepositInflowEventsForAccount(goal).reduce((s, e) => s + e.amt, 0);
      const before = own();
      const waitsForDebit = () => loadDepositMatchCandidates().some((c) => c.movement_id === id);
      expect(waitsForDebit()).toBe(true);
      answerStateBonus(goal, id, true);
      expect(kindOf(id)).toBe("state_bonus");
      expect(own()).toBe(before - BONUS);
      expect(waitsForDebit()).toBe(false);
      expect(hasOpenAppMessage(key(id))).toBe(false);
      answerStateBonus(goal, id, false);
      settleStateBonuses();
      expect(kindOf(id)).toBeNull();
      expect(own()).toBe(before);
      expect(waitsForDebit()).toBe(true);
      expect(hasOpenAppMessage(key(id))).toBe(false);
    });
  });

  it("marks and unmarks any deposit, asked about or not", () => {
    rolledBack(() => {
      const { goal } = install({ covered: false });
      const [own, named] = [single(goal, "2096-08-01", 900_000, 400), single(goal, DAY, BONUS, UNITS, "state_bonus")];
      answerStateBonus(goal, own, true);
      const { deposits } = answerStateBonus(goal, named, false);
      expect(deposits.map((d) => [d.movement_id, d.is_bonus, d.said_by])).toEqual([[named, false, "person"], [own, true, "person"], [expect.any(Number), false, null]]);
    });
  });

  it("stands for the deposit when another document's row takes its place, on another day", () => {
    rolledBack(() => {
      const { goal } = install();
      const id = bonusRow(goal);
      answerStateBonus(goal, id, true);
      deleteMovements([id]);
      const [again, other] = [single(goal, "2097-03-10", BONUS, UNITS), single(goal, "2097-03-11", BONUS, UNITS + 1)];
      settleStateBonuses();
      expect([kindOf(again), kindOf(other)]).toEqual(["state_bonus", null]);
    });
  });

  it("agrees with a mail that names the bonus later; against one, it stands and is asked about once more", () => {
    rolledBack(() => {
      const { goal } = install();
      const id = bonusRow(goal);
      const named = () => (restateMovementKind(id, "state_bonus"), settleStateBonuses());
      answerStateBonus(goal, id, true);
      named();
      expect(hasOpenAppMessage(key(id))).toBe(false);
      answerStateBonus(goal, id, false);
      named();
      expect(kindOf(id)).toBeNull();
      expect(withStateBonusQuestions(appMessagesAttention()).open.find((c) => c.message.condition_key === key(id))?.state_bonus_question?.contradicted).toBe(true);
      answerStateBonus(goal, id, false);
      named();
      expect(kindOf(id)).toBeNull();
      expect(hasOpenAppMessage(key(id))).toBe(false);
    });
  });

  it("is still taken from a question closed by hand, which is not asked again", () => {
    rolledBack(() => {
      const { goal } = install();
      const id = bonusRow(goal);
      settleStateBonuses();
      resolveAppMessagesByHand(key(id));
      settleStateBonuses();
      expect(hasOpenAppMessage(key(id))).toBe(false);
      expect(withStateBonusQuestions(appMessagesAttention()).acknowledged.find((c) => c.condition_key === key(id))?.state_bonus_question?.movement_id).toBe(id);
      answerStateBonus(goal, id, true);
      expect(appMessagesAttention().acknowledged.some((c) => c.condition_key === key(id))).toBe(false);
    });
  });

  it("is refused as a bonus for one an account on file paid", () => {
    rolledBack(() => {
      const { goal, checking } = install();
      const id = insertMovement({ fromAccountId: checking, toAccountId: goal, amount: BONUS, currency: "clp", occurredOn: DAY, note: null, unitsDelta: UNITS, evidence: APP_EVIDENCE });
      expect(() => answerStateBonus(goal, id, true)).toThrow(InputError);
      expect(apvDepositsResponse(goal).deposits[0]).toMatchObject({ movement_id: id, paid_from_account: true, is_bonus: false });
    });
  });
});

describe("a deposit booked from a mail that names no bonus", () => {
  const mail: BrokerNotification = brokerNotification({
    kind: "goal_investment",
    subject: "Invertimos tu depósito",
    message_id: "<vitest-bonus@test>",
    occurred_at: `${DAY}T18:00:00.000Z`,
    amount: BONUS,
    currency: "clp",
    funded_from: "deposit",
    allocations: [{ goal_name: GOAL, fund_name: "Vitest Fund", serie: "APV", apv_regime: "a", amount: BONUS, units: String(UNITS) }],
    executed_on: DAY,
  });
  const send = () => applyBrokerNotifications({ broker: "fintual", notifications: [mail] });

  it("waits for no bank line once it is the bonus, and does again when it is not", () => {
    rolledBack(() => {
      const { goal, checking } = install();
      send();
      const id = apvDepositsResponse(goal).deposits[0]!.movement_id;
      expect(hasOpenAppMessage(key(id))).toBe(true);
      answerStateBonus(goal, id, true);
      single(checking, DAY, -BONUS);
      expect(goalRowsWithTheirLines()).toEqual([]);
      expect(send().written).toBe(0);
      expect(kindOf(id)).toBe("state_bonus");
      answerStateBonus(goal, id, false);
      expect(goalRowsWithTheirLines().map((r) => [r.t.id, r.lines.length])).toEqual([[id, 1]]);
    });
  });
});
