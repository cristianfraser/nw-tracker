/**
 * The triage's family registry (docs/everything-attention-plan.md §4): every condition family has a
 * spec and a tier, the triage's own keys are never triaged, and the stack rule turns an error's
 * stored stack into code pointers. Synthetic fixtures only (`vitest-` signatures and jobs).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  TRIAGE_FAMILY_SPECS,
  TRIAGE_WORKER_ERROR_SITE,
  conditionFindingSubmitSchema,
  triageFamilySpecOf,
} from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../../db.js";
import { conditionTriageTier, familyRules, triageFamilyRegistry } from "./index.js";
import { inRepoStackFrames, stackErrorFinding, type StackErrorSlice, type StoredError } from "./stackError.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const NO_ANSWERS = { now: new Date(), answers: [], fintual: null };

/** The condition keys AGENTS.md lists (the documented source: «`app_messages.condition_key` names the condition (…)»). */
function documentedConditionKeys(): string[] {
  const text = fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8");
  const start = text.indexOf("`app_messages.condition_key` names the condition (");
  if (start < 0) throw new Error("AGENTS.md no longer lists the condition keys where this test reads them");
  const list = text.slice(start, text.indexOf("; each builder is exported beside its title", start));
  const keys = [...list.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? "").filter((k) => k !== "app_messages.condition_key");
  if (keys.length < 20) throw new Error(`AGENTS.md's condition-key list reads as ${keys.length} keys`);
  return keys;
}

