import { afterAll, beforeAll } from "vitest";
import { db } from "../db.js";

/** Empty the job queue (and unlink the ingest runs that point at it) before a test. */
export function clearJobs(): void {
  db.prepare(`UPDATE ingest_runs SET job_id = NULL WHERE job_id IS NOT NULL`).run();
  db.prepare(`DELETE FROM jobs`).run();
}

type Row = Record<string, unknown>;

function insertRows(table: string, rows: Row[]): void {
  for (const row of rows) {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
  }
}

/**
 * For a test file that needs an empty job queue and an empty run table (it empties both around
 * every test): keeps the person's jobs, ingest runs and the messages' job links aside for the
 * file and puts them back after it, so the files that run later in the same fork still find the
 * person's history. Call once at the top of the file.
 */
export function setPersonJobHistoryAside(): void {
  let jobs: Row[] = [];
  let runs: Row[] = [];
  let messageJobs: { id: number; job_id: number }[] = [];
  beforeAll(() => {
    jobs = db.prepare(`SELECT * FROM jobs ORDER BY id`).all() as Row[];
    runs = db.prepare(`SELECT * FROM ingest_runs ORDER BY id`).all() as Row[];
    messageJobs = db.prepare(`SELECT id, job_id FROM app_messages WHERE job_id IS NOT NULL`).all() as { id: number; job_id: number }[];
  });
  afterAll(() => {
    db.transaction(() => {
      db.prepare(`DELETE FROM ingest_runs`).run();
      db.prepare(`DELETE FROM jobs`).run();
      insertRows("jobs", jobs);
      insertRows("ingest_runs", runs);
      const link = db.prepare(`UPDATE app_messages SET job_id = ? WHERE id = ?`);
      for (const m of messageJobs) link.run(m.job_id, m.id);
    })();
  });
}
