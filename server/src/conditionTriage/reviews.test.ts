/**
 * Fix reviews over HTTP (docs/condition-triage-plan.md §4.6, §4.7): the user asks for an option's
 * review, the job hands it to the worker, the worker stores it with its captures, the user reads it,
 * opens a capture and acknowledges an unpredicted change. Synthetic rows only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConditionFixReviewDto } from "nw-tracker-contracts/dto";
import { db } from "../db.js";
import { claimNextJob, completeClaimedJob } from "../jobClaims.js";
import { jobPayload } from "../jobQueue.js";
import { registerConditionRoutes } from "../routes/conditions.js";
import { pruneReviews, reviewFolder } from "./reviews.js";

const KEY = "broker-holding:fintual:ZZRV";
let server: Server;
let base = "";
let dir = "";
let messageId = 0;
let findingId = 0;
let jobFloor = 0;
let firstJob = 0;
const envBefore = process.env.NW_CONDITION_TRIAGE_DIR;

async function call<T>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T; type: string | null }> {
  const res = await fetch(`${base}${url}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get("content-type");
  return { status: res.status, body: (type?.includes("json") ? await res.json() : await res.text()) as T, type };
}

const option = (id: string) => ({
  id,
  label: `Option ${id}`,
  why: "",
  actions: [{ kind: "movement_create", account_id: 1, body: { amount: 1, currency: "usd" }, expect_absent: { occurred_on: "2096-01-01", flow_kind: "deposit", amount: 1 } }],
  code_pointers: [],
  pattern: null,
  proof: null,
});

beforeAll(async () => {
  // The triage is off by default; these tests run it (the file reset puts the env back).
  process.env.CONDITION_TRIAGE_ENABLED = "1";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-triage-reviews-"));
  process.env.NW_CONDITION_TRIAGE_DIR = dir;
  jobFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM jobs`).get() as { id: number }).id;
  messageId = Number(
    db.prepare(`INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', 'vitest review', 'x', ?)`).run(KEY).lastInsertRowid
  );
  findingId = Number(
    db
      .prepare(
        `INSERT INTO condition_findings (condition_key, episode_message_id, basis_message_id, verdict, confidence, summary, evidence_json, options_json, model, disclosure, snapshot_at)
         VALUES (?, ?, ?, 'data_fix', 'medium', 'vitest', '[]', ?, 'rules', 'none', '2096-01-01T00:00:00Z')`
      )
      .run(KEY, messageId, messageId, JSON.stringify([option("a"), option("b")])).lastInsertRowid
  );
  const app = express();
  app.use(express.json());
  registerConditionRoutes(app, { auth: { token: null, allowRemote: false, demoMode: false } });
  app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err.message });
  });
  server = await new Promise<Server>((resolve) => {
    const s: Server = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.prepare(`DELETE FROM condition_findings WHERE id = ?`).run(findingId);
  db.prepare(`DELETE FROM app_messages WHERE id = ?`).run(messageId);
  db.prepare(`DELETE FROM jobs WHERE id > ?`).run(jobFloor);
  fs.rmSync(dir, { recursive: true, force: true });
  if (envBefore === undefined) delete process.env.NW_CONDITION_TRIAGE_DIR;
  else process.env.NW_CONDITION_TRIAGE_DIR = envBefore;
});

describe("fix reviews", () => {
  it("queues a review the user asks for and hands it to the job", async () => {
    expect((await call("GET", `/api/conditions/findings/${findingId}/review?option=a`)).status).toBe(404);
    const asked = await call<ConditionFixReviewDto>("POST", `/api/conditions/findings/${findingId}/review`, { option: "a" });
    expect(asked.body).toMatchObject({ status: "building" });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ status: "building", kind: "data" });
    const claim = claimNextJob("condition.triage", "vitest", new Date());
    firstJob = claim.job!.id;
    expect(jobPayload(claim.job!)).toMatchObject({ reviews: [{ finding_id: findingId, option_id: "a" }] });
  });

  it("stores the worker's review, serves only its listed captures, and marks the unpredicted fields", async () => {
    fs.mkdirSync(reviewFolder(findingId), { recursive: true });
    fs.writeFileSync(path.join(reviewFolder(findingId), "account-before.png"), "png");
    fs.writeFileSync(path.join(dir, "secret.db"), "x");
    const submit = {
      option_id: "a",
      kind: "data",
      status: "ready",
      branch: null,
      explanation: null,
      predicted: [{ endpoint: "/api/accounts", path: "rows.1.units" }, { endpoint: "/api/x", path: "y" }],
      measured: [
        { endpoint: "/api/accounts", path: "rows.1.units", before: 1.5, after: 1.6 },
        { endpoint: "/api/net-worth", path: "today", before: 10, after: 11 },
      ],
      judge: { before_diff: -0.1, after_diff: 0, within_tolerance: true },
      captures: [{ name: "account-before.png", page: "/accounts/1", kind: "before", unchanged: false }],
      diff_text: null,
      error: null,
    };
    expect((await call("PUT", `/api/conditions/findings/${findingId}/review`, { ...submit, captures: [{ ...submit.captures[0], name: "missing.png" }] })).status).toBe(400);
    const stored = await call<{ review: ConditionFixReviewDto }>("PUT", `/api/conditions/findings/${findingId}/review`, submit);
    expect(stored.status).toBe(200);
    expect(stored.body.review.measured.map((m) => [m.path, m.predicted])).toEqual([
      ["rows.1.units", true],
      ["today", false],
    ]);
    expect(stored.body.review.predicted_not_moved).toEqual([{ endpoint: "/api/x", path: "y" }]);

    const file = await call<string>("GET", `/api/conditions/findings/${findingId}/review/files/account-before.png`);
    expect(file.status).toBe(200);
    expect(file.body).toBe("png");
    expect((await call("GET", `/api/conditions/findings/${findingId}/review/files/secret.db`)).status).toBe(404);
    expect((await call("GET", `/api/conditions/findings/${findingId}/review/files/..%2Fsecret.db`)).status).toBe(404);

    // The job ends having built it: nothing is failed.
    completeClaimedJob(firstJob, { ok: true, result: { conditions: [], yielded: false, failure: null }, error: null }, new Date());
    expect((await call<ConditionFixReviewDto>("GET", `/api/conditions/findings/${findingId}/review?option=a`)).body.status).toBe("ready");

    const ack = await call<ConditionFixReviewDto>("POST", `/api/conditions/findings/${findingId}/review/acknowledge`, { option: "a" });
    expect(ack.body.acknowledged_at).toEqual(expect.any(String));
  });

  it("fails a review the job ended without, and prunes reviews past their days", async () => {
    await call("POST", `/api/conditions/findings/${findingId}/review`, { option: "b" });
    const claim = claimNextJob("condition.triage", "vitest", new Date());
    completeClaimedJob(claim.job!.id, { ok: true, result: { conditions: [], yielded: false, failure: null }, error: null }, new Date());
    const b = await call<ConditionFixReviewDto>("GET", `/api/conditions/findings/${findingId}/review?option=b`);
    expect(b.body).toMatchObject({ status: "failed", error: expect.stringMatching(/ended without building it/) });

    db.prepare(`UPDATE condition_fix_reviews SET created_at = datetime('now', '-15 days') WHERE finding_id = ?`).run(findingId);
    expect(pruneReviews()).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(reviewFolder(findingId))).toBe(false);
    expect((await call("GET", `/api/conditions/findings/${findingId}/review?option=a`)).status).toBe(404);
  });
});
