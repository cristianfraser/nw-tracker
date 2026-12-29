/**
 * The problem report (`npm run report`) on whole synthetic installations: run as the person runs it, with
 * marker values in every place a person's own data can be. A marker that reached a line would be in the
 * file, or have the last check refuse it: both fail here, since the file must be there and whole.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { db } from "./db.js";

const ingestDir = path.resolve(import.meta.dirname, "..", "..", "ingest");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zzmarker-problem-report-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Shaped as the values that must not leave: a name, a RUT, an e-mail, a card, a path, an address, an amount. */
const MARKER = "Zzmarker Zzperez 12.345.678-5 zzmarker@example.com 4111 1111 1111 1111 /Users/zzmarker/cartola-zzmarker.pdf https://zzmarker.example/a?rut=1 10.1.2.3 $ 9.876.543";
const MARKER_TRACE = /zz|12\.?345\.?678|example\.com|4111|\/Users\/|10\.1\.2\.3|9\.?876/i;

const SECTIONS = ["App", "Computer", "Setup", "Running now", "Sources", "Runs and queue", "Open conditions", "Documents", "Inbox", "Database", "Server errors on file", "Log server.log", "Log ingest-service.log", "Log client-build.log"];

type Install = { dir: string; database: string; cfraser: string; report: string };

function install(name: string): Install {
  const dir = path.join(root, name);
  const cfraser = path.join(dir, "cfraser");
  fs.mkdirSync(path.join(cfraser, "inbox"), { recursive: true });
  return { dir, cfraser, database: path.join(dir, "data", "app.db"), report: path.join(dir, "report.txt") };
}

function withDatabase(i: Install, change: (copy: Database.Database) => void): void {
  fs.mkdirSync(path.dirname(i.database), { recursive: true });
  db.prepare(`VACUUM INTO ?`).run(i.database);
  const copy = new Database(i.database);
  copy.pragma("foreign_keys = OFF");
  copy.pragma("ignore_check_constraints = ON");
  change(copy);
  copy.close();
}

/**
 * The report's text, asserted only on what no branch changes: which frames, routes and sentences count as
 * published depends on the checkout (`publishedSource.test.ts`). Its checks are those every report must pass.
 */
