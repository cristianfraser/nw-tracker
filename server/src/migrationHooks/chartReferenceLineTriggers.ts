import type { Database as DatabaseType } from "better-sqlite3";

const LOG = `INSERT INTO mark_input_changes (source, account_id, raw_date, kind) VALUES ('chart_reference_lines', NULL, NULL, 'write');`;

/**
 * Migration 471: the new table's write-log triggers, as `writeLogTriggerSql` built them then
 * (`triggersCurrent.test.ts` compares the text). Pure: no `db` import.
 */
export function installChartReferenceLineTriggers(dbi: DatabaseType): void {
  dbi.exec(`CREATE TRIGGER write_log_chart_reference_lines_ai AFTER INSERT ON chart_reference_lines BEGIN\n  ${LOG}\nEND`);
  dbi.exec(`CREATE TRIGGER write_log_chart_reference_lines_ad AFTER DELETE ON chart_reference_lines BEGIN\n  ${LOG}\nEND`);
  dbi.exec(
    `CREATE TRIGGER write_log_chart_reference_lines_au AFTER UPDATE ON chart_reference_lines WHEN (OLD."id" IS NOT NEW."id" OR OLD."surface" IS NOT NEW."surface" OR OLD."currency" IS NOT NEW."currency" OR OLD."amount_minor" IS NOT NEW."amount_minor") BEGIN\n  ${LOG}\nEND`
  );
}
