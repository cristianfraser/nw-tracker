import type { Database as DatabaseType } from "better-sqlite3";
import { addCalendarMonths } from "nw-tracker-contracts";
import { CURRENT_MARK_INPUT_SPECS, markInputTriggerSql, writeLogTriggerSql } from "../markInputTriggers.js";

const GAP_COLUMNS = ["account_id", "currency", "from_day", "to_day", "first_missing_month", "last_missing_month", "next_month", "known_from"];
const EARLY_COLUMNS = ["account_id", "before_day", "first_evidence_day"];

/** Migration 597: the change triggers of `card_statement_gaps`, whose rows decide which of a card's days have a value, and of `account_early_history`. */
export function runStatementGaps597(dbi: DatabaseType): void {
  const spec = CURRENT_MARK_INPUT_SPECS.find((s) => s.table === "card_statement_gaps");
  if (!spec) throw new Error("migration 597: no mark trigger spec for card_statement_gaps");
  for (const sql of [
    ...markInputTriggerSql(spec),
    ...writeLogTriggerSql("card_statement_gaps", GAP_COLUMNS, spec.watch),
    ...writeLogTriggerSql("account_early_history", EARLY_COLUMNS, null),
  ]) {
    dbi.exec(sql);
  }
  carryBankGapNotices(dbi);
}

/**
 * The `history-gaps:` notices raised before they stated what they are made of (`historyGapCondition.ts`): the bank months
 * each named become its facts, acknowledged where a person closed it, so none is raised again or unread for them.
 */
export function carryBankGapNotices(dbi: DatabaseType): void {
  const notices = dbi
    .prepare(
      `SELECT condition_key, title, resolved_at, COALESCE(resolved_at, '9999-12-31') AS seen_at FROM app_messages m
       WHERE condition_key LIKE 'history-gaps:%' AND (resolved_at IS NULL OR resolved_by = 'hand')
         AND id = (SELECT MAX(id) FROM app_messages WHERE condition_key = m.condition_key)`
    )
    .all() as { condition_key: string; title: string; resolved_at: string | null; seen_at: string }[];
  const gapsSeen = dbi.prepare(
    `SELECT first_missing_month, last_missing_month FROM bank_history_gaps WHERE account_id = ? AND closed_at IS NULL AND detected_at <= ? ORDER BY from_day`
  );
  const store = dbi.prepare(`INSERT OR IGNORE INTO condition_facts (condition_key, title, facts_json, acknowledged_at) VALUES (?, ?, ?, ?)`);
  for (const n of notices) {
    const facts: string[] = [];
    for (const g of gapsSeen.all(Number(n.condition_key.slice("history-gaps:".length)), n.seen_at) as { first_missing_month: string; last_missing_month: string }[]) {
      for (let m = g.first_missing_month; m <= g.last_missing_month; m = addCalendarMonths(m, 1)) facts.push(`Bank statement ${m}`);
    }
    store.run(n.condition_key, n.title, JSON.stringify(facts), n.resolved_at);
  }
}
