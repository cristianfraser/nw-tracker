/**
 * What an open condition is made of, item by item, for a raiser that states it (`facts` of
 * `raiseConditionOnce`): a person who closes it by hand acknowledges those items, and it is raised
 * again only when an item outside them is added. One that lost items stays closed; an item that left
 * and comes back is new. The row ends when the code sees the condition end (`resolveAppMessages`),
 * so the next occurrence is raised whatever it holds. A run that failed may state a part of them
 * (`partial`): it adds to what is known and takes nothing away.
 *
 * A raiser that states no facts has no row here: closed by hand, it comes back on its next occurrence.
 */
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "./db.js";

const factsSchema = z.array(z.string());

function knownFacts(conditionKey: string): { facts: Set<string>; acknowledged: boolean } | null {
  const row = db.prepare(`SELECT facts_json, acknowledged_at FROM condition_facts WHERE condition_key = ?`).get(conditionKey) as
    | { facts_json: string; acknowledged_at: string | null }
    | undefined;
  if (row === undefined) return null;
  return { facts: new Set(parseJsonWith(factsSchema, row.facts_json, `condition_facts ${conditionKey}`)), acknowledged: row.acknowledged_at != null };
}

/** Whether a person closed the condition knowing every one of `facts`. What it no longer holds is forgotten, unless `partial`. */
export function conditionFactsAcknowledged(conditionKey: string, facts: readonly string[], partial: boolean): boolean {
  const known = knownFacts(conditionKey);
  if (!known?.acknowledged || !facts.every((f) => known.facts.has(f))) return false;
  if (partial) return true;
  db.prepare(`UPDATE condition_facts SET facts_json = ? WHERE condition_key = ?`).run(JSON.stringify(facts), conditionKey);
  return true;
}

/** What the open condition is made of now; with `partial`, beside what it was already made of. */
export function storeConditionFacts(conditionKey: string, facts: readonly string[], partial: boolean): void {
  const all = partial ? [...new Set([...(knownFacts(conditionKey)?.facts ?? []), ...facts])] : facts;
  db.prepare(
    `INSERT INTO condition_facts (condition_key, facts_json) VALUES (?, ?)
     ON CONFLICT (condition_key) DO UPDATE SET facts_json = excluded.facts_json, acknowledged_at = NULL`
  ).run(conditionKey, JSON.stringify(all));
}

export function acknowledgeConditionFacts(conditionKey: string): void {
  db.prepare(`UPDATE condition_facts SET acknowledged_at = datetime('now') WHERE condition_key = ?`).run(conditionKey);
}

export function forgetConditionFacts(conditionKey: string): void {
  db.prepare(`DELETE FROM condition_facts WHERE condition_key = ?`).run(conditionKey);
}

/** The acknowledged conditions whose key starts with `prefix`: closed, and still to be ended by their raiser. */
export function acknowledgedConditionKeys(prefix: string): string[] {
  const rows = db
    .prepare(`SELECT condition_key FROM condition_facts WHERE acknowledged_at IS NOT NULL AND substr(condition_key, 1, length(?)) = ?`)
    .all(prefix, prefix) as { condition_key: string }[];
  return rows.map((r) => r.condition_key);
}
