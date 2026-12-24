/**
 * Declare a Fintual goal the app does not track yet (`fintualGoalDeclare.ts`): its row in
 * `fintual_goals` and its fund account. The sync names an untracked goal with its id; the fund and
 * the serie are the ones Fintual's own page shows for the goal, and the public serie id is the
 * `fund_serie` of that serie's price series. Report-first: without --apply it prints what it would
 * declare and rolls back. With no arguments it lists the goals on file.
 *
 *   npm run fintual:declare-goal -w nw-tracker-server
 *   npm run fintual:declare-goal -w nw-tracker-server -- --goal=123 --name="Viaje" --fund="Risky Norris" --serie=6 --category=fintual_risky_norris [--rn-proxy] [--apply]
 *   npm run fintual:declare-goal -w nw-tracker-server -- --goal=456 --name="APV" --fund="Risky Norris" --serie=7 --apv=a [--rn-proxy] [--apply]
 */
import { db } from "../src/db.js";
import { declareFintualGoal } from "../src/fintualGoalDeclare.js";
import { fintualGoals } from "../src/fintualGoals.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function main(): void {
  const goalId = arg("goal");
  if (!goalId) {
    const goals = fintualGoals();
    console.log(
      goals.length === 0
        ? "No Fintual goal is tracked."
        : goals.map((g) => `${g.goalId}  ${g.name}  ${g.fundName} (serie ${g.publicSerie})  ${g.importKey}`).join("\n")
    );
    return;
  }
  const name = arg("name");
  const fundName = arg("fund");
  const serie = arg("serie");
  const apv = arg("apv");
  if (!name || !fundName || !serie || !/^\d+$/.test(serie) || (apv !== undefined && apv !== "a" && apv !== "b")) {
    throw new Error('usage: --goal=<id> --name="…" --fund="…" --serie=<public serie id> (--apv=a|b | --category=<leaf kind>) [--rn-proxy] [--apply]');
  }
  const apply = process.argv.includes("--apply");
  try {
    db.transaction(() => {
      const r = declareFintualGoal({
        goalId,
        name,
        fundName,
        publicSerie: Number(serie),
        apvRegime: apv ?? null,
        categorySlug: arg("category") ?? null,
        rnProxy: process.argv.includes("--rn-proxy"),
      });
      console.log(`${r.created ? "declared" : "already on file"}: goal ${r.goalId} → account ${r.accountId} (${r.importKey})`);
      if (!apply) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
    console.log("report only: nothing was written (pass --apply)");
  }
}

main();
