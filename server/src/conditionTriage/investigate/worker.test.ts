/**
 * The triage worker end to end over HTTP (docs/condition-triage-plan.md §1.3–§1.4, §2.4, §3.1, §4.7),
 * against an in-process server and children on copies in a temporary triage folder: a listed buy the
 * ledger lacks is answered by the coded rule (no model call) and its fix review is built; a doubled
 * buy is reproduced on the synthetic person, sent to a stub `claude` that answers in references, and
 * the answer is mapped back onto the real rows. The stub records the CLI's arguments and environment.
 * Synthetic fixtures only.
 */
import { execFileSync } from "node:child_process";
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
import { insertAppMessage } from "../../appMessages.js";
import { applyBrokerHoldings, brokerHoldingConditionKey } from "../../brokerHoldings.js";
import { db } from "../../db.js";
import { insertMovement } from "../../movementWrites.js";
import { registerConditionRoutes } from "../../routes/conditions.js";
import { registerJobRoutes } from "../../routes/jobs.js";
import { BASE_TEST_DB } from "../../test/workerTestDb.js";
import { cliModelRunner } from "../../../scripts/conditionTriage/modelRunner.js";
import { runTool } from "../../../scripts/conditionTriage/sqlMcp.js";
import { loadAnswerSchema, runTriageWorker, type ModelRunner, type WorkerOptions } from "../../../scripts/conditionTriage/worker.js";
import { NO_RULE_FITS_SUMMARY } from "./noRuleFits.js";
import { recordBrokerListCompare } from "../brokerListCompares.js";
import { enqueueConditionTriage } from "../triageQueue.js";
import type { ModelFinding } from "./modelAnswer.js";
import { scrubBrokerMail } from "./mailScrub.js";
import { APP_EVIDENCE } from "../../flows/movementEvidence.js";

const PREFIX = "vitest triage worker";
const READ_DAY = "2025-05-29";
const RULE_TICKER = "ZZWR";
const MODEL_TICKER = "ZZWM";
const SHADOW_TICKER = "ZZWS";
const NO_CLI_TICKER = "ZZWN";
const ASK_TICKER = "ZZWQ";
const REAL_TICKER = "ZZWX";
const CODE_TICKER = "ZZWC";
/** A rules-tier family with no coded rule, and an error signature whose stack points at this repository. */
const HUNG_KEY = "late-document:vitest-triage-hung:cartola:clp:2096-01";
const RULELESS_KEY = "late-document:vitest-triage-worker:cartola:clp:2096-01";
const ERROR_HASH = "0f1e2d3c4b5a6978";
const ERROR_KEY = `error:${ERROR_HASH}`;
/** A broker mail no template reads (invented sale): its figure is a booked movement's, so rule R1 calls it a template bug. */
const MAIL_KEY = "broker-mail:fintual:vitest0000000c1";
const MAIL = { subject: "Vendiste 3,5 acciones de Zzmail Holdings", snippet: "Hola Ofelia, vendiste 3,5 acciones de Zzmail Holdings. Precio por acción US $ 222,22 Total US $ 777,77 Comisión US $ 0,00 Recibiste US $ 777,77" };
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
/** A stand-in for the triage user's clone: a git repository of its own, at `cloneCommit`. */
let clone = "";
let cloneCommit = "";
const envBefore = process.env.NW_CONDITION_TRIAGE_DIR;

function account(slug: string, name: string, ticker: string | null = null): number {
  // A held ticker is a registered instrument: the payload builders the fix review measures read it.
  if (ticker != null) {
    db.prepare(
      `INSERT OR IGNORE INTO market_symbols (ticker, quote_currency, market_kind, display_symbol, source, verified_at) VALUES (?, 'usd', 'nyse', ?, 'declared', '2025-01-01T00:00:00.000Z')`
    ).run(ticker, ticker);
    db.prepare(`INSERT OR IGNORE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, '2025-01-02', 35, 'usd')`).run(ticker);
  }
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
    commit: cloneCommit,
    send,
    model: "stub",
    capMs: 10 * 60_000,
    childLimitMs: 5 * 60_000,
    heartbeatMs: 1_000,
    log: (line: string) => {
      if (process.env.TRIAGE_TEST_LOG === "1") console.log(`[worker] ${line}`);
    },
  };
}

