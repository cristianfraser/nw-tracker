/**
 * The condition triage end to end, over HTTP (docs/condition-triage-plan.md §3–§4): a broker holding
 * that differs for two reads opens a condition; «Investigate now» queues the job; the worker claims
 * it, takes its snapshot and posts a finding; the user previews and applies the fix; the next read
 * agrees and confirms it; a second fix is undone and its kind goes back to the start of the ladder.
 * Synthetic fixtures only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brokerHoldingsKind } from "nw-tracker-contracts";
import type { ConditionFindingApplyResponse, ConditionFindingDto } from "nw-tracker-contracts/dto";
import type { ConditionFindingSubmit, ConditionTriageSnapshotResponse } from "nw-tracker-contracts/requests/conditionFindings";
import { applyBrokerHoldings, brokerHoldingConditionKey } from "../brokerHoldings.js";
import { db } from "../db.js";
import { claimNextJob, completeClaimedJob } from "../jobClaims.js";
import { insertMovement } from "../movementWrites.js";
import { registerConditionRoutes } from "../routes/conditions.js";
import { appMessagesAttention } from "../appMessages.js";
import { withTriage } from "./attention.js";
import { enqueueConditionTriage } from "./triageQueue.js";
import { APP_EVIDENCE } from "../flows/movementEvidence.js";

const PREFIX = "vitest triage flow";
const TICKER = "ZZTF";
const KEY = brokerHoldingConditionKey("fintual", TICKER);
const READ_DAY = "2096-10-31";

let wallet = 0;
let stock = 0;
let server: Server;
let base = "";
let jobFloor = 0;
let readAt = 0;
let triageDir = "";
const envBefore = process.env.NW_CONDITION_TRIAGE_DIR;
let patternBefore: Record<string, unknown> = {};

function account(slug: string, name: string, ticker: string | null = null): number {
  const group = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number };
  return Number(
    db
      .prepare(
        `INSERT INTO accounts (asset_group_id, name, exclude_from_group_totals, created_at, import_key, equity_ticker) VALUES (?, ?, 0, datetime('now'), ?, ?)`
      )
      .run(group.id, `${PREFIX} ${name}`, `vitest:triage-flow|${name}`, ticker).lastInsertRowid
  );
}

/** One broker read stating `shares`, each a minute after the last (the streak needs distinct reads). */
function read(shares: string): void {
  readAt += 1;
  const at = `${READ_DAY}T12:${String(readAt).padStart(2, "0")}:00-03:00`;
  applyBrokerHoldings(brokerHoldingsKind.payload.parse({ broker: "fintual", read_at: at, holdings: [{ symbol: TICKER, shares }] }), "vitest-triage-flow");
}

async function call<T>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

