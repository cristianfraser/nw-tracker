/**
 * Say once whose name a Fintual goal's name is (`confirmFintualGoalName`, `fintualNamedGoals.ts`): a mail
 * prints one that may be another name of a tracked goal, and `fintual-goal-name:<name>` in «Needs
 * attention» asks. Report-first: without --apply it checks the answer and rolls back. With no
 * arguments it lists the names on file.
 *
 *   npm run fintual:goal-name -w nw-tracker-server
 *   npm run fintual:goal-name -w nw-tracker-server -- --name='Viaje APV' --goal=123 [--apply]
 *   npm run fintual:goal-name -w nw-tracker-server -- --name='Viaje largo' --own [--apply]
 */
import { db } from "../src/db.js";
import { confirmFintualGoalName } from "../src/fintualNamedGoals.js";

function arg(name: string): string | undefined {
  const p = process.argv.find((a) => a.startsWith(`--${name}=`));
  return p ? p.slice(name.length + 3) : undefined;
}

class Rollback extends Error {}

function main(): void {
  const name = arg("name");
  const goalId = arg("goal");
  const own = process.argv.includes("--own");
  if (name === undefined && goalId === undefined && !own) {
    const rows = db.prepare(`SELECT name, goal_id, source FROM fintual_goal_names ORDER BY goal_id, name_key`).all() as { name: string; goal_id: string | null; source: string }[];
    console.log(rows.length === 0 ? "No Fintual goal has another name on file." : rows.map((r) => `${r.goal_id ?? "a goal of its own"}  ${r.name}  (${r.source})`).join("\n"));
    return;
  }
  if (!name || (goalId === undefined) !== own) throw new Error("usage: --name='…' (--goal=<goal id> | --own) [--apply]");
  try {
    db.transaction(() => {
      confirmFintualGoalName(name, goalId ?? null);
      console.log(own ? `«${name}» is a goal of its own` : `«${name}» is a name of goal ${goalId}`);
      if (!process.argv.includes("--apply")) throw new Rollback();
    })();
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
    console.log("report only: nothing was written (pass --apply)");
  }
}

main();