/**
 * A stand-in `claude`: records its arguments, environment and folder, and prints the canned answer;
 * a call with Edit allowed (a code fix) first writes the files `STUB_FILES` names into its folder.
 */
function stubCli(dir: string): string {
  const stub = path.join(dir, "claude");
  fs.writeFileSync(
    stub,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const argv = process.argv.slice(2);",
      'const code = (argv[argv.indexOf("--tools") + 1] || "").includes("Edit");',
      "fs.writeFileSync(code ? process.env.STUB_RECORD_CODE : process.env.STUB_RECORD, JSON.stringify({ argv, env: Object.keys(process.env), cwd: process.cwd() }));",
      "if (code) for (const [file, text] of Object.entries(JSON.parse(process.env.STUB_FILES))) {",
      "  fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });",
      "  fs.writeFileSync(path.join(process.cwd(), file), text);",
      "}",
      "process.stdout.write(fs.readFileSync(code ? process.env.STUB_CODE_ANSWER : process.env.STUB_ANSWER, 'utf8'));",
    ].join("\n")
  );
  fs.chmodSync(stub, 0o755);
  return stub;
}

type StubCall = { argv: string[]; env: string[]; cwd: string };
function stubRecord(file: string): StubCall {
  return parseJsonWith(z.object({ argv: z.array(z.string()), env: z.array(z.string()), cwd: z.string() }), fs.readFileSync(file, "utf8"), "stub record");
}

/** A runner over the stub, answering `answer` to an investigation and `code` to a code fix (writing `files`). */
function stubRunner(name: string, answer: ModelFinding, code?: { answer: unknown; files: Record<string, string> }): { runner: ModelRunner; record: string; recordCode: string } {
  const dir = fs.mkdtempSync(path.join(triageDir, `stub-${name}-`));
  const write = (file: string, structured: unknown) => {
    fs.writeFileSync(path.join(dir, file), JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: structured }));
    return path.join(dir, file);
  };
  const gate = path.join(dir, "gate.sh");
  fs.writeFileSync(gate, "#!/bin/sh\necho \"gate on $(git rev-parse --abbrev-ref HEAD)\"\nexit 0\n");
  fs.chmodSync(gate, 0o755);
  const record = path.join(dir, "record.json");
  const recordCode = path.join(dir, "record-code.json");
  const runner = cliModelRunner({
    token: () => "vitest-token",
    model: "stub-model",
    claudeBin: stubCli(dir),
    sudo: null,
    timeoutMs: 120_000,
    extraEnv: {
      STUB_ANSWER: write("answer.json", answer),
      STUB_CODE_ANSWER: write("code.json", code?.answer ?? {}),
      STUB_FILES: JSON.stringify(code?.files ?? {}),
      STUB_RECORD: record,
      STUB_RECORD_CODE: recordCode,
      CONDITION_TRIAGE_CLONE: clone,
      CONDITION_TRIAGE_GATE: gate,
      // An API key the caller's environment had must never reach the CLI.
      ANTHROPIC_API_KEY: "vitest-must-not-pass",
      ANTHROPIC_AUTH_TOKEN: "vitest-must-not-pass",
    },
  });
  return { runner, record, recordCode };
}

/** A doubled buy of `ticker`: the ledger holds the last purchase twice. */
function doubledBuy(ticker: string, days: [string, string, string], shares: [number, number], amounts: [number, number]): number {
  const stock = account("brokerage_acciones__spy", ticker, ticker);
  insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: amounts[0], currency: "usd", occurredOn: days[0], unitsDelta: shares[0], flowKind: "stock_buy", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: amounts[1], currency: "usd", occurredOn: days[1], unitsDelta: shares[1], flowKind: "stock_buy", evidence: APP_EVIDENCE });
  insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: amounts[1], currency: "usd", occurredOn: days[2], unitsDelta: shares[1], flowKind: "stock_buy", evidence: APP_EVIDENCE });
  read(ticker, String(shares[0] + shares[1]));
  read(ticker, String(shares[0] + shares[1]));
  return stock;
}

