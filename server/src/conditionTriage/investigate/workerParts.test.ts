/**
 * The worker's guards and tools (docs/condition-triage-plan.md §1.3–§1.4, §1.7): the read-only SQL
 * tool over a reproduction, the CLI's answer and time limit, the deny rules, and the refusals before
 * any database opens. Each on its own temporary files; no fixture rows.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { claudeArgs, cliEnvironment, denySettings } from "../../../scripts/conditionTriage/claudeCall.js";
import { assertNoPersonalFiles, assertWorkDatabase, unrecordedMigrations } from "../../../scripts/conditionTriage/guards.js";
import { cliModelRunner, readCliAnswer } from "../../../scripts/conditionTriage/modelRunner.js";
import { handleMessage, runTool } from "../../../scripts/conditionTriage/sqlMcp.js";

let dir = "";

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-parts-"));
  fs.mkdirSync(path.join(dir, "work"));
  const repro = new Database(path.join(dir, "work", "repro-1.db"));
  repro.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600) INSERT INTO t SELECT i, 'x' FROM n;`);
  repro.exec(`CREATE TABLE schema_migrations (id TEXT PRIMARY KEY); INSERT INTO schema_migrations VALUES ('001_a.sql');`);
  repro.close();
  fs.writeFileSync(path.join(dir, "work", "other.db"), "");
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the SQL tool", () => {
  const work = () => path.join(dir, "work");

  it("answers one read-only statement, at most 500 rows", () => {
    const out = parseJsonWith(
      z.object({ rows: z.array(z.unknown()), truncated: z.boolean() }),
      runTool(work(), "sql", { database: "repro-1.db", query: "SELECT id FROM t ORDER BY id" }),
      "sql answer"
    );
    expect(out.rows).toHaveLength(500);
    expect(out.truncated).toBe(true);
    expect(runTool(work(), "schema", { database: "repro-1.db", table: "t" })).toContain("CREATE TABLE t");
  });

  it.each([
    ["a write", { database: "repro-1.db", query: "DELETE FROM t" }, /read-only/],
    ["an attach", { database: "repro-1.db", query: "ATTACH DATABASE 'x.db' AS x" }, /refused/],
    ["a pragma", { database: "repro-1.db", query: "PRAGMA table_info(t)" }, /refused/],
    ["two statements", { database: "repro-1.db", query: "SELECT 1; SELECT 2" }, /more than one statement/],
    ["another file", { database: "other.db", query: "SELECT 1" }, /repro-<n>\.db/],
    ["a path", { database: "../repro-1.db", query: "SELECT 1" }, /repro-<n>\.db/],
  ])("refuses %s", (_what, args, message) => {
    expect(() => runTool(work(), "sql", args)).toThrow(message);
  });

  it("speaks MCP: initialize, list, a call, a refusal as a tool error", () => {
    expect(handleMessage(work(), JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }))?.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "triage" },
    });
    expect(handleMessage(work(), JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
    const list = handleMessage(work(), JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    expect((list?.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toEqual(["sql", "schema"]);
    const refused = handleMessage(
      work(),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sql", arguments: { database: "repro-1.db", query: "DROP TABLE t" } } })
    );
    expect(refused?.result).toMatchObject({ isError: true });
  });
});

describe("the worker's refusals", () => {
  it("refuses a checkout holding personal files", () => {
    const checkout = fs.mkdtempSync(path.join(dir, "checkout-"));
    expect(() => assertNoPersonalFiles(checkout)).not.toThrow();
    fs.writeFileSync(path.join(checkout, ".env"), "");
    expect(() => assertNoPersonalFiles(checkout)).toThrow(/\.env/);
  });

  it("opens only copies in the work folder, never the live database", () => {
    const outside = path.join(dir, "outside.db");
    fs.writeFileSync(outside, "");
    const live = path.join(dir, "work", "nw-tracker.db");
    fs.writeFileSync(live, "");
    expect(assertWorkDatabase(path.join(dir, "work", "repro-1.db"), dir, path.join(dir, "missing.db"))).toBe(fs.realpathSync(path.join(dir, "work", "repro-1.db")));
    expect(() => assertWorkDatabase(outside, dir, live)).toThrow(/not in the triage's work folder/);
    expect(() => assertWorkDatabase(live, dir, live)).toThrow(/live database/);
  });

  it("names the migrations a work copy has not recorded", () => {
    const migrations = fs.mkdtempSync(path.join(dir, "migrations-"));
    fs.writeFileSync(path.join(migrations, "001_a.sql"), "");
    fs.writeFileSync(path.join(migrations, "002_b.sql"), "");
    expect(unrecordedMigrations(path.join(dir, "work", "repro-1.db"), migrations)).toEqual(["002_b.sql"]);
  });
});

describe("the CLI call", () => {
  it("passes the flags of §1.4 and denies the owner's files", () => {
    const args = claudeArgs({ prompt: "p", schema: "{}", model: "opus", mcpConfig: "/m.json", settings: "/s.json" });
    expect(args).toEqual(expect.arrayContaining(["--output-format", "json", "--strict-mcp-config", "--permission-mode", "dontAsk", "--max-turns", "30"]));
    expect(args).not.toContain("--bare");
    expect(args).not.toContain("--add-dir");
    expect(denySettings(["/Users/owner/nw-tracker"]).permissions.deny).toEqual(expect.arrayContaining(["Read(//Users/owner/nw-tracker/**)", "Read(**/.env)", "Read(**/cfraser/**)"]));
    expect(() => denySettings(["relative"])).toThrow(/not absolute/);
  });

  it("hands the CLI the token and never an API key", () => {
    const env = cliEnvironment({ CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "a", PATH: "/bin" });
    expect(env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" });
    expect(() => cliEnvironment({ ANTHROPIC_API_KEY: "k" })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it.each([
    ["a structured answer", JSON.stringify({ type: "result", is_error: false, structured_output: { verdict: "unknown" } }), { structured: { verdict: "unknown" } }],
    ["a usage limit", JSON.stringify({ type: "result", is_error: true, subtype: "error_during_execution", result: "usage limit reached" }), { failure: expect.stringMatching(/usage limit/) }],
    ["an answer without structure", JSON.stringify({ type: "result", is_error: false, subtype: "error_max_turns" }), { failure: expect.stringMatching(/without structured output/) }],
    ["nothing", "", { failure: expect.stringMatching(/wrote nothing/) }],
  ])("reads %s", (_what, text, expected) => {
    expect(readCliAnswer(text, 0)).toEqual(expected);
  });

  it("stops a call at its time limit, the whole process group", { timeout: 30_000 }, async () => {
    const callDir = fs.mkdtempSync(path.join(dir, "call-"));
    for (const f of ["prompt.md", "schema.json"]) fs.writeFileSync(path.join(callDir, f), f === "schema.json" ? "{}" : "p");
    fs.writeFileSync(path.join(callDir, "deny.json"), "[]");
    const stub = path.join(callDir, "claude");
    fs.writeFileSync(stub, "#!/bin/sh\nsleep 60\n");
    fs.chmodSync(stub, 0o755);
    const run = cliModelRunner({ token: () => "t", model: "m", claudeBin: stub, sudo: null, timeoutMs: 3_000 });
    const started = Date.now();
    expect(await run(callDir)).toEqual({ failure: expect.stringMatching(/timed out/) });
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
