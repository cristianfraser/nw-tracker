/**
 * One Fintual goal under several printed names (`fintual_goal_names`, `fintualNamedGoals.ts`): what a
 * source teaches, what the person confirms once, and what waits. Rolled back, on days of 2097.
 */
import { describe, expect, it } from "vitest";
import type { FundTransaction } from "nw-tracker-contracts";
import { hasOpenAppMessage, resolveAppMessages } from "./appMessages.js";
import { applyBrokerNotifications } from "./brokerNotificationsApply.js";
import { db } from "./db.js";
import { importFintualCertificado } from "./fintualCertImport.js";
import { declareFintualGoal, FintualGoalNamesakeError } from "./fintualGoalDeclare.js";
import { confirmFintualGoalName, ensureFintualNamedGoalAccount, fintualGoalAccountsNamed, fintualGoalNameConditionKey, learnFintualGoalName, unconfirmedNamesakesOfGoal } from "./fintualNamedGoals.js";
import { rolledBack } from "./ingestReceiver.js";
import { insertMovement } from "./movementWrites.js";
import { brokerNotification } from "./test/brokerNotificationFixtures.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

const GOAL = "Vitest Faro Austral";
const PRINTED = "Vitest Faro Austral Plan'B";
const GOAL_ID = "990099001";
const PESOS = 4_321_987;

const declare = (o: { goalId?: string; name?: string } = {}) =>
  declareFintualGoal({ goalId: GOAL_ID, name: GOAL, fundName: "Vitest Fund", publicSerie: 990099, apvRegime: null, categorySlug: "fintual_risky_norris", rnProxy: false, ...o });
const investment = (name: string) =>
  brokerNotification({
    kind: "goal_investment",
    subject: "Invertimos tu depósito",
    occurred_at: "2097-03-13T16:00:00.000Z",
    amount: PESOS,
    currency: "clp",
    funded_from: "broker_balance",
    executed_on: "2097-03-13",
    allocations: [{ goal_name: name, fund_name: "Vitest Fund", serie: "A", apv_regime: null, amount: PESOS, units: "55.5555" }],
  });
const send = (name = PRINTED) => applyBrokerNotifications({ broker: "fintual", notifications: [investment(name)] });
const accounts = () => (db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE import_key LIKE 'import:fintual|goal%'`).get() as { n: number }).n;
const asks = (name = PRINTED) => hasOpenAppMessage(fintualGoalNameConditionKey(name));
const cert = (o: Partial<FundTransaction> = {}): FundTransaction => ({
  date: "2097-03-14", investment: { id: GOAL_ID, name: PRINTED }, medio: null, clp_in: PESOS, clp_out: 0, units_in: 55.5555, units_out: 0, unit_value: null, ...o,
});

describe("a mail that names a tracked goal by another name", () => {
  it("waits for the person with a condition that says what to run, and once confirmed is the row on file", () => {
    rolledBack(() => {
      const { accountId } = declare();
      const onFile = insertMovement({ accountId, amount: PESOS, currency: "clp", occurredOn: "2097-03-10", note: "vitest on file", unitsDelta: 55.5555, evidence: APP_EVIDENCE });
      const before = accounts();
      const held = send();
      expect(held.planned.map((r) => [r.state, r.code])).toEqual([["manual", "goal_name_unconfirmed"]]);
      const { body } = db.prepare(`SELECT body FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(fintualGoalNameConditionKey(PRINTED)) as { body: string };
      expect(body).toContain(`--name='Vitest Faro Austral Plan'\\''B' --goal=${GOAL_ID} --apply`);

      confirmFintualGoalName(PRINTED, GOAL_ID);
      expect(asks()).toBe(false);
      expect(send().planned).toMatchObject([{ state: "duplicate", detail: `already in the ledger as movement ${onFile}` }]);
      expect(accounts()).toBe(before);
    });
  });

  it("creates its account when the person says it is a goal of its own, and a new answer replaces that one", () => {
    rolledBack(() => {
      const { accountId } = declare();
      confirmFintualGoalName(PRINTED, null);
      confirmFintualGoalName(PRINTED, GOAL_ID);
      expect(fintualGoalAccountsNamed(PRINTED)).toEqual([accountId]);
      confirmFintualGoalName(PRINTED, null);
      expect(send().planned.map((r) => r.state)).toEqual(["creates_account"]);
      expect(() => confirmFintualGoalName(PRINTED, GOAL_ID)).toThrow(/Two ledgers of one goal are not joined here/);
    });
  });

  it("learns the name a source prints beside the goal's id, never one filed on it by its words", () => {
    rolledBack(() => {
      const { accountId } = declare();
      importFintualCertificado([cert({ investment: { id: "990099777", name: PRINTED } })], { maxMonth: "2099-12" });
      expect(fintualGoalAccountsNamed(PRINTED)).toEqual([]);
      importFintualCertificado([cert()], { maxMonth: "2099-12" });
      expect(fintualGoalAccountsNamed(PRINTED)).toEqual([accountId]);
      expect(send().planned.map((r) => r.state)).toEqual(["duplicate"]);
    });
  });

  it("a name two goals are printed under is refused", () => {
    rolledBack(() => {
      declare();
      declare({ goalId: "990099002", name: "Vitest Otra Orilla" });
      learnFintualGoalName(GOAL_ID, PRINTED, "goals_read");
      learnFintualGoalName("990099002", PRINTED, "goals_read");
      expect(send().planned.map((r) => r.code)).toEqual(["goal_name_ambiguous"]);
      expect(() => confirmFintualGoalName(PRINTED, GOAL_ID)).toThrow(/Fintual prints/);
    });
  });
});