type ReviewRow = { status: string; kind: string; branch: string | null; error: string | null; measured_json: string; diff_text: string | null; explanation_json: string | null };
function reviewOf(findingId: number | undefined): ReviewRow | undefined {
  return db
    .prepare(`SELECT status, kind, branch, error, measured_json, diff_text, explanation_json FROM condition_fix_reviews WHERE finding_id = ?`)
    .get(findingId) as ReviewRow | undefined;
}

type FindingRow = {
  id: number;
  verdict: string;
  model: string;
  disclosure: string;
  reproduced: number | null;
  options_json: string;
  questions_json: string;
  answers_seen_json: string;
  summary: string;
  evidence_json: string;
};
function findingsOf(key: string): FindingRow[] {
  return db
    .prepare(
      `SELECT id, verdict, model, disclosure, reproduced, options_json, questions_json, answers_seen_json, summary, evidence_json
       FROM condition_findings WHERE condition_key = ? ORDER BY id`
    )
    .all(key) as FindingRow[];
}

function answersSeen(f: FindingRow | undefined): number[] {
  return parseJsonWith(z.array(z.number()), f?.answers_seen_json ?? "[]", "answers_seen");
}

function jobResult(id: number): { status: string; result: string | null } {
  return db.prepare(`SELECT status, result_json AS result FROM jobs WHERE id = ?`).get(id) as { status: string; result: string | null };
}

