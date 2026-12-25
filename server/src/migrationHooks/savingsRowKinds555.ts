import type { Database as DatabaseType } from "better-sqlite3";
import { writeLogTriggerSql } from "../markInputTriggers.js";
import { reinstallTableTriggersInOrder } from "./tableTriggerReinstall.js";

const LABEL = "migration 555";
const MERGES = "movement_mirror_merges";
const WATCH = ["transfer_movement_id", "out_occurred_on", "in_occurred_on"];

const onSavingsBook = (accountId: string) =>
  `EXISTS (SELECT 1 FROM accounts a JOIN asset_groups g ON g.id = a.asset_group_id WHERE a.id = ${accountId} AND g.slug LIKE '%\\_\\_cuenta_ahorro_vivienda' ESCAPE '\\')`;

/** The kinds of the legs already converted: a foreign one's is its direction; a savings row's, where a person confirmed the pair. */
function stateMergedLegKinds(dbi: DatabaseType): void {
  const confirmed = `NOT EXISTS (SELECT 1 FROM automatic_mirror_rules r WHERE r.transfer_movement_id = ${MERGES}.transfer_movement_id AND r.rule = 'named_counterpart')`;
  for (const [side, kind, end] of [
    ["out", "withdrawal", "from_account_id"],
    ["in", "deposit", "to_account_id"],
  ] as const) {
    const account = `(SELECT m.${end} FROM movements m WHERE m.id = ${MERGES}.transfer_movement_id)`;
    dbi.exec(
      `UPDATE ${MERGES} SET ${side}_flow_kind = '${kind}'
       WHERE ${side}_movement_id IS NOT NULL AND (${side}_currency <> 'clp' OR (${onSavingsBook(account)} AND ${confirmed}))`
    );
  }
}

/**
 * The savings rows already on file, by what proves it: a deposit a person linked to the bank debit that paid it.
 * Interest and the inflation adjustment carry their kind since migration 511. The matcher's own links are guesses
 * and a note is text, so every other row keeps no kind and waits for a person (`savings-row-kinds:<account>`).
 */
export function classifyLinkedSavingsDeposits(dbi: DatabaseType): number {
  return dbi
    .prepare(
      `UPDATE movements SET flow_kind = 'deposit'
       WHERE flow_kind IS NULL AND account_id IS NOT NULL AND amount_minor > 0 AND ${onSavingsBook("movements.account_id")}
         AND EXISTS (SELECT 1 FROM flow_links l WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND l.counterpart_flow_id = movements.flow_id)`
    )
    .run().changes;
}

/** Migration 555. The write log of the merges watches the new columns. */
export function runSavingsRowKinds555(dbi: DatabaseType): void {
  const columns = (dbi.prepare(`SELECT name FROM pragma_table_info(?)`).all(MERGES) as { name: string }[]).map((c) => c.name);
  const name = `write_log_${MERGES}_au`;
  const sql = writeLogTriggerSql(MERGES, columns, WATCH).find((s) => s.startsWith(`CREATE TRIGGER ${name} `));
  if (sql === undefined) throw new Error(`${LABEL}: no builder text for ${name}`);
  reinstallTableTriggersInOrder(dbi, MERGES, { [name]: sql }, LABEL);
  stateMergedLegKinds(dbi);
  classifyLinkedSavingsDeposits(dbi);
}
