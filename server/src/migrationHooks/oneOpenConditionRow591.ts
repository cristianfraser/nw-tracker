import type { Database as DatabaseType } from "better-sqlite3";

/**
 * Migration 591: the server and scripts of before it insert a row each time a condition is raised, and a deploy rolled
 * back runs them on this schema. The index would refuse that insert (a failed run's own report among them), so the row
 * still open becomes a log first. The code of 591 updates the open row and never reaches this.
 */
export function runOneOpenConditionRow591(dbi: DatabaseType): void {
  dbi.exec(`CREATE TRIGGER app_messages_one_open_condition_bi BEFORE INSERT ON app_messages
    WHEN NEW.kind = 'notification' AND NEW.condition_key IS NOT NULL AND NEW.resolved_at IS NULL BEGIN
    UPDATE app_messages SET kind = 'log', condition_key = NULL, read_at = NULL
      WHERE kind = 'notification' AND condition_key = NEW.condition_key AND resolved_at IS NULL;
  END`);
}
