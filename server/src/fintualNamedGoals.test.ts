import { describe, expect, it } from "vitest";
import type { BrokerNotification } from "nw-tracker-contracts";
import { checkingAccountId } from "./checkingCartolaImport.js";
import { accountsMissingPlacement } from "./accountPlacement.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { hasOpenAppMessage } from "./appMessages.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { buildDashboardAccountRow } from "./dashboardAccounts.js";
import { db } from "./db.js";
import { assignDefaultAccountColor } from "./defaultColors.js";
import { declareFintualGoal } from "./fintualGoalDeclare.js";
import { fundGoalsNotEstimated } from "./f22/estimates.js";
import { fintualGoalUnitsFromMovements } from "./fintualGoalUnits.js";
import { ensureFintualNamedGoalAccount, fintualGoalAccountsNamed, fintualGoalNameConditionKey, fintualNamedGoalImportKey } from "./fintualNamedGoals.js";
import { fintualGoalAccountId } from "./fintualWithdrawalPairing.js";
import { insertMovement } from "./movementWrites.js";
import { historyMissingBeforeDay } from "./positionOpeningView.js";
import { brokerNotification, fintualRetiroPaid } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

/** A goal no account carries: closed before the oldest document, known only by its withdrawals' mails. */
const GOAL = "Vitest Meta Añeja";
const GOAL_ID = "99990511";
const NUMBER = "9990511001";

class Rollback extends Error {}

