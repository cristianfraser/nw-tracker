/**
 * The triage worker end to end over HTTP (docs/condition-triage-plan.md §1.3–§1.4, §2.4, §3.1, §4.7),
 * against an in-process server and children on copies in a temporary triage folder: a listed buy the
 * ledger lacks is answered by the coded rule (no model call) and its fix review is built; a doubled
 * buy is reproduced on the synthetic person, sent to a stub `claude` that answers in references, and
 * the answer is mapped back onto the real rows. The stub records the CLI's arguments and environment.
 * Synthetic fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { brokerHoldingsKind } from "nw-tracker-contracts";
import { parseJsonWith } from "nw-tracker-contracts/formats/json";
import { applyBrokerHoldings, brokerHoldingConditionKey } from "../../brokerHoldings.js";
import { db } from "../../db.js";
import { insertMovement } from "../../movementWrites.js";
import { registerConditionRoutes } from "../../routes/conditions.js";
import { registerJobRoutes } from "../../routes/jobs.js";
import { BASE_TEST_DB } from "../../test/workerTestDb.js";
import { cliModelRunner } from "../../../scripts/conditionTriage/modelRunner.js";
import { runTool } from "../../../scripts/conditionTriage/sqlMcp.js";
import { loadAnswerSchema, runTriageWorker, type ModelRunner, type WorkerOptions } from "../../../scripts/conditionTriage/worker.js";
import { recordBrokerListCompare } from "../brokerListCompares.js";
import type { ModelFinding } from "./modelAnswer.js";

const PREFIX = "vitest triage worker";
const READ_DAY = "2098-05-29";
const RULE_TICKER = "ZZWR";
const MODEL_TICKER = "ZZWM";
const SHADOW_TICKER = "ZZWS";
const NO_CLI_TICKER = "ZZWN";
const serverDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..", "..");
const repoRoot = path.resolve(serverDir, "..");

let server: Server;
let base = "";
let triageDir = "";
let wallet = 0;
let jobFloor = 0;
let compareFloor = 0;
let messageFloor = 0;
let minute = 0;
const envBefore = process.env.NW_CONDITION_TRIAGE_DIR;

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  return Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`
      )
      .run(group.id, `${PREFIX} ${name}`, `vitest:triage-worker|${name}`, ticker).lastInsertRowid
  );
}

function read(ticker: string, shares: string): void {
  minute += 1;
  const at = `${READ_DAY}T12:${String(minute).padStart(2, "0")}:00-04:00`;
  applyBrokerHoldings(brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: at, holdings: [{ symbol: ticker, shares }] }), "vitest-triage-worker");
}

async function call<T>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as T };
}

function options(runModel: ModelRunner, send: boolean): WorkerOptions {
  return {
    baseUrl: base,
    worker: "vitest",
    triageDir,
    repoRoot,
    liveDb: path.join(serverDir, "data", "nw-tracker.db"),
    reproBase: path.join(serverDir, "data", BASE_TEST_DB),
    handoffDir: path.join(triageDir, "work", "handoff"),
    denyPaths: [path.join(serverDir, "data")],
    runModel,
    send,
    model: "stub",
    capMs: 10 * 60_000,
    heartbeatMs: 1_000,
    log: () => {},
  };
}

type FindingRow = { id: number; verdict: string; model: string; disclosure: string; reproduced: number | null; options_json: string; summary: string; evidence_json: string };
function findingsOf(key: string): FindingRow[] {
  return db
    .prepare(`SELECT id, verdict, model, disclosure, reproduced, options_json, summary, evidence_json FROM condition_findings WHERE condition_key = ? ORDER BY id`)
    .all(key) as FindingRow[];
}

function jobResult(id: number): { status: string; result: string | null } {
  return db.prepare(`SELECT status, result_json AS result FROM jobs WHERE id = ?`).get(id) as { status: string; result: string | null };
}

beforeAll(async () => {
  triageDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-worker-"));
  process.env.NW_CONDITION_TRIAGE_DIR = triageDir;
  jobFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM jobs`).get() as { id: number }).id;
  compareFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM broker_list_compares`).get() as { id: number }).id;
  messageFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
  await loadAnswerSchema();
  const app = express();
  app.use(express.json());
  const auth = { token: null, allowRemote: false, demoMode: false };
  registerJobRoutes(app, { auth });
  registerConditionRoutes(app, { auth });
  server = await new Promise<Server>((resolve) => {
    const s: Server = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  const ids = (db.prepare(`SELECT id FROM accounts WHERE name LIKE ?`).all(`${PREFIX}%`) as { id: number }[]).map((r) => r.id);
  const ph = ids.map(() => "?").join(", ");
  for (const t of [RULE_TICKER, MODEL_TICKER, SHADOW_TICKER, NO_CLI_TICKER]) db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(brokerHoldingConditionKey("fintual", t));
  db.prepare(`DELETE FROM app_messages WHERE id > ? AND (condition_key = 'condition-triage' OR job_id > ?)`).run(messageFloor, jobFloor);
  db.prepare(`DELETE FROM broker_holding_reads WHERE source_ref = 'vitest-triage-worker'`).run();
  db.prepare(`DELETE FROM broker_list_compares WHERE id > ?`).run(compareFloor);
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (${ph}) OR to_account_id IN (${ph}) OR account_id IN (${ph})`).run(...ids, ...ids, ...ids);
  db.prepare(`DELETE FROM account_roles WHERE account_id IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM accounts WHERE id IN (${ph})`).run(...ids);
  db.prepare(`DELETE FROM jobs WHERE id > ?`).run(jobFloor);
  fs.rmSync(triageDir, { recursive: true, force: true });
  if (envBefore === undefined) delete process.env.NW_CONDITION_TRIAGE_DIR;
  else process.env.NW_CONDITION_TRIAGE_DIR = envBefore;
});

describe("the triage worker", () => {
  it("answers a listed buy the ledger lacks with the coded rule, and builds its fix review", { timeout: 120_000 }, async () => {
    const stock = account("brokerage_acciones__spy", RULE_TICKER, RULE_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 70, currency: "usd", occurredOn: "2098-05-04", unitsDelta: 2, flowKind: "stock_buy" });
    read(RULE_TICKER, "2");
    read(RULE_TICKER, "2.5");
    read(RULE_TICKER, "2.5");
    recordBrokerListCompare({
      broker: "fintual",
      readAt: `${READ_DAY}T12:59:00-04:00`,
      list: null,
      problems: [
        {
          kind: "listed_missing",
          movement_id: null,
          listed: {
            list_id: "vitest-worker-1",
            occurred_on: "2098-05-20",
            occurred_at: "2098-05-20T15:00:00Z",
            kind: "buy",
            ticker: RULE_TICKER,
            amount: 17.5,
            currency: "usd",
            units: 0.5,
            counter_amount: null,
            counter_currency: null,
            title: "Compra listed",
          },
          why: "not in the ledger",
          booked_units: null,
          gate: "shares",
        },
      ],
      written: 0,
    });
    const key = brokerHoldingConditionKey("fintual", RULE_TICKER);
    const queued = await call<{ job: { id: number } }>("POST", "/api/conditions/triage", { condition_key: key });
    expect(queued.status).toBe(200);

    let modelCalls = 0;
    const jobId = await runTriageWorker(
      options(async () => {
        modelCalls += 1;
        return { failure: "not expected" };
      }, true)
    );
    expect(jobId).toBe(queued.body.job.id);
    expect(modelCalls).toBe(0);
    const [finding] = findingsOf(key);
    expect(finding).toMatchObject({ verdict: "data_fix", model: "rules", disclosure: "none" });
    const option = parseJsonWith(z.array(z.object({ pattern: z.string().nullable(), proof: z.object({ within_tolerance: z.boolean() }).nullable() }).passthrough()), finding?.options_json ?? "[]", "options")[0];
    expect(option?.pattern).toBe("broker.listed_missing");
    expect(option?.proof?.within_tolerance).toBe(true);
    const done = jobResult(jobId ?? 0);
    expect(done.status).toBe("done");
    expect(done.result).toContain('"outcome":"finding"');
    const review = db.prepare(`SELECT status, kind FROM condition_fix_reviews WHERE finding_id = ?`).get(finding?.id) as { status: string; kind: string } | undefined;
    expect(review).toEqual({ status: "ready", kind: "data" });

    // A failed review asked for again by hand rides the next job, which has no condition to take up.
    db.prepare(`UPDATE condition_fix_reviews SET status = 'failed', error = 'vitest' WHERE finding_id = ?`).run(finding?.id);
    const asked = await call<{ job: { id: number } }>("POST", `/api/conditions/findings/${finding?.id}/review`, { option: "a" });
    expect(asked.status).toBe(200);
    const reviewJob = await runTriageWorker(options(async () => ({ failure: "not expected" }), true));
    expect(jobResult(reviewJob ?? 0).status).toBe("done");
    expect((db.prepare(`SELECT status FROM condition_fix_reviews WHERE finding_id = ?`).get(finding?.id) as { status: string }).status).toBe("ready");
  });

  it("reproduces a doubled buy, asks the stub CLI and maps its answer back", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", MODEL_TICKER, MODEL_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 52.4, currency: "usd", occurredOn: "2098-05-05", unitsDelta: 1.5, flowKind: "stock_buy" });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2098-05-21", unitsDelta: 0.875, flowKind: "stock_buy" });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2098-05-22", unitsDelta: 0.875, flowKind: "stock_buy" });
    read(MODEL_TICKER, "2.375");
    read(MODEL_TICKER, "2.375");
    const key = brokerHoldingConditionKey("fintual", MODEL_TICKER);
    const queued = await call<{ job: { id: number } }>("POST", "/api/conditions/triage", { condition_key: key });
    expect(queued.status).toBe(200);

    const stubDir = fs.mkdtempSync(path.join(triageDir, "stub-"));
    const answer: ModelFinding = {
      verdict: "unknown",
      confidence: "medium",
      summary: "{M2} and {M3} look like one purchase booked twice.",
      evidence: [{ kind: "row", ref: "M3", note: "Same amount and shares as {M2}." }],
      options: [],
      questions: [{ id: "q1", text: "Did you buy twice on those days?", choices: ["Once", "Twice"], blocks: true }],
      missing_evidence: null,
      expect_by_days: null,
    };
    const answerFile = path.join(stubDir, "answer.json");
    fs.writeFileSync(answerFile, JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: answer }));
    const record = path.join(stubDir, "record.json");
    const stub = path.join(stubDir, "claude");
    fs.writeFileSync(
      stub,
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        "fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify({ argv: process.argv.slice(2), env: Object.keys(process.env), cwd: process.cwd() }));",
        "process.stdout.write(fs.readFileSync(process.env.STUB_ANSWER, 'utf8'));",
      ].join("\n")
    );
    fs.chmodSync(stub, 0o755);

    const runner = cliModelRunner({
      token: () => "vitest-token",
      model: "stub-model",
      claudeBin: stub,
      sudo: null,
      timeoutMs: 120_000,
      // An API key the caller's environment had must never reach the CLI.
      extraEnv: { STUB_ANSWER: answerFile, STUB_RECORD: record, ANTHROPIC_API_KEY: "vitest-must-not-pass", ANTHROPIC_AUTH_TOKEN: "vitest-must-not-pass" },
    });
    const jobId = await runTriageWorker(options(runner, true));
    expect(jobId).toBe(queued.body.job.id);
    const done = jobResult(jobId ?? 0);
    expect(done.result).toContain('"outcome":"finding"');

    const [finding] = findingsOf(key);
    expect(finding).toMatchObject({ verdict: "unknown", model: "stub", disclosure: "synthetic", reproduced: 1 });
    expect(finding?.summary).toContain("2098-05-21");
    const realThird = db.prepare(`SELECT id FROM movements WHERE to_account_id = ? AND occurred_on = '2098-05-22'`).get(stock) as { id: number };
    expect(finding?.evidence_json).toContain(`movements:${realThird.id}`);

    // The model's SQL tool opens the read-only copy in the call folder, as the CLI would.
    const callDirs = fs.readdirSync(path.join(triageDir, "work", "handoff", String(jobId)));
    expect(callDirs).toHaveLength(1);
    const callDir = path.join(triageDir, "work", "handoff", String(jobId), callDirs[0] ?? "");
    const repro = fs.readdirSync(callDir).find((f) => /^repro-\d+\.db$/.test(f));
    if (repro == null) throw new Error("no reproduction in the call folder");
    expect(fs.statSync(path.join(callDir, repro)).mode & 0o222).toBe(0);
    const rows = parseJsonWith(
      z.object({ rows: z.array(z.object({ n: z.number() })) }),
      runTool(callDir, "sql", { database: repro, query: "SELECT COUNT(*) AS n FROM movements WHERE flow_kind = 'stock_buy'" }),
      "sql answer"
    );
    expect(rows.rows[0]?.n).toBeGreaterThanOrEqual(3);

    const seen = parseJsonWith(z.object({ argv: z.array(z.string()), env: z.array(z.string()), cwd: z.string() }), fs.readFileSync(record, "utf8"), "stub record");
    expect(seen.env).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(seen.env).not.toContain("ANTHROPIC_API_KEY");
    expect(seen.env).not.toContain("ANTHROPIC_AUTH_TOKEN");
    const flag = (name: string) => seen.argv[seen.argv.indexOf(name) + 1];
    expect(flag("--model")).toBe("stub-model");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--tools")).toBe("Read,Grep,Glob,mcp__triage__*");
    expect(flag("--setting-sources")).toBe("project");
    expect(seen.argv).toContain("--strict-mcp-config");
    expect(seen.argv).not.toContain("--bare");
    // The prompt carries the reproduction, never the real ticker or days.
    const prompt = flag("-p") ?? "";
    expect(prompt).toContain("repro-");
    expect(prompt).not.toContain(MODEL_TICKER);
    expect(prompt).not.toContain("2098-05-21");
  });

  it("in the shadow fortnight records a verified reproduction as what it would have sent, and sends nothing", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", SHADOW_TICKER, SHADOW_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 21.9, currency: "usd", occurredOn: "2098-05-12", unitsDelta: 0.625, flowKind: "stock_buy" });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 21.9, currency: "usd", occurredOn: "2098-05-13", unitsDelta: 0.625, flowKind: "stock_buy" });
    read(SHADOW_TICKER, "0.625");
    read(SHADOW_TICKER, "0.625");
    const key = brokerHoldingConditionKey("fintual", SHADOW_TICKER);
    expect((await call("POST", "/api/conditions/triage", { condition_key: key })).status).toBe(200);
    let modelCalls = 0;
    const jobId = await runTriageWorker(
      options(async () => {
        modelCalls += 1;
        return { failure: "not expected" };
      }, false)
    );
    expect(modelCalls).toBe(0);
    expect(findingsOf(key)).toEqual([]);
    expect(jobResult(jobId ?? 0).result).toContain("shadow: reproduced");
  });

  it("fails the job when the CLI is not installed: no other condition would get an answer either", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", NO_CLI_TICKER, NO_CLI_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 44.6, currency: "usd", occurredOn: "2098-05-14", unitsDelta: 1.25, flowKind: "stock_buy" });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 44.6, currency: "usd", occurredOn: "2098-05-15", unitsDelta: 1.25, flowKind: "stock_buy" });
    read(NO_CLI_TICKER, "1.25");
    read(NO_CLI_TICKER, "1.25");
    const key = brokerHoldingConditionKey("fintual", NO_CLI_TICKER);
    expect((await call("POST", "/api/conditions/triage", { condition_key: key })).status).toBe(200);
    const runner = cliModelRunner({ token: () => "vitest-token", model: "stub-model", claudeBin: path.join(triageDir, "no-such-claude"), sudo: null, timeoutMs: 60_000 });
    const jobId = await runTriageWorker(options(runner, true));
    const done = jobResult(jobId ?? 0);
    expect(done.status).toBe("failed");
    expect(done.result).toContain("not installed");
    expect(findingsOf(key)).toEqual([]);
  });
});