function episodeOf(key: string): number {
  return (db.prepare(`SELECT MIN(id) AS id FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key) as { id: number }).id;
}

function finding(jobId: number, sharesToBuy: number, diffBefore: number): ConditionFindingSubmit {
  const episode = episodeOf(KEY);
  const newest = (db.prepare(`SELECT MAX(id) AS id FROM app_messages WHERE condition_key = ?`).get(KEY) as { id: number }).id;
  return {
    condition_key: KEY,
    episode_message_id: episode,
    basis_message_id: newest,
    job_id: jobId,
    verdict: "data_fix",
    confidence: "high",
    summary: "A buy the broker lists is missing from the ledger.",
    evidence: [{ kind: "row", ref: "broker_list_compares:1", note: "listed_missing" }],
    options: [
      {
        id: "a",
        label: "Book the missing buy",
        why: "The broker's list states it.",
        actions: [
          {
            kind: "movement_create",
            account_id: stock,
            body: {
              counterpart_account_id: wallet,
              counterpart_role: "from",
              occurred_on: "2096-10-20",
              amount: 4,
              currency: "usd",
              units_delta: sharesToBuy,
              flow_kind: "stock_buy",
            },
            expect_absent: { occurred_on: "2096-10-20", flow_kind: "stock_buy", amount: 4 },
          },
        ],
        code_pointers: [],
        pattern: "broker.listed_missing",
        proof: { before_diff: diffBefore, after_diff: 0, within_tolerance: true },
      },
    ],
    questions: [],
    missing_evidence: null,
    expect_by: null,
    answers_seen: [],
    model: "rules",
    disclosure: "none",
    reproduced: null,
    reproduction: null,
    snapshot_at: new Date().toISOString(),
  };
}

function patternCount(): number {
  return (db.prepare(`SELECT confirmed_in_a_row AS n FROM triage_fix_patterns WHERE pattern = 'broker.listed_missing'`).get() as { n: number }).n;
}

beforeAll(async () => {
  // The triage is off by default; these tests run it (the file reset puts the env back).
  process.env.CONDITION_TRIAGE_ENABLED = "1";
  triageDir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-flow-"));
  process.env.NW_CONDITION_TRIAGE_DIR = triageDir;
  patternBefore = db.prepare(`SELECT * FROM triage_fix_patterns WHERE pattern = 'broker.listed_missing'`).get() as Record<string, unknown>;
  jobFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM jobs`).get() as { id: number }).id;
  wallet = account("cash_eqs__cash_savings__broker_usd__usd", "USD");
  stock = account("brokerage_acciones__spy", "stock", TICKER);
  db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'fintual|usd')`).run(wallet);
  insertMovement({ fromAccountId: wallet, toAccountId: stock, amount: 60, currency: "usd", occurredOn: "2096-10-02", unitsDelta: 1.5, flowKind: "stock_buy", evidence: APP_EVIDENCE });

  const app = express();
  app.use(express.json());
  registerConditionRoutes(app, { auth: { token: null, allowRemote: false, demoMode: false } });
  server = await new Promise<Server>((resolve) => {
    const s: Server = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.prepare(`DELETE FROM app_messages WHERE condition_key = ? OR title = ? OR title = 'A kind of fix went back to asking' AND body LIKE 'broker.listed_missing %'`).run(KEY, `Fixed automatically: ${KEY}`);
  db.prepare(`DELETE FROM condition_triage_attempts WHERE condition_key = ?`).run(KEY);
  db.prepare(`DELETE FROM condition_answers WHERE condition_key = ?`).run(KEY);
  db.prepare(`DELETE FROM broker_holding_reads WHERE source_ref = 'vitest-triage-flow'`).run();
  db.prepare(`DELETE FROM movements WHERE from_account_id IN (?, ?) OR to_account_id IN (?, ?) OR account_id IN (?, ?)`).run(wallet, stock, wallet, stock, wallet, stock);
  db.prepare(`DELETE FROM accounts WHERE id IN (?, ?)`).run(wallet, stock);
  db.prepare(`DELETE FROM jobs WHERE id > ?`).run(jobFloor);
  db.prepare(
    `UPDATE triage_fix_patterns SET mode = ?, confirmed_in_a_row = ?, max_amount_minor = ?, max_amount_currency = ?, max_shares = ?,
       promoted_at = ?, demoted_at = ?, demoted_reason = ? WHERE pattern = 'broker.listed_missing'`
  ).run(
    patternBefore.mode,
    patternBefore.confirmed_in_a_row,
    patternBefore.max_amount_minor,
    patternBefore.max_amount_currency,
    patternBefore.max_shares,
    patternBefore.promoted_at,
    patternBefore.demoted_at,
    patternBefore.demoted_reason
  );
  fs.rmSync(triageDir, { recursive: true, force: true });
  if (envBefore === undefined) delete process.env.NW_CONDITION_TRIAGE_DIR;
  else process.env.NW_CONDITION_TRIAGE_DIR = envBefore;
});

describe("condition triage, over HTTP", () => {
  let firstJob = 0;

  it("queues a job for an open condition and hands the worker its snapshot and target", async () => {
    expect((await call("POST", "/api/conditions/triage", { condition_key: KEY })).status).toBe(404);
    read("1.6");
    read("1.6");
    // Off (the default): nothing offers or queues an investigation, no job waits for a worker that is not there.
    process.env.CONDITION_TRIAGE_ENABLED = "0";
    const off = await call<{ code?: string }>("POST", "/api/conditions/triage", { condition_key: KEY });
    expect(off.status).toBe(409);
    expect(withTriage(appMessagesAttention()).open.find((c) => c.message.condition_key === KEY)?.triageable).toBe(false);
    process.env.CONDITION_TRIAGE_ENABLED = "1";
    expect(withTriage(appMessagesAttention()).open.find((c) => c.message.condition_key === KEY)?.triageable).toBe(true);
    const queued = await call<{ job: { id: number; kind: string } }>("POST", "/api/conditions/triage", { condition_key: KEY });
    expect(queued.status).toBe(200);
    expect(queued.body.job.kind).toBe("condition.triage");
    const claim = claimNextJob("condition.triage", "vitest", new Date());
    expect(claim.job?.id).toBe(queued.body.job.id);
    firstJob = queued.body.job.id;
    const snap = await call<ConditionTriageSnapshotResponse>("POST", "/api/conditions/triage/snapshot", { job_id: firstJob });
    expect(snap.status).toBe(200);
    expect(path.dirname(snap.body.path)).toBe(path.join(triageDir, "work"));
    expect(fs.existsSync(snap.body.path)).toBe(true);
    expect(snap.body.targets).toEqual([
      { key: KEY, episode_message_id: episodeOf(KEY), newest_message_id: expect.any(Number), reason: "manual", disclosure: "synthetic" },
    ]);
  });

  it("stores the finding, previews and applies the fix, and the next agreeing read confirms it", async () => {
    const posted = await call<{ id: number; auto: string }>("POST", "/api/conditions/findings", finding(firstJob, 0.1, -0.1));
    expect(posted.status).toBe(201);
    expect(posted.body.auto).toMatch(/not applied automatically/);
    completeClaimedJob(firstJob, { ok: true, result: { conditions: [{ key: KEY, episode_message_id: episodeOf(KEY), outcome: "finding", detail: null }], yielded: false, failure: null }, error: null }, new Date());
    // The job's snapshot of the live database leaves the work folder with the job.
    expect(fs.readdirSync(path.join(triageDir, "work")).filter((f) => f.endsWith(".db"))).toEqual([]);

    const movementsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE to_account_id = ?`).get(stock) as { n: number }).n;
    const preview = await call<ConditionFindingApplyResponse>("POST", `/api/conditions/findings/${posted.body.id}/apply`, { option: "a", dry_run: true });
    expect(preview.status).toBe(200);
    expect(preview.body.proof).toEqual({ before_diff: -0.1, after_diff: 0, within_tolerance: true });
    expect(preview.body.writes).toEqual([
      { movement_id: null, account_id: stock, occurred_on: "2096-10-20", flow_kind: "stock_buy", amount: 4, currency: "usd", units: 0.1 },
    ]);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE to_account_id = ?`).get(stock) as { n: number }).n).toBe(movementsBefore);

    const applied = await call<ConditionFindingApplyResponse>("POST", `/api/conditions/findings/${posted.body.id}/apply`, { option: "a", dry_run: false });
    expect(applied.status).toBe(200);
    expect(applied.body.finding).toMatchObject({ applied_option: "a", applied_by: "user", can_undo: true });
    const again = await call<{ code: string }>("POST", `/api/conditions/findings/${posted.body.id}/apply`, { option: "a", dry_run: false });
    expect(again.status).toBe(409);
    // The confirming unit run is queued.
    expect(db.prepare(`SELECT 1 FROM jobs WHERE id > ? AND dedupe_key LIKE '%fintual-wallet%'`).get(jobFloor)).toBeTruthy();

    const before = patternCount();
    read("1.6");
    const attention = await call<{ findings: ConditionFindingDto[] }>("GET", `/api/conditions/${encodeURIComponent(KEY)}/findings`);
    expect(attention.body.findings[0]).toMatchObject({ id: posted.body.id, confirmed_at: expect.any(String), unconfirmed_at: null });
    expect(attention.body.findings[0]!.accounts.map((a) => [a.id, a.ticker])).toEqual([
      [wallet, null],
      [stock, TICKER],
    ].sort((x, y) => Number(x[0]) - Number(y[0])));
    expect(patternCount()).toBe(before + 1);
  });

  it("undoes a second fix, deletes what it wrote and sends the kind back to asking", async () => {
    read("1.7");
    read("1.7");
    const job = await call<{ job: { id: number } }>("POST", "/api/conditions/triage", { condition_key: KEY });
    expect(claimNextJob("condition.triage", "vitest", new Date()).job?.id).toBe(job.body.job.id);
    const f = finding(job.body.job.id, 0.1, -0.1);
    const action = f.options[0]!.actions[0]!;
    if (action.kind !== "movement_create") throw new Error("not a movement action");
    action.body = { ...action.body, occurred_on: "2096-10-21" };
    action.expect_absent = { ...action.expect_absent, occurred_on: "2096-10-21" };
    const posted = await call<{ id: number }>("POST", "/api/conditions/findings", f);
    expect(posted.status).toBe(201);
    const applied = await call<ConditionFindingApplyResponse>("POST", `/api/conditions/findings/${posted.body.id}/apply`, { option: "a", dry_run: false });
    expect(applied.status).toBe(200);
    const movementId = applied.body.writes[0]!.movement_id!;
    expect(patternCount()).toBeGreaterThan(0);

    const undone = await call<{ finding: ConditionFindingDto }>("POST", `/api/conditions/findings/${posted.body.id}/undo`);
    expect(undone.status).toBe(200);
    expect(undone.body.finding).toMatchObject({ undone_at: expect.any(String), can_undo: false });
    expect(db.prepare(`SELECT 1 FROM movements WHERE id = ?`).get(movementId)).toBeUndefined();
    expect(patternCount()).toBe(0);
    expect((await call("POST", `/api/conditions/findings/${posted.body.id}/undo`)).status).toBe(409);
  });

  it("applies a finding of an automatic kind without asking, and two mismatched reads send the kind back", async () => {
    // Five confirmed fixes in a row earn the switch (§4.4); the user turns it on with caps.
    db.prepare(`UPDATE triage_fix_patterns SET confirmed_in_a_row = 5 WHERE pattern = 'broker.listed_missing'`).run();
    // A cap that is not a whole coin, or in no currency the app knows, is refused.
    db.prepare(`UPDATE triage_fix_patterns SET confirmed_in_a_row = 5 WHERE pattern = 'broker.listed_missing'`).run();
    for (const max_amount of [{ amount: 100.005, currency: "usd" }, { amount: 100, currency: "zzz" }]) {
      const refused = await call("PATCH", "/api/conditions/fix-patterns/broker.listed_missing", { mode: "auto", max_amount, max_shares: 1 });
      expect(refused.status).toBe(400);
    }
    const switched = await call<{ pattern: { mode: string; max_amount: unknown } }>("PATCH", "/api/conditions/fix-patterns/broker.listed_missing", {
      mode: "auto",
      max_amount: { amount: 100, currency: "usd" },
      max_shares: 1,
    });
    expect(switched.status).toBe(200);
    expect(switched.body.pattern).toMatchObject({ mode: "auto", max_amount: { amount: 100, currency: "usd" } });
    expect(db.prepare(`SELECT max_amount_minor, max_amount_currency FROM triage_fix_patterns WHERE pattern = 'broker.listed_missing'`).get()).toEqual({
      max_amount_minor: 10_000,
      max_amount_currency: "usd",
    });
    process.env.CONDITION_TRIAGE_AUTO_APPLY = "1";

    const job = await call<{ job: { id: number } }>("POST", "/api/conditions/triage", { condition_key: KEY });
    expect(claimNextJob("condition.triage", "vitest", new Date()).job?.id).toBe(job.body.job.id);
    const f = finding(job.body.job.id, 0.1, -0.1);
    const action = f.options[0]!.actions[0]!;
    if (action.kind !== "movement_create") throw new Error("not a movement action");
    action.body = { ...action.body, occurred_on: "2096-10-22" };
    action.expect_absent = { ...action.expect_absent, occurred_on: "2096-10-22" };
    const posted = await call<{ id: number; auto: string; finding: ConditionFindingDto }>("POST", "/api/conditions/findings", f);
    expect(posted.status).toBe(201);
    expect(posted.body.auto).toMatch(/^applied automatically: stock_buy 4 USD · 0.1 units on 2096-10-22/);
    expect(posted.body.finding).toMatchObject({ applied_option: "a", applied_by: "auto", can_undo: true });
    const written = db
      .prepare(`SELECT m.occurred_on FROM condition_fix_movements c JOIN movements m ON m.id = c.movement_id WHERE c.finding_id = ?`)
      .all(posted.body.id);
    expect(written).toEqual([{ occurred_on: "2096-10-22" }]);
    expect(
      db.prepare(`SELECT 1 FROM app_messages WHERE title = ? AND job_id = ?`).get(`Fixed automatically: ${KEY}`, job.body.job.id)
    ).toBeDefined();

    // The broker keeps disagreeing: two mismatched reads leave the fix unconfirmed, and the kind asks again.
    // (Reads count from the second after the apply; the clock is whole seconds, so the apply moves back.)
    db.prepare(`UPDATE condition_findings SET applied_at = datetime(applied_at, '-5 seconds') WHERE id = ?`).run(posted.body.id);
    read("9.9");
    read("9.9");
    const after = await call<{ findings: ConditionFindingDto[] }>("GET", `/api/conditions/${encodeURIComponent(KEY)}/findings`);
    expect(after.body.findings.find((x) => x.id === posted.body.id)).toMatchObject({ unconfirmed_at: expect.any(String), confirmed_at: null });
    expect(db.prepare(`SELECT mode, confirmed_in_a_row FROM triage_fix_patterns WHERE pattern = 'broker.listed_missing'`).get()).toEqual({
      mode: "ask",
      confirmed_in_a_row: 0,
    });
    expect(db.prepare(`SELECT 1 FROM app_messages WHERE title = 'A kind of fix went back to asking'`).get()).toBeDefined();
  });

  it("keeps a key asked for by hand labelled manual when the pick joins its waiting job", () => {
    const asked = enqueueConditionTriage({ keys: [KEY], manual: true, reason: `manual: investigate ${KEY}` }, new Date());
    const joined = enqueueConditionTriage({ keys: [KEY], manual: false, reason: "07:40 pick: 1 condition(s)" }, new Date());
    expect(joined.id).toBe(asked.id);
    expect(joined.enqueued_by).toBe("manual");
    expect(joined.reason).toBe(`manual: investigate ${KEY}; 07:40 pick: 1 condition(s)`);
    db.prepare(`DELETE FROM jobs WHERE id = ?`).run(asked.id);
  });

  it("refuses a finding for an episode that is not the open one", async () => {
    const f = finding(1, 0.1, -0.1);
    const closed = await call<{ code: string }>("POST", "/api/conditions/findings", { ...f, episode_message_id: f.episode_message_id - 1 });
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe("episode_closed");
  });
});