function rolledBack<T>(body: () => T): T {
  let out: T | undefined;
  try {
    db.transaction(() => {
      // The retiro mails print the corriente's number.
      db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ? AND currency = 'clp'`).run(checkingAccountId());
      db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'santander', ?, 'clp')`).run(checkingAccountId(), NUMBER);
      out = body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
  return out as T;
}

const send = (notifications: BrokerNotification[]) => applyBrokerNotifications({ broker: "fintual", notifications });
const counts = () => db.prepare(`SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM movements) AS movements`).get();

/** What Fintual's mails of a goal's last weeks look like: money in, a move inside Fintual, a retiro to the bank, the rest returned. */
const story = (): BrokerNotification[] => [
  brokerNotification({ kind: "deposit", subject: "Recibimos tu depósito", occurred_at: "2097-03-02T20:00:00Z", amount: 700_000, currency: "clp", message_id: "<vitest-named-deposit@test>" }),
  fintualRetiroPaid({ goal: GOAL, amount_clp: 150_000, units: "101.2500", at: "2097-03-09T15:00:00Z", paid_to: "broker_balance", message_id: "<vitest-named-internal@test>" }),
  fintualRetiroPaid({ goal: GOAL, amount_clp: 300_000, units: "202.5000", at: "2097-03-16T15:00:00Z", destination_account: NUMBER, message_id: "<vitest-named-bank@test>" }),
  brokerNotification({ kind: "cash_returned", subject: "Devolvimos tu saldo", occurred_at: "2097-03-23T15:00:00Z", goal_name: GOAL, amount: 150_000, currency: "clp", message_id: "<vitest-named-returned@test>" }),
];

describe("a Fintual goal a mail names before anything else knows it", () => {
  it("books the deposit, the move inside Fintual, the retiro to the bank and the balance returned, on an account created by the goal's name", () => {
    rolledBack(() => {
      expect(fintualGoalAccountId(GOAL)).toBeNull();
      const before = counts() as { accounts: number; movements: number };
      const first = send(story());
      expect(first.planned.map((r) => [r.kind, r.state, r.code])).toEqual([
        ["deposit", "new", undefined],
        ["withdrawal_paid", "creates_account", undefined],
        ["withdrawal_paid", "creates_account", undefined],
        ["cash_returned", "creates_account", undefined],
      ]);
      expect(first.written).toBe(4);
      expect((counts() as { movements: number }).movements).toBe(before.movements + 4);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE import_key LIKE 'import:fintual|goal-name=%'`).get()).toEqual({ n: 1 });

      // One account, found by the name however the mail spells it.
      const goal = fintualGoalAccountId("  vitest META anejá ");
      expect(goal).not.toBeNull();
      expect(db.prepare(`SELECT name, import_key FROM accounts WHERE id = ?`).get(goal)).toEqual({ name: GOAL, import_key: fintualNamedGoalImportKey(GOAL) });
      // In the net-worth tree with a colour, as every created account: the next boot refuses one that is not placed.
      expect(accountsMissingPlacement().filter((m) => m.accountId === goal)).toEqual([]);
      expect(db.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).get(goal)).toEqual({ color_rgb: expect.stringMatching(/^\d+,\d+,\d+$/) });
      expect(accountWithRoleOptional("fintual_goal", GOAL_ID)).toBeNull();
      const out = db
        .prepare(`SELECT occurred_on, amount_minor, units_delta, to_account_id FROM movements WHERE from_account_id = ? ORDER BY occurred_on`)
        .all(goal) as { occurred_on: string; amount_minor: number; units_delta: number | null; to_account_id: number }[];
      expect(out.map((m) => [m.occurred_on.slice(0, 10), m.amount_minor])).toEqual([["2097-03-09", 150_000], ["2097-03-16", 300_000], ["2097-03-23", 150_000]]);
      // The cuotas each retiro's mail printed; the returned balance never bought any.
      expect(out.map((m) => (m.units_delta == null ? null : Number(m.units_delta)))).toEqual([101.25, 202.5, null]);
      expect(out[1]!.to_account_id).toBe(checkingAccountId());
      expect(out[2]!.to_account_id).toBe(checkingAccountId());

      // No fund, no price: the account has no value and says its history is missing, and the dashboard reads.
      expect(historyMissingBeforeDay(goal!)).toBe("2097-03-09");
      expect(buildDashboardAccountRow(goal!, "clp")).toMatchObject({ current_value: null, history_missing_before: "2097-03-09" });

      const again = counts();
      const second = send(story());
      expect(second.written).toBe(0);
      expect(second.planned.map((r) => r.state)).toEqual(["duplicate", "duplicate", "duplicate", "duplicate"]);
      expect(counts()).toEqual(again);
    });
  });

  it("takes the goal's key when Fintual's read declares the goal of that name, keeping its movements", () => {
    rolledBack(() => {
      send(story());
      const goal = fintualGoalAccountId(GOAL)!;
      const movements = () => db.prepare(`SELECT id, amount_minor, units_delta FROM movements WHERE ? IN (from_account_id, to_account_id) ORDER BY id`).all(goal);
      const before = movements();
      const accounts = (counts() as { accounts: number }).accounts;
      // Known by name only, the year's fund-redemption estimate names it instead of leaving it out in silence.
      expect(fundGoalsNotEstimated(2097)).toEqual([{ accountId: goal, accountName: GOAL, firstDay: "2097-03-09" }]);
      expect(fundGoalsNotEstimated(2096)).toEqual([]);
      const color = () => db.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).pluck().get(goal);
      // On some other default, so that the re-key shows it deals the colour again.
      db.prepare(`UPDATE accounts SET color_rgb = '1,1,1', default_color_rgb = '1,1,1' WHERE id = ?`).run(goal);
      const declared = declareFintualGoal({ goalId: GOAL_ID, name: "Vitest meta añeja", fundName: "Vitest Fund", publicSerie: 990511, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false });
      expect(declared).toMatchObject({ accountId: goal, importKey: `import:fintual|goal=${GOAL_ID}`, created: true });
      // Its colour is the one of a goal declared from the start.
      const colorDeclared = color();
      expect(colorDeclared).not.toBe("1,1,1");
      expect(assignDefaultAccountColor(db, goal)).toBe(colorDeclared);
      expect((counts() as { accounts: number }).accounts).toBe(accounts);
      expect(accountWithRoleOptional("fintual_goal", GOAL_ID)).toBe(goal);
      expect(movements()).toEqual(before);
      expect(fundGoalsNotEstimated(2097)).toEqual([]);
      // Declared, it is a goal like any other: its ledger must add up (a withdrawal that states cuotas with no
      // deposit on file throws), and these withdrawals state none, so it holds none.
      expect(fintualGoalUnitsFromMovements(goal)).toBeNull();
      insertMovement({ accountId: goal, amount: -1000, currency: "clp", occurredOn: "2097-03-20", note: "vitest retiro with cuotas", unitsDelta: -1.5, flowKind: "withdrawal", evidence: APP_EVIDENCE });
      expect(() => fintualGoalUnitsFromMovements(goal)).toThrow(/more out than in/);
      expect(historyMissingBeforeDay(goal)).toBeNull();
      // The next mail of the goal finds the same account.
      expect(fintualGoalAccountId(GOAL)).toBe(goal);
    });
  });

  it("refuses a name a tracked goal goes by while its account is called otherwise: no second account of that goal", () => {
    rolledBack(() => {
      declareFintualGoal({ goalId: GOAL_ID, name: GOAL, fundName: "Vitest Fund", publicSerie: 990511, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false });
      db.prepare(`UPDATE accounts SET name = 'Vitest other title' WHERE import_key = ?`).run(`import:fintual|goal=${GOAL_ID}`);
      const details = send([story()[1]!, story()[2]!]);
      expect(details.planned.map((r) => [r.state, r.code])).toEqual([["manual", "goal_name_unconfirmed"], ["manual", "goal_name_unconfirmed"]]);
      expect(details.written).toBe(0);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE import_key LIKE 'import:fintual|goal-name=%'`).get()).toEqual({ n: 0 });
    });
  });

  it("refuses a name two goal accounts carry, with a condition, and books nothing by it", () => {
    rolledBack(() => {
      const one = ensureFintualNamedGoalAccount(GOAL);
      const group = db.prepare(`SELECT asset_group_id AS id FROM accounts WHERE id = ?`).get(one) as { id: number };
      db.prepare(`INSERT INTO accounts (asset_group_id, name, import_key) VALUES (?, ?, 'import:fintual|goal-name=vitest twin')`).run(group.id, GOAL.toUpperCase());
      expect(fintualGoalAccountsNamed(GOAL)).toHaveLength(2);
      expect(fintualGoalAccountId(GOAL)).toBeNull();
      const before = counts();
      const details = send([story()[2]!]);
      expect(details.planned.map((r) => [r.state, r.code])).toEqual([["manual", "goal_name_ambiguous"]]);
      expect(details.written).toBe(0);
      expect(counts()).toEqual(before);
      expect(hasOpenAppMessage(fintualGoalNameConditionKey(GOAL))).toBe(true);
    });
  });
});