describe("a goal declared after its mails created an account under another name", () => {
  it("is held until the person says whose name it is, then takes that account, and its certificado adds nothing", () => {
    rolledBack(() => {
      send();
      const [waiting] = fintualGoalAccountsNamed(PRINTED);
      const before = accounts();
      expect(() => declare()).toThrow(FintualGoalNamesakeError);
      expect(accounts()).toBe(before);
      confirmFintualGoalName(PRINTED, GOAL_ID);
      expect(declare()).toMatchObject({ accountId: waiting, created: true });
      expect(accounts()).toBe(before);
      expect(importFintualCertificado([cert()], { maxMonth: "2099-12" })).toMatchObject({ matched: 1, missing: [], held: [] });
      expect(send().planned.map((r) => r.state)).toEqual(["duplicate"]);
    });
  });

  it("asks about an account of an unlike name only while no account waits under the goal's own", () => {
    rolledBack(() => {
      const old = ensureFintualNamedGoalAccount("Vitest Nombre Viejo");
      expect(unconfirmedNamesakesOfGoal(GOAL_ID, GOAL).map((a) => a.id)).toContain(old);
      expect(unconfirmedNamesakesOfGoal(GOAL_ID, GOAL, new Set(["vitest nombre viejo"])).map((a) => a.id)).not.toContain(old);
      ensureFintualNamedGoalAccount(GOAL);
      expect(unconfirmedNamesakesOfGoal(GOAL_ID, GOAL)).toEqual([]);
    });
  });

  it("a certificado row whose pesos and cuotas stand on that account is held, not added", () => {
    rolledBack(() => {
      send("Vitest Nombre Viejo");
      const [old] = fintualGoalAccountsNamed("Vitest Nombre Viejo");
      confirmFintualGoalName("Vitest Nombre Viejo", null);
      declare();
      resolveAppMessages(fintualGoalNameConditionKey("Vitest Nombre Viejo"));
      const r = importFintualCertificado([cert({ investment: { id: GOAL_ID, name: GOAL } }), cert({ date: "2097-06-14", investment: { id: GOAL_ID, name: GOAL } })], { maxMonth: "2099-12" });
      expect(r.held).toMatchObject([{ accountId: old, ymd: "2097-03-14" }]);
      expect(r.missing).toMatchObject([{ ymd: "2097-06-14" }]);
      expect(asks("Vitest Nombre Viejo")).toBe(true);
    });
  });
});