beforeAll(async () => {
  // The triage is off by default; these tests run it (the file reset puts the env back).
  process.env.CONDITION_TRIAGE_ENABLED = "1";
  triageDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-worker-"));
  process.env.NW_CONDITION_TRIAGE_DIR = triageDir;
  jobFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM jobs`).get() as { id: number }).id;
  compareFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM broker_list_compares`).get() as { id: number }).id;
  messageFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
  await loadAnswerSchema();
  clone = path.join(triageDir, "clone");
  fs.mkdirSync(path.join(clone, "server", "src"), { recursive: true });
  fs.writeFileSync(path.join(clone, "server", "src", "holdings.ts"), "export const shares = (n: number): number => n;\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=vitest", "-c", "user.email=vitest@localhost", ...args], { cwd: clone, encoding: "utf8" });
  git("init", "--quiet");
  git("add", "--all");
  git("commit", "--quiet", "-m", "start");
  cloneCommit = git("rev-parse", "HEAD").trim();
  git("checkout", "--quiet", "--detach", cloneCommit);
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
  db.prepare(`DELETE FROM broker_mail_unclassified WHERE condition_key = ?`).run(MAIL_KEY);
  for (const key of [HUNG_KEY, RULELESS_KEY, ERROR_KEY, MAIL_KEY]) {
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    db.prepare(`DELETE FROM condition_triage_attempts WHERE condition_key = ?`).run(key);
  }
  db.prepare(`DELETE FROM runtime_error_signatures WHERE hash = ?`).run(ERROR_HASH);
  for (const t of [RULE_TICKER, MODEL_TICKER, SHADOW_TICKER, NO_CLI_TICKER, ASK_TICKER, REAL_TICKER, CODE_TICKER]) {
    const key = brokerHoldingConditionKey("fintual", t);
    db.prepare(`DELETE FROM app_messages WHERE condition_key = ?`).run(key);
    db.prepare(`DELETE FROM condition_answers WHERE condition_key = ?`).run(key);
    db.prepare(`DELETE FROM condition_triage_attempts WHERE condition_key = ?`).run(key);
    db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(t);
    db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(t);
  }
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
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 70, currency: "usd", occurredOn: "2025-05-04", unitsDelta: 2, flowKind: "stock_buy", evidence: APP_EVIDENCE });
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
            occurred_on: "2025-05-20",
            occurred_at: "2025-05-20T15:00:00Z",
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
    expect(reviewOf(finding?.id)?.error ?? null).toBeNull();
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
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 52.4, currency: "usd", occurredOn: "2025-05-05", unitsDelta: 1.5, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2025-05-21", unitsDelta: 0.875, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 33.1, currency: "usd", occurredOn: "2025-05-22", unitsDelta: 0.875, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(MODEL_TICKER, "2.375");
    read(MODEL_TICKER, "2.375");
    const key = brokerHoldingConditionKey("fintual", MODEL_TICKER);
    const queued = await call<{ job: { id: number } }>("POST", "/api/conditions/triage", { condition_key: key });
    expect(queued.status).toBe(200);

    // The user's notes before the job: one with the real figure and day (scrubbed into references),
    // one with a figure the slice does not explain (left out).
    const noted = await call<{ answers: { id: number }[] }>("POST", "/api/conditions/answers", {
      condition_key: key,
      finding_id: null,
      answers: [{ question_id: null, text: "I think the 33,1 buy of 2025-05-21 was entered twice" }],
    });
    expect(noted.status).toBe(201);
    const left = await call<{ answers: { id: number }[] }>("POST", "/api/conditions/answers", {
      condition_key: key,
      finding_id: null,
      answers: [{ question_id: null, text: "it went to account 4417-2290" }],
    });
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
    const { runner, record } = stubRunner("model", answer);
    const jobId = await runTriageWorker(options(runner, true));
    expect(jobId).toBe(queued.body.job.id);
    const done = jobResult(jobId ?? 0);
    expect(done.result).toContain('"outcome":"finding"');

    const [finding] = findingsOf(key);
    expect(finding).toMatchObject({ verdict: "unknown", model: "stub", disclosure: "synthetic", reproduced: 1 });
    expect(finding?.summary).toContain("2025-05-21");
    const realThird = db.prepare(`SELECT id FROM movements WHERE to_account_id = ? AND occurred_on = '2025-05-22'`).get(stock) as { id: number };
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

    const seen = stubRecord(record);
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
    expect(prompt).not.toContain("2025-05-21");
    // The note is in its own block, its figure a reference; the other is left out, and only the first was taken into account.
    expect(prompt).toMatch(/A note: I think the \{M\d\} buy of \d{4}-\d{2}-\d{2} was entered twice/);
    expect(prompt).toContain("one answer is left out");
    expect(prompt).not.toContain("4417");
    expect(answersSeen(finding)).toEqual([noted.body.answers[0]?.id]);
    expect(answersSeen(finding)).not.toContain(left.body.answers[0]?.id);
  });

  it("in the shadow fortnight records a verified reproduction as what it would have sent, and sends nothing", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", SHADOW_TICKER, SHADOW_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 21.9, currency: "usd", occurredOn: "2025-05-12", unitsDelta: 0.625, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 21.9, currency: "usd", occurredOn: "2025-05-13", unitsDelta: 0.625, flowKind: "stock_buy", evidence: APP_EVIDENCE });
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
    expect(jobResult(jobId ?? 0).result).toContain(`kept as shadow ${jobId}/`);

    // What would have been sent is kept for review: listed, served file by file, never the real ticker or days.
    const listed = await call<{ records: { key: string; job_id: number; name: string; privacy_hits: string[]; files: string[]; reproduction: { sha256: string } }[] }>(
      "GET",
      "/api/conditions/triage/shadow"
    );
    const record = listed.body.records.find((r) => r.key === key && r.job_id === jobId);
    if (record == null) throw new Error("no shadow record of the job");
    expect(record.privacy_hits).toEqual([]);
    expect(record.files).toEqual(["prompt.md", "schema.json", "deny.json", "bundle.json", "outcome.json"]);
    expect(record.reproduction.sha256).toMatch(/^[0-9a-f]{64}$/);
    const prompt = await fetch(`${base}/api/conditions/triage/shadow/${jobId}/${record.name}/prompt.md`);
    expect(prompt.status).toBe(200);
    const text = await prompt.text();
    expect(text).toContain(`repro-${jobId}`);
    expect(text).not.toContain(SHADOW_TICKER);
    expect(text).not.toContain("2025-05-12");
    // The answer schema a send hands the CLI's --json-schema, in the draft its validator reads (draft 2020-12 is refused).
    const schema = (await (await fetch(`${base}/api/conditions/triage/shadow/${jobId}/${record.name}/schema.json`)).json()) as { $schema?: string };
    expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect((await fetch(`${base}/api/conditions/triage/shadow/${jobId}/${record.name}/..%2F..%2Fwork`)).status).toBe(404);
    expect((await fetch(`${base}/api/conditions/triage/shadow/${jobId}/${record.name}/notes.txt`)).status).toBe(404);
    // The job's databases left the work folder with the job (the snapshot of the live database first).
    expect(fs.readdirSync(path.join(triageDir, "work")).filter((f) => f.endsWith(".db"))).toEqual([]);
  });

  it("fails the job when the CLI is not installed: no other condition would get an answer either", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", NO_CLI_TICKER, NO_CLI_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 44.6, currency: "usd", occurredOn: "2025-05-14", unitsDelta: 1.25, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 44.6, currency: "usd", occurredOn: "2025-05-15", unitsDelta: 1.25, flowKind: "stock_buy", evidence: APP_EVIDENCE });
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

  it("stops a child past its time limit: that condition's attempt fails and the job completes", { timeout: 60_000 }, async () => {
    insertAppMessage("notification", "Synthetic document not received", "x", { conditionKey: HUNG_KEY });
    enqueueConditionTriage({ keys: [HUNG_KEY], manual: true, reason: "vitest hung child" }, new Date());
    const jobId = await runTriageWorker({ ...options(async () => ({ failure: "not expected" }), false), childLimitMs: 20 });
    const done = jobResult(jobId ?? 0);
    expect(done.status).toBe("done");
    expect(done.result).toContain('"outcome":"failed"');
    expect(done.result).toContain("was stopped by SIGKILL");
    expect(findingsOf(HUNG_KEY)).toEqual([]);
  });

  it("asks which listed movement it was, once; the answer makes that one the fix", { timeout: 180_000 }, async () => {
    const stock = account("brokerage_acciones__spy", ASK_TICKER, ASK_TICKER);
    insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 70, currency: "usd", occurredOn: "2025-05-04", unitsDelta: 2, flowKind: "stock_buy", evidence: APP_EVIDENCE });
    read(ASK_TICKER, "2");
    read(ASK_TICKER, "2.5");
    read(ASK_TICKER, "2.5");
    const listed = (day: string, id: string) => ({
      kind: "listed_missing" as const,
      movement_id: null,
      listed: {
        list_id: id,
        occurred_on: day,
        occurred_at: `${day}T15:00:00Z`,
        kind: "buy",
        ticker: ASK_TICKER,
        amount: 17.5,
        currency: "usd",
        units: 0.5,
        counter_amount: null,
        counter_currency: null,
        title: "Compra listed",
      },
      why: "not in the ledger",
      booked_units: null,
      gate: "shares" as const,
    });
    recordBrokerListCompare({
      broker: "fintual",
      readAt: `${READ_DAY}T12:58:00-04:00`,
      list: null,
      problems: [listed("2025-05-18", "vitest-ask-1"), listed("2025-05-20", "vitest-ask-2")],
      written: 0,
    });
    const key = brokerHoldingConditionKey("fintual", ASK_TICKER);
    expect((await call("POST", "/api/conditions/triage", { condition_key: key })).status).toBe(200);
    const noModel: ModelRunner = async () => ({ failure: "not expected" });
    await runTriageWorker(options(noModel, true));
    const [asked] = findingsOf(key);
    expect(asked).toMatchObject({ verdict: "unknown", model: "rules" });
    const question = parseJsonWith(z.array(z.object({ id: z.string(), choices: z.array(z.string()) }).passthrough()), asked?.questions_json ?? "[]", "questions")[0];
    expect(question?.choices).toHaveLength(2);
    const choice = question?.choices.find((c) => c.includes("2025-05-20"));
    if (choice == null) throw new Error("no choice for the second listed buy");

    // The answer queues the next job at once.
    const answered = await call<{ answers: { id: number }[] }>("POST", "/api/conditions/answers", {
      condition_key: key,
      finding_id: asked?.id ?? 0,
      answers: [{ question_id: "q1", text: choice }],
    });
    expect(answered.status).toBe(201);
    await runTriageWorker(options(noModel, true));
    const fixed = findingsOf(key)[1];
    expect(fixed).toMatchObject({ verdict: "data_fix", model: "rules" });
    expect(answersSeen(fixed)).toEqual([answered.body.answers[0]?.id]);
    expect(parseJsonWith(z.array(z.unknown()), fixed?.questions_json ?? "[]", "questions")).toEqual([]);
    expect(fixed?.options_json).toContain("2025-05-20");
    // Its review measured what the fix moves: the stock account's own bundle among the payloads.
    const review = reviewOf(fixed?.id);
    expect(review?.status).toBe("ready");
    const measured = parseJsonWith(z.array(z.object({ endpoint: z.string(), path: z.string() }).passthrough()), review?.measured_json ?? "[]", "measured");
    expect(measured.length).toBeGreaterThan(0);
    expect(measured.some((m) => m.endpoint === `/api/accounts/${stock}/detail-bundle?unit=clp`)).toBe(true);
  });

  it("investigates with real figures only at the user's click and with sending on; a real finding gets no prepared code fix", { timeout: 240_000 }, async () => {
    doubledBuy(REAL_TICKER, ["2025-05-06", "2025-05-23", "2025-05-24"], [1.125, 0.75], [61.3, 27.8]);
    const key = brokerHoldingConditionKey("fintual", REAL_TICKER);
    // A finding that did not reproduce, as the worker writes it, then the user's «Investigate with real figures».
    const episode = db.prepare(`SELECT MIN(id) AS first, MAX(id) AS newest FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as {
      first: number;
      newest: number;
    };
    const local = Number(
      db
        .prepare(
          `INSERT INTO condition_findings (condition_key, episode_message_id, basis_message_id, verdict, confidence, summary, evidence_json, missing_evidence, model, disclosure, reproduced, snapshot_at)
           VALUES (?, ?, ?, 'unknown', 'low', 'Could not reproduce.', '[]', 'The real rows.', 'rules', 'none', 0, ?)`
        )
        .run(key, episode.first, episode.newest, new Date().toISOString()).lastInsertRowid
    );
    expect((await call("POST", `/api/conditions/findings/${local}/disclosure`, { level: "real" })).status).toBe(200);

    // An earlier job failed: a job that only skips (the shadow period) still ends that condition.
    const failedBefore = insertAppMessage("notification", "Condition triage failed", "x", { conditionKey: "condition-triage" });
    let modelCalls = 0;
    const shadowJob = await runTriageWorker(
      options(async () => {
        modelCalls += 1;
        return { failure: "not expected" };
      }, false)
    );
    expect(modelCalls).toBe(0);
    const shadow = jobResult(shadowJob ?? 0);
    expect(shadow.result).toContain('"outcome":"skipped"');
    expect(shadow.result).toContain("shadow: would investigate with real figures");
    expect(db.prepare(`SELECT resolved_at FROM app_messages WHERE id = ?`).get(failedBefore)).not.toEqual({ resolved_at: null });

    const answer: ModelFinding = {
      verdict: "code_bug",
      confidence: "high",
      summary: "{M3} repeats {M2}: the import books a fill twice.",
      evidence: [{ kind: "row", ref: "M3", note: "The same fill as {M2}." }],
      options: [
        {
          id: "a",
          label: "Book each fill once",
          why: "The wallet list import does not see a fill it already booked.",
          book_listed: null,
          code_pointers: [{ file: "server/src/fintualWalletListApply.ts", line: 1, change: "match a fill already booked" }],
        },
      ],
      questions: [],
      missing_evidence: null,
      expect_by_days: null,
    };
    const { runner, record } = stubRunner("real", answer);
    expect((await call("POST", "/api/conditions/triage", { condition_key: key })).status).toBe(200);
    await runTriageWorker(options(runner, true));
    const real = findingsOf(key).find((f) => f.model === "stub");
    expect(real).toMatchObject({ verdict: "code_bug", disclosure: "real", reproduced: null });
    const prompt = stubRecord(record).argv[stubRecord(record).argv.indexOf("-p") + 1] ?? "";
    expect(prompt).toContain("real slice");
    expect(prompt).toContain(REAL_TICKER);
    // Seen real figures: no code fix was prepared at triage time, and one asked for is refused with why.
    expect(reviewOf(real?.id)).toBeUndefined();
    expect((await call("POST", `/api/conditions/findings/${real?.id}/review`, { option: "a" })).status).toBe(200);
    await runTriageWorker(options(runner, true));
    const review = reviewOf(real?.id);
    expect(review).toMatchObject({ status: "failed", kind: "code", branch: null });
    expect(review?.error).toContain("disclosure is real");
  });

  it("prepares a sure code bug's fix on a branch of the clone, checks it and runs the gate", { timeout: 240_000 }, async () => {
    doubledBuy(CODE_TICKER, ["2025-05-07", "2025-05-25", "2025-05-26"], [2.25, 0.375], [83.6, 14.9]);
    const key = brokerHoldingConditionKey("fintual", CODE_TICKER);
    const answer: ModelFinding = {
      verdict: "code_bug",
      confidence: "high",
      summary: "{M3} repeats {M2}: the import books a fill twice.",
      evidence: [{ kind: "row", ref: "M3", note: "The same fill as {M2}." }],
      options: [
        {
          id: "a",
          label: "Book each fill once",
          why: "The import does not see a fill it already booked.",
          book_listed: null,
          code_pointers: [{ file: "server/src/holdings.ts", line: 1, change: "count each fill once" }],
        },
      ],
      questions: [],
      missing_evidence: null,
      expect_by_days: null,
    };
    const code = {
      answer: {
        what_went_wrong: "A fill was booked twice.",
        why: "server/src/holdings.ts counts every row.",
        the_fix: "Count each fill once.",
        what_else: "Nothing else calls it.",
        the_test: "A fill booked twice counts once.",
        predicted: [{ endpoint: "/api/dashboard/page-bundle", path: "rows[].value" }],
        commit_message: "Holdings: count each fill once",
      },
      files: {
        "server/src/holdings.ts": "export const shares = (n: number): number => Math.max(0, n);\n",
        "server/src/holdings.test.ts": "import { shares } from './holdings';\nif (shares(-1) !== 0) throw new Error('fill counted twice');\n",
      },
    };
    const { runner, recordCode } = stubRunner("code", answer, code);
    expect((await call("POST", "/api/conditions/triage", { condition_key: key })).status).toBe(200);
    await runTriageWorker(options(runner, true));
    const [finding] = findingsOf(key);
    expect(finding).toMatchObject({ verdict: "code_bug", disclosure: "synthetic" });
    const review = reviewOf(finding?.id);
    expect(review).toMatchObject({ status: "ready", kind: "code", branch: `triage/${finding?.id}`, error: null });
    expect(review?.diff_text).toContain("Math.max(0, n)");
    expect(review?.explanation_json).toContain("Count each fill once.");

    // The call could edit the clone, not the migrations or scripts; the branch holds the commit and the clone is back where it was.
    const seen = stubRecord(recordCode);
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(clone));
    const allowed = seen.argv[seen.argv.indexOf("--allowedTools") + 1] ?? "";
    expect(allowed).toContain(`Edit(/${fs.realpathSync(clone)}/**)`);
    const settings = fs.readFileSync(path.join(triageDir, "work", "handoff", `code-${finding?.id}`, "a", "settings.json"), "utf8");
    expect(settings).toContain(`Edit(/${path.join(fs.realpathSync(clone), "server/migrations")}/**)`);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, encoding: "utf8" }).trim();
    expect(git("log", "--format=%s", "-1", `triage/${finding?.id}`)).toBe("Holdings: count each fill once");
    expect(git("rev-parse", "HEAD")).toBe(cloneCommit);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("gives a rules-only family its coded rules, and one «no coded rule fits» finding per episode", { timeout: 120_000 }, async () => {
    db.prepare(
      `INSERT INTO runtime_error_signatures (hash, site, error_class, message_norm, sample_message, sample_stack, first_seen, last_seen, count)
       VALUES (?, 'GET /api/vitest/:id', 'TypeError', 'vitest failure #', 'vitest failure 1', ?, '2025-05-01 10:00:00', '2025-05-02 10:00:00', 2)`
    ).run(ERROR_HASH, "TypeError: vitest failure 1\n    at handler (/opt/elsewhere/nw-tracker/server/src/routes/conditions.ts:41:3)");
    insertAppMessage("notification", "Synthetic document not received", "x", { conditionKey: RULELESS_KEY });
    insertAppMessage("notification", "Synthetic server error", "x", { conditionKey: ERROR_KEY });
    const noModel: ModelRunner = async () => ({ failure: "a rules-only family never reaches the model" });

    for (let round = 0; round < 2; round++) {
      enqueueConditionTriage({ keys: [RULELESS_KEY, ERROR_KEY], manual: false, reason: "vitest pick" }, new Date());
      const jobId = await runTriageWorker(options(noModel, true));
      expect(jobResult(jobId ?? 0).status).toBe("done");
    }

    // Written once: the second pick finds each episode's finding standing and takes neither.
    const ruleless = findingsOf(RULELESS_KEY);
    expect(ruleless).toHaveLength(1);
    expect(ruleless[0]).toMatchObject({ verdict: "unknown", model: "rules", disclosure: "none", summary: NO_RULE_FITS_SUMMARY });
    const error = findingsOf(ERROR_KEY);
    expect(error).toHaveLength(1);
    expect(error[0]).toMatchObject({ verdict: "code_bug", model: "rules", disclosure: "none" });
    expect(error[0]?.options_json).toContain('"file":"server/src/routes/conditions.ts"');
  });

  it("prepares a broker mail's template fix on its synthetic copy: kept as shadow while sending is off, a branch once on", { timeout: 240_000 }, async () => {
    db.prepare(`INSERT INTO broker_mail_unclassified (condition_key, broker, message_id, subject, snippet, occurred_at) VALUES (?, 'fintual', ?, ?, ?, ?)`).run(
      MAIL_KEY,
      "<vitest-triage-worker-mail>",
      MAIL.subject,
      MAIL.snippet,
      "2025-05-20T15:00:00.000Z"
    );
    insertMovement({ accountId: wallet, amount: 777.77, currency: "usd", occurredOn: "2025-05-20", flowKind: "withdrawal", evidence: APP_EVIDENCE });
    insertAppMessage("notification", "Broker mail not classified", "x", { conditionKey: MAIL_KEY });
    const copy = scrubBrokerMail(MAIL, 1);
    const code = {
      answer: {
        what_went_wrong: "A sale mail matched no template.",
        why: "ingest/src/brokers/brokerEmail.ts has no matcher for it.",
        the_fix: "A sale matcher.",
        what_else: "No other matcher reads «acciones de».",
        the_test: "The copy reads as a sale.",
        predicted: [{ endpoint: "/api/dashboard/page-bundle", path: "rows[].value" }],
        commit_message: "Broker mail: read the share sale template",
      },
      files: {
        "ingest/src/brokers/brokerEmail.ts": "export const SALE = /^Vendiste ([\\d.,]+) acciones de (.+)$/;\n",
        "ingest/src/brokers/brokerEmail.test.ts": `import { SALE } from "./brokerEmail";\nif (!SALE.test(${JSON.stringify(copy.subject)})) throw new Error("not read");\n`,
      },
    };
    const noAnswer: ModelFinding = { verdict: "unknown", confidence: "low", summary: "unused", evidence: [], options: [], questions: [], missing_evidence: "unused", expect_by_days: null };

    // Sending off: the template prompt is kept as a shadow record, with the copy and none of the mail.
    const shadow = stubRunner("mail-shadow", noAnswer, code);
    expect((await call("POST", "/api/conditions/triage", { condition_key: MAIL_KEY })).status).toBe(200);
    const shadowJob = await runTriageWorker(options(shadow.runner, false));
    const [first] = findingsOf(MAIL_KEY);
    expect(first).toMatchObject({ verdict: "code_bug", model: "rules" });
    expect(reviewOf(first?.id)).toBeUndefined();
    expect(fs.existsSync(shadow.recordCode)).toBe(false);
    const prompt = fs.readFileSync(path.join(triageDir, "shadow", String(shadowJob), `mail-${first?.id}`, "prompt.md"), "utf8");
    expect(prompt).toContain(copy.subject);
    for (const real of ["777,77", "222,22", "Zzmail", "Ofelia"]) expect(prompt).not.toContain(real);

    // Sending on: the stub writes the matcher and its test on the copy; the branch passes the checks and the gate.
    const sent = stubRunner("mail-send", noAnswer, code);
    expect((await call("POST", "/api/conditions/triage", { condition_key: MAIL_KEY })).status).toBe(200);
    await runTriageWorker(options(sent.runner, true));
    const second = findingsOf(MAIL_KEY).at(-1);
    const review = reviewOf(second?.id);
    expect(review).toMatchObject({ status: "ready", kind: "code", branch: `triage/${second?.id}`, error: null });
    expect(review?.diff_text).toContain(copy.subject);
    expect(review?.diff_text).not.toContain("Zzmail");
    expect(fs.existsSync(sent.record)).toBe(false);
  });
});