/** A key of the documented template: its placeholders (`<account>`, `[:<currency>]`) filled. */
function sampleKey(template: string): { literal: string; key: string } {
  const cut = template.search(/[<[]/);
  const literal = cut < 0 ? template : template.slice(0, cut);
  return { literal, key: cut < 0 ? template : `${literal}vitest` };
}

const PLANNED = [
  "error:",
  "scheduler-run:",
  "cache-warm",
  "check-failed:",
  "job-overdue:",
  "job-waiting:",
  "ingest-unit:",
  "ingest-notice:",
  "bank-login:",
  "live-quote:",
  "config:",
  "server-down",
  "grocery-receipt:",
];

describe("the family registry", () => {
  it("has a spec for every condition key AGENTS.md lists, and for every planned family", () => {
    for (const template of documentedConditionKeys()) {
      const { literal, key } = sampleKey(template);
      const spec = triageFamilySpecOf(key);
      expect(spec, template).not.toBeNull();
      expect(literal.startsWith(spec?.prefix ?? "\u0000"), `${template} → ${spec?.prefix}`).toBe(true);
    }
    for (const prefix of PLANNED) expect(TRIAGE_FAMILY_SPECS.some((s) => s.prefix === prefix), prefix).toBe(true);
  });

  it("states each prefix once, and why a family is never triaged", () => {
    const prefixes = TRIAGE_FAMILY_SPECS.map((s) => s.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    for (const s of TRIAGE_FAMILY_SPECS) if (s.tier === "none") expect(s.reason.length, s.prefix).toBeGreaterThan(0);
  });

  it("matches the longest prefix", () => {
    expect(triageFamilySpecOf("scheduler-run:condition-triage-pick")?.tier).toBe("none");
    expect(triageFamilySpecOf("scheduler-run:usage-log")?.tier).toBe("rules");
    expect(triageFamilySpecOf("late-document-check")?.prefix).toBe("late-document-check");
    expect(triageFamilySpecOf("late-document:1:cartola:clp:2096-01")?.prefix).toBe("late-document:");
    expect(triageFamilySpecOf("error:overflow")?.tier).toBe("none");
    expect(triageFamilySpecOf("vitest-no-such-family")).toBeNull();
  });

  it("gives a synthesizer exactly to the synthetic families, and a judge to the families whose fixes write", () => {
    for (const f of triageFamilyRegistry()) {
      expect(f.synthesizes, f.prefix).toBe(f.tier === "synthetic");
      if (f.tier === "none") expect(f.hasModule, f.prefix).toBe(false);
    }
    const judged = triageFamilyRegistry().filter((f) => f.hasJudge).map((f) => f.prefix);
    expect(judged.sort()).toEqual(["broker-balance:", "broker-holding:", "reminder:"]);
  });
});

describe("conditionTriageTier", () => {
  const hashes = { own: "f1e2d3c4b5a69788", other: "0a1b2c3d4e5f6071" };
  const insertSignature = (hash: string, site: string, stack: string | null) =>
    db
      .prepare(
        `INSERT INTO runtime_error_signatures (hash, site, error_class, message_norm, sample_message, sample_stack, first_seen, last_seen, count)
         VALUES (?, ?, 'Error', 'vitest failure #', 'vitest failure 1', ?, '2096-01-01 10:00:00', '2096-01-02 10:00:00', 3)`
      )
      .run(hash, site, stack);
  afterAll(() => {
    db.prepare(`DELETE FROM runtime_error_signatures WHERE hash IN (?, ?)`).run(hashes.own, hashes.other);
  });

  it("never triages the triage's own keys: its failure, its pick's runs, its worker's errors", () => {
    insertSignature(hashes.own, `${TRIAGE_WORKER_ERROR_SITE}:process`, null);
    insertSignature(hashes.other, "GET /api/vitest/:id", null);
    expect(conditionTriageTier("condition-triage")).toBe("none");
    expect(conditionTriageTier("scheduler-run:condition-triage-pick")).toBe("none");
    expect(conditionTriageTier(`error:${hashes.own}`)).toBe("none");
    expect(conditionTriageTier(`error:${hashes.other}`)).toBe("rules");
    expect(conditionTriageTier("server-down")).toBe("none");
    expect(conditionTriageTier("db-backup-secondary")).toBe("none");
    expect(conditionTriageTier("broker-holding:fintual:ZZ")).toBe("synthetic");
    expect(conditionTriageTier("vitest-no-such-family")).toBe("none");
  });

  it("points an error signature's stack at the code, naming the queue job running at a SQLITE_BUSY", () => {
    const hash = "0a1b2c3d4e5f6072";
    const stack = "SqliteError: database is locked\n    at recordRuntimeError (/opt/elsewhere/nw-tracker/server/src/runtimeErrors.ts:230:7)";
    db.prepare(
      `INSERT INTO runtime_error_signatures (hash, site, error_class, message_norm, sample_message, sample_stack, first_seen, last_seen, count)
       VALUES (?, 'POST /api/vitest', 'SqliteError[SQLITE_BUSY]', 'database is locked', 'database is locked', ?, '2096-01-01 10:00:00', '2096-01-02 10:00:00', 1)`
    ).run(hash, stack);
    const job = Number(
      db
        .prepare(
          `INSERT INTO jobs (kind, status, lease_ms, enqueued_by, reason, created_at, started_at, finished_at)
           VALUES ('vitest.busy', 'done', 60000, 'vitest', 'vitest', '2096-01-02T09:00:00.000Z', '2096-01-02T09:30:00.000Z', '2096-01-02T10:30:00.000Z')`
        )
        .run().lastInsertRowid
    );
    try {
      const r = familyRules(`error:${hash}`, 30, NO_ANSWERS).rules;
      expect(r?.draft.verdict).toBe("code_bug");
      expect(r?.draft.options[0]?.code_pointers.map((p) => p.file)).toEqual(["server/src/runtimeErrors.ts"]);
      expect(r?.draft.evidence.map((e) => e.ref)).toContain(`jobs:${job}`);
    } finally {
      db.prepare(`DELETE FROM jobs WHERE id = ?`).run(job);
      db.prepare(`DELETE FROM runtime_error_signatures WHERE hash = ?`).run(hash);
    }
  });
});

describe("the rules of a rules-only family", () => {
  it("has none for a family without a module: the «no coded rule fits» finding names what a rule would need", () => {
    const r = familyRules("late-document:1:cartola:clp:2096-01", 30, NO_ANSWERS);
    expect(r.rules).toBeNull();
    expect(r.missing_evidence).toContain("late-document:");
  });

  it("falls to «no coded rule fits» for a stack family that stores no error yet", () => {
    for (const key of ["scheduler-run:vitest-job", "check-failed:vitest-check", "cache-warm"]) expect(familyRules(key, 30, NO_ANSWERS).rules, key).toBeNull();
  });
});

describe("the stack rule", () => {
  const stack = [
    "SqliteError: database is locked",
    "    at Database.prepare (/opt/elsewhere/nw-tracker/server/node_modules/better-sqlite3/lib/methods/wrappers.js:5:21)",
    "    at recordRuntimeError (/opt/elsewhere/nw-tracker/server/src/runtimeErrors.ts:230:7)",
    "    at async handler (file:///opt/elsewhere/nw-tracker/server/src/routes/conditions.ts:41:3)",
    "    at /opt/elsewhere/nw-tracker/server/src/runtimeErrors.ts:230:7",
    "    at node:internal/process/task_queues:95:5",
    "    at /opt/elsewhere/client-files/vitest/not-in-repo.ts:1:1",
  ].join("\n");

  it("turns the stack's frames in this repository into code pointers, innermost first", () => {
    const pointers = inRepoStackFrames(stack);
    expect(pointers.map((p) => `${p.file}:${p.line}`)).toEqual(["server/src/runtimeErrors.ts:230", "server/src/routes/conditions.ts:41"]);
    expect(pointers[0]?.change).toContain("recordRuntimeError");
  });

  it("writes a code_bug finding the contract takes, with the running job of a SQLITE_BUSY", () => {
    const error: StoredError = {
      ref: "runtime_error_signatures:0000000000000000",
      site: "POST /api/vitest/:id",
      error_class: "SqliteError[SQLITE_BUSY]",
      message_norm: "database is locked",
      stack,
      count: 2,
      first_seen: "2096-01-01 10:00:00",
      last_seen: "2096-01-01 11:00:00",
    };
    const slice: StackErrorSlice = {
      key: "error:0000000000000000",
      error,
      running_jobs: [{ id: 41, kind: "ingest.nightly", started_at: "2096-01-01T10:30:00.000Z" }],
    };
    const r = stackErrorFinding(slice);
    expect(r?.draft.verdict).toBe("code_bug");
    expect(r?.draft.options[0]?.code_pointers).toHaveLength(2);
    expect(r?.draft.evidence.some((e) => e.ref === "jobs:41")).toBe(true);
    const parsed = conditionFindingSubmitSchema.safeParse({
      ...r?.draft,
      condition_key: slice.key,
      episode_message_id: 1,
      basis_message_id: 1,
      answers_seen: [],
      snapshot_at: "2096-01-01T12:00:00.000Z",
      job_id: 1,
    });
    expect(parsed.success).toBe(true);
    expect(stackErrorFinding({ ...slice, error: { ...error, stack: "Error: x\n    at node:internal/x:1:1" } })).toBeNull();
    expect(stackErrorFinding({ ...slice, error: null })).toBeNull();
  });
});
