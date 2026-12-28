/**
 * What an open condition is made of, item by item, for a raiser that states it (`facts` of
 * `raiseConditionOnce`): a person who closes it by hand acknowledges those items, and it is raised
 * again only when an item outside them is added. One that lost items stays closed; an item that left
 * and comes back is new. The row ends when the code sees the condition end (`resolveAppMessages`),
 * so the next occurrence is raised whatever it holds. A run that failed may state a part of them
 * (`partial`): it adds to what is known and takes nothing away.
 *
 * An acknowledged condition is closed everywhere (the badge, the open list, the triage) and still true:
 * the Activity page lists it apart with its facts ({@link acknowledgedConditions}). The row keeps the
 * title for that, since a closed notification is pruned.
 *
 * A raiser that states no facts has no row here: closed by hand, it comes back on its next occurrence.
 */
import { z } from "zod";
import type { AppMessageAcknowledgedCondition } from "nw-tracker-contracts/dto/sync";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { db } from "./db.js";

const factsSchema = z.array(z.string());

const parseFacts = (conditionKey: string, json: string): string[] => parseJsonWith(factsSchema, json, `condition_facts ${conditionKey}`);

function knownFacts(conditionKey: string): { facts: Set<string>; acknowledged: boolean } | null {
  const row = db.prepare(`SELECT facts_json, acknowledged_at FROM condition_facts WHERE condition_key = ?`).get(conditionKey) as
    | { facts_json: string; acknowledged_at: string | null }
    | undefined;
  if (row === undefined) return null;
  return { facts: new Set(parseFacts(conditionKey, row.facts_json)), acknowledged: row.acknowledged_at != null };
}

/** What the condition was last made of, open or closed by hand; empty when neither. */
export function conditionFactsHeld(conditionKey: string): ReadonlySet<string> {
  return knownFacts(conditionKey)?.facts ?? new Set();
}

/** Whether a person closed the condition knowing every one of `facts`. What it no longer holds is forgotten, unless `partial`. */
export function conditionFactsAcknowledged(conditionKey: string, facts: readonly string[], partial: boolean): boolean {
  const known = knownFacts(conditionKey);
  if (!known?.acknowledged || !facts.every((f) => known.facts.has(f))) return false;
  if (partial) return true;
  const json = JSON.stringify(facts);
  db.prepare(`UPDATE condition_facts SET facts_json = ? WHERE condition_key = ? AND facts_json <> ?`).run(json, conditionKey, json);
  return true;
}

/** What the open condition is made of now; with `partial`, beside what it was already made of. */
export function storeConditionFacts(conditionKey: string, title: string, facts: readonly string[], partial: boolean): void {
  const all = partial ? [...new Set([...(knownFacts(conditionKey)?.facts ?? []), ...facts])] : facts;
  db.prepare(
    `INSERT INTO condition_facts (condition_key, title, facts_json) VALUES (?, ?, ?)
     ON CONFLICT (condition_key) DO UPDATE SET title = excluded.title, facts_json = excluded.facts_json, acknowledged_at = NULL
     WHERE title <> excluded.title OR facts_json <> excluded.facts_json OR acknowledged_at IS NOT NULL`
  ).run(conditionKey, title, JSON.stringify(all));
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

/** Every condition a person closed that its raiser still finds true, the last closed first, with what it holds now. */
export function acknowledgedConditions(): AppMessageAcknowledgedCondition[] {
  const rows = db
    .prepare(`SELECT condition_key, title, facts_json, acknowledged_at FROM condition_facts WHERE acknowledged_at IS NOT NULL ORDER BY acknowledged_at DESC, condition_key`)
    .all() as { condition_key: string; title: string; facts_json: string; acknowledged_at: string }[];
  return rows.map(({ facts_json, ...row }) => ({ ...row, facts: parseFacts(row.condition_key, facts_json) }));
}
