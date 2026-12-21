/**
 * The rule shared by the families that report code failing (docs/everything-attention-plan.md §4.4:
 * `error:`, `scheduler-run:`, `check-failed:`, `cache-warm`): the failure's stored error — its class,
 * where it happened and the top of its stack — becomes a `code_bug` finding whose code pointers are
 * the stack's frames in this repository. A `SQLITE_BUSY` error also says which queue job was running
 * when it was last seen. A failure with no stored error, or whose stack has no frame here, is left to
 * the «no coded rule fits» finding.
 */
import { latestStoredErrorAtSite } from "../../runtimeErrors.js";
import { ruleDecides, type FindingDraft, type RulesFinding } from "../investigate/rulesDraft.js";
import { dateFromSqliteUtc } from "../../sqliteUtc.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CodePointer } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../../db.js";
import type { TriageFamilyModule } from "./types.js";

/** A failure's error as stored: one row of the family's own table (`ref` names it, `<table>:<id>`). */
export type StoredError = {
  ref: string;
  site: string;
  error_class: string;
  /** The message with what varies taken out (`normalizeErrorMessage`). */
  message_norm: string;
  /** The top of the stack of one occurrence (null: none was kept). */
  stack: string | null;
  count: number;
  /** UTC, `YYYY-MM-DD HH:MM:SS`. */
  first_seen: string;
  last_seen: string;
};

type RunningJob = { id: number; kind: string; started_at: string };

export type StackErrorSlice = {
  key: string;
  /** Null: the family keeps no structured error for this key. */
  error: StoredError | null;
  /** The queue jobs running when a `SQLITE_BUSY` error was last seen (empty for any other class). */
  running_jobs: RunningJob[];
};

/** At most this many code pointers (the contract's cap). */
const MAX_POINTERS = 5;
const REPO_TOP_DIRS = ["server", "ingest", "client"] as const;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** A frame of a V8 stack: the function (when named) and the location, `<path>:<line>:<column>`. */
const FRAME = /^\s*at\s+(?:(.+?)\s+\()?(?:file:\/\/)?([^\s()]+):(\d+):\d+\)?\s*$/;

/**
 * The stack's frames in this repository, innermost first, as code pointers: a frame's path is cut at
 * the first `server/`, `ingest/` or `client/` segment from which the file exists here (the stack
 * was written by another checkout of the repo). Dependencies (`node_modules`) and Node's own frames
 * are left out.
 */
export function inRepoStackFrames(stack: string, exists: (repoPath: string) => boolean = (p) => fs.existsSync(path.join(repoRoot, p))): CodePointer[] {
  const out: CodePointer[] = [];
  const seen = new Set<string>();
  for (const line of stack.split("\n")) {
    const m = FRAME.exec(line);
    if (m == null) continue;
    const [, fn, location, lineText] = m;
    if (location == null || lineText == null || location.includes("/node_modules/")) continue;
    const parts = location.split("/");
    let repoPath: string | null = null;
    for (const [i, part] of parts.entries()) {
      if (!(REPO_TOP_DIRS as readonly string[]).includes(part)) continue;
      const candidate = parts.slice(i).join("/");
      if (exists(candidate)) {
        repoPath = candidate;
        break;
      }
    }
    if (repoPath == null) continue;
    const lineNo = Number(lineText);
    const id = `${repoPath}:${lineNo}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const where = fn == null ? "" : ` (in ${fn.replace(/^async\s+/, "")})`;
    out.push({
      file: repoPath,
      line: lineNo,
      change: `Frame ${out.length + 1} of the error's stack${where}: the error passed here. Read it, from the innermost frame out.`.slice(0, 400),
    });
    if (out.length >= MAX_POINTERS) break;
  }
  return out;
}

/** The queue jobs running at `lastSeen` (UTC, SQLite's format), when the error is a `SQLITE_BUSY` (the write lock was held). */
export function runningJobsAtBusyError(error: StoredError): RunningJob[] {
  if (!error.error_class.endsWith("[SQLITE_BUSY]")) return [];
  const at = dateFromSqliteUtc(error.last_seen).toISOString();
  return db
    .prepare(
      `SELECT id, kind, started_at FROM jobs
       WHERE started_at IS NOT NULL AND started_at <= ? AND (finished_at IS NULL OR finished_at >= ?)
       ORDER BY started_at, id`
    )
    .all(at, at) as RunningJob[];
}

/** The rule: a `code_bug` finding pointing at the stack's frames here, or null when there is no stored error or no frame here. */
export function stackErrorFinding(slice: StackErrorSlice, exists?: (repoPath: string) => boolean): RulesFinding | null {
  const e = slice.error;
  if (e == null || e.stack == null) return null;
  const pointers = inRepoStackFrames(e.stack, exists);
  if (pointers.length === 0) return null;
  const evidence: FindingDraft["evidence"] = [
    { kind: "row" as const, ref: e.ref, note: `${e.error_class} at ${e.site}: its stack, as first seen, is kept in this row only.`.slice(0, 300) },
    ...pointers.map((p) => ({ kind: "file" as const, ref: `${p.file}:${p.line ?? 1}`, note: "A frame of the error's stack in this repository." })),
    ...slice.running_jobs.map((j) => ({
      kind: "row" as const,
      ref: `jobs:${j.id}`,
      note: `The queue job ${j.kind} was running when the error was last seen (started ${j.started_at}): it may have held the write lock.`.slice(0, 300),
    })),
  ];
  return ruleDecides({
    verdict: "code_bug",
    confidence: "low",
    summary: `${e.error_class} at ${e.site}, seen ${e.count} time${e.count === 1 ? "" : "s"} from ${e.first_seen} to ${e.last_seen} UTC: ${e.message_norm}`,
    evidence,
    options: [
      {
        id: "a",
        label: "Fix the code the error passed through",
        why: "The stack's frames in this repository, innermost first. Coded rules read only the stack: what the failing call was given is not on file, so the fix may be elsewhere.",
        actions: [],
        code_pointers: pointers,
        pattern: null,
        proof: null,
      },
    ],
  });
}

/** The error a condition stored for itself, under its own key as the site (`storeConditionError`). */
export function errorStoredUnderKey(key: string): StoredError | null {
  const row = latestStoredErrorAtSite(key);
  if (row == null) return null;
  const { hash, sample_stack, ...rest } = row;
  return { ...rest, ref: `runtime_error_signatures:${hash}`, stack: sample_stack };
}

/** A family whose rule is the stored error's stack; `storedError` reads the key's error (null: none is stored for this family). */
export function stackErrorFamily(storedError: (key: string) => StoredError | null, missingEvidence: string): TriageFamilyModule<StackErrorSlice> {
  return {
    cutSlice: (key) => {
      const error = storedError(key);
      return { key, error, running_jobs: error == null ? [] : runningJobsAtBusyError(error) };
    },
    explain: (slice) => stackErrorFinding(slice),
    missingEvidence,
  };
}