function reportOf(i: Install): string {
  const { VITEST: _v, VITEST_POOL_ID: _p, VITEST_WORKER_ID: _w, NODE_ENV: _n, CFRASER_INBOX_DIR: _i, ...env } = process.env;
  const run = spawnSync(process.execPath, ["--import", "tsx", "src/report/reportMain.ts", `--out=${i.report}`], {
    cwd: ingestDir,
    encoding: "utf8",
    // Ports nothing of this machine's listens on, whatever tracker it runs.
    env: { ...env, NW_TRACKER_TEST_DB: i.database, CFRASER_CSV_DIR: i.cfraser, PORT: "1", INGEST_SERVICE_PORT: "2" },
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  const text = fs.readFileSync(i.report, "utf8");
  expect([...text.matchAll(/^== (.+)$/gm)].map((m) => m[1])).toEqual(SECTIONS);
  expect(text).not.toMatch(MARKER_TRACE);
  expect(text).not.toContain(os.homedir());
  // A bare word may be one the report writes itself.
  if (/[-.]/.test(os.hostname())) expect(text).not.toContain(os.hostname());
  return text;
}

const sectionOf = (text: string, title: string): string => text.split(`== ${title}\n`)[1]?.split("\n== ")[0] ?? "";

const LOG = [
  `[2096-01-01 -- 10:00:00 (-3)] [runtime-error] GET /api/accounts/${MARKER}: ZzmarkerError: ${MARKER}`,
  `    at zzmarker (/Users/zzmarker/nw-tracker/server/src/zzmarker.ts:1:1)`,
  `[2096-01-01 -- 10:00:01 (-3)] [api] route error: ${MARKER}`,
  `TypeError: Cannot read properties of undefined (reading '${MARKER}')`,
  `    at Object.zzmarker (file:///Users/zzmarker/nw-tracker/server/src/ingestRuns.ts:12:3)`,
  `Error [ZZMARKER_CODE]: ${MARKER}`,
  "    at node:internal/zzmarker:1:1",
  "Traceback (most recent call last):",
  '  File "/Users/zzmarker/nw-tracker/ingest/python/cartola_layout.py", line 33, in zzmarker',
  `ValueError: ${MARKER}`,
  "",
].join("\n");

function personalFiles(i: Install): void {
  fs.writeFileSync(path.join(i.cfraser, "inbox", "Cartola Zzmarker 12345678-5.pdf"), MARKER);
  for (const log of ["server.log", "ingest-service.log", "client-build.log"]) fs.writeFileSync(path.join(i.cfraser, log), LOG);
}

const setupFile = (i: Install, sources: Record<string, { enabled: boolean }>, rut = "12345678-5"): void =>
  fs.writeFileSync(path.join(i.cfraser, "setup.json"), JSON.stringify({ version: 1, rut, sources, fintual: { email: "zzmarker@example.com" }, bcentral: { email: "zzmarker@example.com" }, backups: { enabled: false } }));

// Each test runs the whole command, some of them three times.
describe("the problem report", { timeout: 300_000 }, () => {
  it("says what is wrong, with none of the text beside it", () => {
    const i = install("used");
    setupFile(i, { mail: { enabled: true }, santander: { enabled: true }, racional: { enabled: false } });
    personalFiles(i);
    withDatabase(i, (copy) => {
      for (const table of ["ingest_runs", "app_messages", "runtime_error_signatures", "ingest_documents", "jobs"]) copy.exec(`DELETE FROM ${table}`);
      const step = (label: string, more: object = {}) => ({ label, ok: true, seconds: 1, problems: [MARKER], notices: [MARKER], logged: [MARKER], unit: MARKER, ...more });
      const run = copy.prepare(
        `INSERT INTO ingest_runs (kind, slot_at, status, reason, finished_at, recorded_at, steps_json, units_json, error, santander_note, santander_state_json, progress_json)
         VALUES (@kind, @at, @status, @text, @at, @at, @steps, @text, @text, @text, @text, @text)`
      );
      run.run({
        kind: "nightly", at: "2096-01-01T06:30:00.000Z", status: "failed", text: MARKER,
        steps: JSON.stringify([
          step("fetch Santander", { ok: false, failure_class: { class: "needs_owner", kind: "login_challenge" } }),
          step("Santander movements"),
          step("inbox pipeline", { ok: false, timed_out: true }),
          step("fetch broker e-mail", { ok: false, problems: ["FAILED: Command failed", `${MARKER}: spawnSync pdftotext ENOENT`, MARKER] }),
          step(`cuenta de ${MARKER}`, { ok: false, failure_class: { class: "needs_owner", kind: MARKER } }),
        ]),
      });
      // The newer run is of other steps: each source's last one is its own.
      run.run({ kind: "mail", at: "2096-01-01T09:00:00.000Z", status: "done", text: MARKER, steps: JSON.stringify([step("Transfer mails")]) });
      const message = copy.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', ?, ?, ?)`);
      for (const key of ["late-document:7:cartola:clp:2096-01", "late-document:8:cartola:clp:2096-01", "ingest-notice:inbox-pdf-unplaced:zzmarker", "ingest-notice:zzmarker:1", "broker-fund-name:fintual:Zzmarker", "sync:sbif_usd", "sync:stocks_tokyo", "sync:Zzmarker", "zzmarker-kind:Zzperez", MARKER]) message.run(MARKER, MARKER, key);
      const error = copy.prepare(
        `INSERT INTO runtime_error_signatures (hash, site, error_class, message_norm, sample_message, sample_stack, first_seen, last_seen, count) VALUES (?, ?, ?, ?, ?, ?, '2096-01-01 10:00:00', '2096-01-01 10:00:00', 3)`
      );
      const stack = `SqliteError: ${MARKER}\n    at zzmarker (/Users/zzmarker/nw-tracker/server/src/ingestRuns.ts:44:7)\n    at zz (/Users/zzmarker/zz.ts:1:1)`;
      error.run("0000000000000001", "GET /api/health", "SqliteError[SQLITE_CONSTRAINT_UNIQUE]", MARKER, `UNIQUE constraint failed: ${MARKER}`, stack);
      error.run("0000000000000002", `check-failed:${MARKER}`, `Zzmarker[${MARKER}]`, MARKER, MARKER, MARKER);
      copy.prepare(`INSERT INTO ingest_documents (kind, source_ref, payload_sha256, details_json, applied_at) VALUES ('card.statement', ?, ?, ?, ?), (?, 'x', 'x', 'x', 'x')`).run(MARKER, MARKER, MARKER, MARKER, MARKER);
      copy.prepare(`INSERT INTO jobs (kind, status, lease_ms, enqueued_by, reason, created_at, error, payload_json) VALUES ('ingest.nightly', 'failed', 1, ?, ?, ?, ?, ?), (?, 'queued', 1, 'x', 'x', 'x', 'x', '{}')`).run(MARKER, MARKER, MARKER, MARKER, "{}", MARKER);
      copy.prepare(`INSERT INTO schema_migrations (id) VALUES (?)`).run(MARKER);
    });
    const text = reportOf(i);

    const sources = sectionOf(text, "Sources");
    expect(sources).toContain("santander: on; last run 2096-01-01 06:30 UTC, 2 steps, 1 failed\n  - failed the last time it ran (2096-01-01 06:30 UTC): fetch Santander: needs_owner/login_challenge");
    expect(sources).toContain("mail: on; last run 2096-01-01 09:00 UTC, 1 steps, 0 failed");
    expect(sources).toContain("fetch broker e-mail: unclassified (Command failed; spawnSync pdftotext ENOENT; message withheld)");
    expect(sources).toContain("racional: off; no run recorded");
    expect(sources).toContain("buda: off, never answered; no run recorded");
    expect(sources).toContain("inbox pipeline: stopped at its time limit");
    expect(sources).toContain("(not in this version's list): unclassified");
    expect(sectionOf(text, "Runs and queue")).toContain("nightly: failed 1");
    expect(sectionOf(text, "Runs and queue")).toContain("ingest.nightly: failed 1");
    expect(sectionOf(text, "Open conditions").trim().split("\n").sort()).toEqual([
      "(not in this version's list) 2",
      "broker-fund-name: 1",
      "ingest-notice: 1",
      "ingest-notice:inbox-pdf-unplaced: 1",
      "late-document: 2",
      "sync: 2",
      "sync:sbif_usd 1",
    ]);
    expect(sectionOf(text, "Documents")).toContain("card.statement: 1");
    expect(sectionOf(text, "Documents")).toContain("not placed by any rule: inbox-pdf-unplaced 1");
    expect(sectionOf(text, "Inbox")).toContain("inbox: 1 (1 PDF, 0 spreadsheets)");
    expect(sectionOf(text, "Database")).toContain("waiting for a start: 0");
    expect(sectionOf(text, "Database")).toContain("unknown to this version: 1");
    expect(sectionOf(text, "Database")).toContain("Integrity check:\n  passed");
    const errors = sectionOf(text, "Server errors on file");
    expect(errors).toContain("SqliteError [SQLITE_CONSTRAINT_UNIQUE]: UNIQUE constraint failed: «…»");
    expect(errors).toContain("message withheld\n    in check-failed:, 3 times");
    const log = sectionOf(text, "Log server.log");
    expect(log).toContain("TypeError: Cannot read properties of undefined (reading «…»)");
  });

  it("holds none of a database whose every text is personal", () => {
    const i = install("poisoned");
    personalFiles(i);
    let poisoned = 0;
    withDatabase(i, (copy) => {
      for (const { name } of copy.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all() as { name: string }[]) copy.exec(`DROP TRIGGER "${name}"`);
      for (const { name } of copy.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL`).all() as { name: string }[]) copy.exec(`DROP INDEX "${name}"`);
      for (const { name } of copy.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]) {
        const columns = (copy.prepare(`SELECT name, type, hidden FROM pragma_table_xinfo(?)`).all(name) as { name: string; type: string; hidden: number }[]).filter((c) => c.hidden === 0 && /TEXT|CHAR|CLOB|^$/i.test(c.type));
        if (columns.length === 0) continue;
        poisoned += copy.prepare(`UPDATE "${name}" SET ${columns.map((c) => `"${c.name}" = ? || hex(randomblob(8))`).join(", ")}`).run(...columns.map(() => MARKER)).changes;
      }
      // The rows the report looks at, which the synthetic person may have none of.
      copy.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', ?, ?, ?)`).run(MARKER, MARKER, MARKER);
      copy.prepare(`INSERT INTO ingest_runs (kind, slot_at, status, reason, finished_at, steps_json) VALUES (?, ?, ?, ?, ?, ?)`).run(MARKER, MARKER, MARKER, MARKER, MARKER, JSON.stringify([{ label: MARKER, ok: false, failure_class: MARKER }, MARKER, null]));
    });
    expect(poisoned).toBeGreaterThan(1_000);
    const text = reportOf(i);
    expect(sectionOf(text, "Sources")).toContain("at an unknown time: (not in this version's list): unclassified");
    expect(sectionOf(text, "Database")).toMatch(/waiting for a start: [1-9]/);
  });

  it("is written without a database, and with a setup, a database and a server that do not read", () => {
    const none = install("none");
    const missing = reportOf(none);
    expect(sectionOf(missing, "Database")).toContain("there is no database yet");
    expect(sectionOf(missing, "Setup")).toContain("npm run setup never ran");
    expect(sectionOf(missing, "Running now")).toContain("Server: ");
    // Neither the report nor what it starts made one.
    expect(fs.existsSync(path.dirname(none.database))).toBe(false);
    expect(fs.readdirSync(none.dir).sort()).toEqual(["cfraser", "report.txt"]);

    const broken = install("broken");
    personalFiles(broken);
    setupFile(broken, {}, MARKER);
    fs.mkdirSync(path.dirname(broken.database));
    fs.writeFileSync(broken.database, MARKER.repeat(100));
    const text = reportOf(broken);
    expect(sectionOf(text, "Setup")).toContain("could not be read: ");
    expect(sectionOf(text, "Sources")).toContain("Which are on is not known");
    expect(sectionOf(text, "Database")).toContain("could not be read: Error [ERR_SQLITE_ERROR]");
    expect(fs.readdirSync(path.dirname(broken.database))).toEqual(["app.db"]);
  });

  it("leaves the database and its folder as they were, with the app stopped, running or cut off", () => {
    const i = install("untouched");
    withDatabase(i, (copy) => void copy.pragma("journal_mode = WAL"));
    const folder = path.dirname(i.database);
    const state = () => ({ files: fs.readdirSync(folder), hash: createHash("sha256").update(fs.readFileSync(i.database)).digest("hex") });
    const stopped = state();
    expect(stopped.files).toEqual(["app.db"]);
    expect(sectionOf(reportOf(i), "Database")).toContain("Integrity check:\n  passed");
    expect(state()).toEqual(stopped);

    const app = new Database(i.database);
    app.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', 'x', 'x', 'server-down')`).run();
    const running = state();
    expect(sectionOf(reportOf(i), "Open conditions")).toContain("server-down 1");
    expect(state()).toEqual(running);

    // A write-ahead file whose server is gone, as in a copy of the folder without the shared-memory file.
    const cut = install("cut-off");
    fs.mkdirSync(path.dirname(cut.database));
    for (const suffix of ["", "-wal"]) fs.copyFileSync(`${i.database}${suffix}`, `${cut.database}${suffix}`);
    // What a killed server leaves: the shared-memory file too, which any reader writes its marks in.
    const killed = install("killed");
    fs.mkdirSync(path.dirname(killed.database));
    for (const suffix of ["", "-wal", "-shm"]) fs.copyFileSync(`${i.database}${suffix}`, `${killed.database}${suffix}`);
    app.close();
    const data = () => ["", "-wal"].map((suffix) => createHash("sha256").update(fs.readFileSync(`${killed.database}${suffix}`)).digest("hex"));
    const left = data();
    expect(sectionOf(reportOf(killed), "Open conditions")).toContain("server-down 1");
    expect(data()).toEqual(left);
    expect(fs.readdirSync(path.dirname(killed.database)).sort()).toEqual(["app.db", "app.db-shm", "app.db-wal"]);

    const text = reportOf(cut);
    expect(sectionOf(text, "Database")).toContain("Its last writes are not in these figures");
    expect(fs.readdirSync(path.dirname(cut.database)).sort()).toEqual(["app.db", "app.db-wal"]);
  });
});
