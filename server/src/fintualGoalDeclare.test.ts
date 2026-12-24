import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { accountWithRoleOptional } from "./accountRoles.js";
import { fintualCertGoalImportKeyById, matchFintualCertificadoInvestment } from "./fintualCertV2.js";
import { declareFintualGoal, type FintualGoalDeclaration } from "./fintualGoalDeclare.js";
import { fintualGoalById, fintualGoalBySeriesKey, riskyNorrisProxySeriesKeys } from "./fintualGoals.js";

class Rollback extends Error {}

/** Runs `body` in a transaction that is always rolled back: the goal and its account never stay. */
function rolledBack(body: () => void): void {
  try {
    db.transaction(() => {
      body();
      throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const GOAL: FintualGoalDeclaration = {
  goalId: "990077001",
  name: "Vitést Viaje Largo",
  fundName: "Vitest Fund",
  publicSerie: 990077,
  apvRegime: null,
  categorySlug: "fintual_risky_norris",
  rnProxy: false,
};

describe("declareFintualGoal", () => {
  it("writes the goal's row and its account, whose keyed import key gives the role", () => {
    rolledBack(() => {
      const r = declareFintualGoal(GOAL);
      expect(r).toMatchObject({ created: true, importKey: `import:fintual|goal=${GOAL.goalId}` });
      expect(accountWithRoleOptional("fintual_goal", GOAL.goalId)).toBe(r.accountId);
      expect(fintualCertGoalImportKeyById(GOAL.goalId)).toBe(r.importKey);
      const goal = fintualGoalById(GOAL.goalId);
      expect(goal).toMatchObject({ seriesKey: `fintual_goal_${GOAL.goalId}`, publicSerie: GOAL.publicSerie, apv: false });
      expect(fintualGoalBySeriesKey(goal!.seriesKey)?.goalId).toBe(GOAL.goalId);
      expect(riskyNorrisProxySeriesKeys().has(goal!.seriesKey)).toBe(false);
      const account = db.prepare(`SELECT name, fund_series_key FROM accounts WHERE id = ?`).get(r.accountId) as {
        name: string;
        fund_series_key: string | null;
      };
      expect(account).toEqual({ name: GOAL.name, fund_series_key: goal!.seriesKey });
      // A certificado row of an earlier investment of the goal is found by the name's words.
      expect(matchFintualCertificadoInvestment("990077999", "viaje LARGO vitest 2019")).toBe(r.importKey);
    });
    expect(fintualGoalById(GOAL.goalId)).toBeNull();
  });

  it("changes nothing the second time, and refuses other facts for a goal on file", () => {
    rolledBack(() => {
      const first = declareFintualGoal(GOAL);
      expect(declareFintualGoal(GOAL)).toEqual({ ...first, created: false });
      expect(() => declareFintualGoal({ ...GOAL, publicSerie: 990078 })).toThrow(/on file with another publicSerie/);
    });
  });

  it("an APV goal takes its régimen's kind and leaf, and a goal states one of the two", () => {
    rolledBack(() => {
      declareFintualGoal({ ...GOAL, apvRegime: "b", categorySlug: null, rnProxy: true });
      expect(fintualGoalById(GOAL.goalId)).toMatchObject({ categorySlug: "apv_b", apvLeafSlug: "retirement_apv_b__apv", apv: true });
      expect(riskyNorrisProxySeriesKeys().has(`fintual_goal_${GOAL.goalId}`)).toBe(true);
    });
    expect(() => declareFintualGoal({ ...GOAL, apvRegime: "a" })).toThrow(/one of the two/);
    expect(() => declareFintualGoal({ ...GOAL, categorySlug: null })).toThrow(/one of the two/);
  });

  it("the role follows the import key: moved off the keyed form, the account is no goal's", () => {
    rolledBack(() => {
      const r = declareFintualGoal(GOAL);
      db.prepare(`UPDATE accounts SET import_key = ? WHERE id = ?`).run("vitest:not-a-goal", r.accountId);
      expect(accountWithRoleOptional("fintual_goal", GOAL.goalId)).toBeNull();
    });
  });
});
