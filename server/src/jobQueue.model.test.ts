import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "./db.js";
import type { FeederAnswer } from "./ingestRunScheduler.js";
import { MANUAL_ENQUEUED_BY, SCHEDULER_ENQUEUED_BY, enqueueIngestRun, enqueueIngestUnitRun } from "./ingestRunScheduler.js";
import { DEPLOY_STALE_AFTER_MS, claimNextJob, completeClaimedJob, enqueueClaimedJob } from "./jobClaims.js";
import { completeJob, heartbeatJob, type JobRow } from "./jobQueue.js";
import { jobQueueTick, type JobQueueTickContext } from "./jobQueueExecutor.js";
import { buildJobQueuePayload, cancelQueuedJob, retryJob } from "./jobQueueView.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

/**
 * A model-based test of the job queue and the deploy claim: random sequences of queue operations
 * run against the real queue (the `jobs` table through its public functions) and against a small
 * model written from the documented rules (ingest-protocol.md «The job queue», AGENTS.md «The
 * primary is a home server deploying from GitHub main»), and the two must agree after every step.
 *
 * Time enters only as the `now` every queue function takes: the model holds the clock.
 *
 * The documented rules the model states:
 * - one queued job per dedupe key; enqueueing again updates it (newest payload, earliest
 *   not_before, the newer stale_after); a running job is never modified;
 * - a running job silent past its lease (last heartbeat or claim + lease) is lost, and holds nothing;
 * - a queued job past its stale_after never starts (a deploy goes stale 15 min after the agent last
 *   asked; a scheduled hourly one hour after its slot);
 * - the ingest jobs share one service: at most one runs; the best due one starts (priority, then
 *   not_before, then age);
 * - a deploy starts only when nothing runs, nothing starts while it runs, and once one is due
 *   nothing else starts; it is claimed by the agent, never dispatched by the executor;
 * - the test gate (docs/deploy-gate-job-plan.md) is claimed by the agent only when no other job
 *   runs and nothing better is due; once running it holds nothing (an ingest run starts beside it)
 *   but a deploy waits for it; its heartbeat's progress shows on its row until it ends; a failed or
 *   lost one is retried as a new gate job while no later gate or deploy arrived (the deploy that
 *   waited for it aside);
 * - a deploy enqueued while its commit's newest gate is queued, running or done waits for that gate:
 *   while the gate is queued or running the deploy is not due (it drains nothing, never goes stale);
 *   once the gate is done it is an ordinary deploy, whose 15 minutes start when the gate passed; a
 *   gate that ends otherwise (failed, lost, cancelled, superseded) supersedes it at the next tick;
 * - a busy ingest service hands the job back to the queue, offered again 30 s later; a dispatch
 *   that throws hands it back too, offered again 5 minutes later, and the tick goes on;
 * - a report is taken for a running, lost or released (queued) job; done, failed, cancelled and
 *   superseded are final; only a queued job is cancelled; a failed or lost ingest run is retried
 *   as a manual run.
 */

const T0 = Date.parse("2099-06-11T05:00:00.000Z");
const MIN = 60_000;
const INGEST_LEASE_MS = 5 * MIN;
const DEPLOY_LEASE_MS = 20 * MIN;
const GATE_LEASE_MS = 5 * MIN;
const HOURLY_STALE_MS = 60 * MIN;
const RELEASE_RETRY_MS = 30_000;
const DISPATCH_FAILURE_RETRY_MS = 5 * MIN;
const SHA = "c".repeat(40);
/** The one unit this test queues unit runs for. */
const UNIT = { poll: "hourly", unit: "mail" } as const;

type ModelKind = "deploy" | "deploy.gate" | "ingest.nightly" | "ingest.hourly" | "ingest.unit";
type ModelStatus = JobRow["status"];

type ModelJob = {
  id: number;
  kind: ModelKind;
  status: ModelStatus;
  priority: number;
  notBefore: number | null;
  staleAfter: number | null;
  createdAt: number;
  /** Last claim or heartbeat, while running. */
  lastBeat: number | null;
  lease: number;
  manual: boolean;
  /** What the worker last said it is doing, while running. */
  progress: string | null;
  /** The gate a deploy waits for. */
  waitsFor: number | null;
};

type Model = { now: number; jobs: ModelJob[] };
type Real = { ctx: JobQueueTickContext };

const PRIORITY: Record<ModelKind, number> = { deploy: 100, "ingest.nightly": 50, "ingest.unit": 45, "ingest.hourly": 40, "deploy.gate": 10 };
const LEASE: Record<ModelKind, number> = {
  deploy: DEPLOY_LEASE_MS,
  "deploy.gate": GATE_LEASE_MS,
  "ingest.nightly": INGEST_LEASE_MS,
  "ingest.unit": INGEST_LEASE_MS,
  "ingest.hourly": INGEST_LEASE_MS,
};
const isIngest = (k: ModelKind) => k !== "deploy" && k !== "deploy.gate";

function lapsed(j: ModelJob, t: number): boolean {
  if (j.lastBeat == null) throw new Error(`model: running job ${j.id} has no beat`);
  return j.lastBeat + j.lease <= t;
}

function stale(j: ModelJob, t: number): boolean {
  return j.staleAfter != null && j.staleAfter <= t;
}

/**
 * Whether a queued job's wait for another job lets it be judged at all: `after` while that job is
 * queued or running (a lapsed lease counts as lost), `orphaned` once it ended other than done,
 * `free` when it waits for nothing or that job is done.
 */
function waitState(m: Model, j: ModelJob): "free" | "after" | "orphaned" {
  if (j.waitsFor == null) return "free";
  const dep = m.jobs.find((o) => o.id === j.waitsFor);
  if (!dep) throw new Error(`model: job ${j.id} waits for a missing job ${j.waitsFor}`);
  if (dep.status === "queued" || (dep.status === "running" && !lapsed(dep, m.now))) return "after";
  return dep.status === "done" ? "free" : "orphaned";
}

/** Stale as the queue judges it: a job still waiting for another never is. */
function staleNow(m: Model, j: ModelJob): boolean {
  return waitState(m, j) === "free" && stale(j, m.now);
}

function liveRunning(m: Model): ModelJob[] {
  return m.jobs.filter((j) => j.status === "running" && !lapsed(j, m.now));
}

function queuedDeploy(m: Model): ModelJob | null {
  return m.jobs.find((j) => j.kind === "deploy" && j.status === "queued") ?? null;
}

function queuedGate(m: Model): ModelJob | null {
  return m.jobs.find((j) => j.kind === "deploy.gate" && j.status === "queued") ?? null;
}

function before(a: ModelJob, b: ModelJob): boolean {
  if (a.priority !== b.priority) return a.priority > b.priority;
  const an = a.notBefore ?? -Infinity;
  const bn = b.notBefore ?? -Infinity;
  if (an !== bn) return an < bn;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt;
  return a.id < b.id;
}

/** The one job the documented rules let start now, or null. */
function grant(m: Model): ModelJob | null {
  const t = m.now;
  const live = liveRunning(m);
  if (live.some((j) => j.kind === "deploy")) return null;
  const deploy = queuedDeploy(m);
  // A deploy still waiting for its gate, or whose gate failed, is not due.
  if (deploy && waitState(m, deploy) === "free" && !stale(deploy, t)) return live.length === 0 ? deploy : null;
  // The ingest jobs share one service; a running gate holds nothing.
  if (live.some((j) => isIngest(j.kind))) return null;
  let best: ModelJob | null = null;
  for (const j of m.jobs) {
    if (j.status !== "queued" || !isIngest(j.kind) || stale(j, t)) continue;
    if (j.notBefore != null && j.notBefore > t) continue;
    if (!best || before(j, best)) best = j;
  }
  if (best) return best;
  // The gate starts only when nothing runs (a running gate included) and nothing better starts.
  const gate = queuedGate(m);
  return gate && !stale(gate, t) && live.length === 0 ? gate : null;
}

function dedupeKey(kind: ModelKind): string {
  return kind === "ingest.unit" ? `ingest.unit:${UNIT.poll}:${UNIT.unit}` : kind;
}

/** Enqueue in the model: coalesce into the queued job with the key, else a new one with `id`. */
function modelEnqueue(
  m: Model,
  id: number,
  kind: ModelKind,
  incoming: { notBefore: number | null; staleAfter: number | null; manual: boolean }
): void {
  // A deploy waits for its commit's newest gate while that one is queued, running or done (every
  // job here is for one commit).
  const gate = kind === "deploy" ? [...m.jobs].reverse().find((j) => j.kind === "deploy.gate") : undefined;
  const waitsFor = gate && (gate.status === "queued" || gate.status === "running" || gate.status === "done") ? gate.id : null;
  const existing = m.jobs.find((j) => j.status === "queued" && dedupeKey(j.kind) === dedupeKey(kind));
  if (existing) {
    expect(id, "coalesced into the queued job of its key").toBe(existing.id);
    existing.notBefore = existing.notBefore == null || incoming.notBefore == null ? null : Math.min(existing.notBefore, incoming.notBefore);
    existing.staleAfter = incoming.staleAfter;
    existing.manual = existing.manual || incoming.manual;
    existing.waitsFor = waitsFor;
    return;
  }
  expect(m.jobs.some((j) => j.id === id), "a new job gets a new id").toBe(false);
  m.jobs.push({
    id,
    kind,
    status: "queued",
    priority: PRIORITY[kind],
    notBefore: incoming.notBefore,
    staleAfter: incoming.staleAfter,
    createdAt: m.now,
    lastBeat: null,
    lease: LEASE[kind],
    manual: incoming.manual,
    progress: null,
    waitsFor,
  });
}

function pick(m: Model, index: number): ModelJob {
  const j = m.jobs[index % m.jobs.length];
  if (!j) throw new Error("model: no job to pick");
  return j;
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());

// The queue must start empty: the person's history (finished jobs, their runs) and whatever an
// earlier file of this fork left queued or running are set aside for the file and put back after it.
setPersonJobHistoryAside();

let messageFloor = 0;

function allJobs(): JobRow[] {
  return db.prepare(`SELECT * FROM jobs ORDER BY id`).all() as JobRow[];
}

/** Empty the queue and the run table; drop the messages this file wrote (lost jobs, lost runs). */
function cleanUp(): void {
  db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messageFloor);
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
}

/** The model and the queue agree; the queue keeps the documented promises. Run after every command. */
function checkInvariants(m: Model): void {
  const t = m.now;
  const rows = allJobs();
  expect(rows.map((r) => r.id)).toEqual(m.jobs.map((j) => j.id));
  for (const j of m.jobs) {
    const r = rows.find((row) => row.id === j.id);
    if (!r) throw new Error(`job ${j.id} is missing`);
    expect({ id: r.id, kind: r.kind, status: r.status, waits_for: r.waits_for }).toEqual({ id: j.id, kind: j.kind, status: j.status, waits_for: j.waitsFor });
    if (j.status === "queued") expect({ not_before: r.not_before, stale_after: r.stale_after }).toEqual({ not_before: iso(j.notBefore), stale_after: iso(j.staleAfter) });
    if (j.status === "running") expect({ beat: r.heartbeat_at ?? r.claimed_at, progress: r.progress }).toEqual({ beat: iso(j.lastBeat), progress: j.progress });
  }

  // One queued job per dedupe key.
  const keys = rows.filter((r) => r.status === "queued" && r.dedupe_key != null).map((r) => r.dedupe_key);
  expect(new Set(keys).size).toBe(keys.length);

  // Exclusion among the jobs whose lease holds: one ingest run at a time; a running deploy runs alone.
  const live = rows.filter((r) => r.status === "running" && Date.parse(r.heartbeat_at ?? r.claimed_at ?? "") + r.lease_ms > t);
  expect(live.filter((r) => r.kind !== "deploy" && r.kind !== "deploy.gate").length).toBeLessThanOrEqual(1);
  expect(live.filter((r) => r.kind === "deploy.gate").length).toBeLessThanOrEqual(1);
  if (live.some((r) => r.kind === "deploy")) expect(live.map((r) => r.kind)).toEqual(["deploy"]);

  // The Activity page shows the same queue.
  const view = buildJobQueuePayload(new Date(t), 200);
  const own = (ids: { id: number }[]) => ids.map((v) => v.id);
  expect(own(view.running)).toEqual(m.jobs.filter((j) => j.status === "running").map((j) => j.id));
  expect(own(view.queued)).toEqual(m.jobs.filter((j) => j.status === "queued").map((j) => j.id));
  const granted = grant(m);
  for (const v of view.running) {
    const j = m.jobs.find((mj) => mj.id === v.id);
    if (j?.lastBeat != null) expect(v.lease_expires_at).toBe(iso(j.lastBeat + j.lease));
    expect({ id: v.id, progress: v.progress }).toEqual({ id: v.id, progress: j?.progress ?? null });
  }
  for (const v of view.queued) {
    const j = m.jobs.find((mj) => mj.id === v.id);
    if (!j) continue;
    // A queued job shows why it waits unless it would start now, has gone stale, or its gate failed.
    const startsOrStale = staleNow(m, j) || waitState(m, j) === "orphaned" || granted?.id === j.id;
    expect({ id: j.id, waits: v.waiting != null }).toEqual({ id: j.id, waits: !startsOrStale });
  }
}

type Cmd = fc.AsyncCommand<Model, Real>;

class EnqueueDeploy implements Cmd {
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    const { job } = enqueueClaimedJob({ kind: "deploy", sha: SHA, reason: "model" }, new Date(m.now));
    modelEnqueue(m, job.id, "deploy", { notBefore: null, staleAfter: m.now + DEPLOY_STALE_AFTER_MS, manual: false });
    checkInvariants(m);
  }
  toString(): string {
    return "enqueueDeploy";
  }
}

class EnqueueGate implements Cmd {
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    const { job } = enqueueClaimedJob({ kind: "deploy.gate", sha: SHA, reason: "model" }, new Date(m.now));
    modelEnqueue(m, job.id, "deploy.gate", { notBefore: null, staleAfter: m.now + DEPLOY_STALE_AFTER_MS, manual: false });
    checkInvariants(m);
  }
  toString(): string {
    return "enqueueGate";
  }
}

class EnqueueIngest implements Cmd {
  constructor(
    readonly kind: "ingest.nightly" | "ingest.hourly",
    readonly manual: boolean
  ) {}
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    const now = new Date(m.now);
    const poll = this.kind === "ingest.nightly" ? "nightly" : "hourly";
    const by = this.manual ? MANUAL_ENQUEUED_BY : SCHEDULER_ENQUEUED_BY;
    const { job } = enqueueIngestRun(poll, now, this.manual ? "manual: model" : "slot: model", by, now, this.manual);
    // Documented: a scheduled hourly goes stale an hour after its slot (here the enqueue instant);
    // a manual run, or a scheduled one folded into a queued manual one, never does.
    const queued = m.jobs.find((j) => j.status === "queued" && j.kind === this.kind);
    const manual = this.manual || (queued?.manual ?? false);
    const staleAfter = this.kind === "ingest.hourly" && !manual ? m.now + HOURLY_STALE_MS : null;
    modelEnqueue(m, job.id, this.kind, { notBefore: m.now, staleAfter, manual: this.manual });
    checkInvariants(m);
  }
  toString(): string {
    return `enqueue(${this.kind}${this.manual ? ", manual" : ""})`;
  }
}

class EnqueueUnit implements Cmd {
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    const { job } = enqueueIngestUnitRun(UNIT.poll, UNIT.unit, new Date(m.now));
    modelEnqueue(m, job.id, "ingest.unit", { notBefore: m.now, staleAfter: null, manual: true });
    checkInvariants(m);
  }
  toString(): string {
    return "enqueueUnit";
  }
}

/** The executor's tick (`restarted`: a freshly booted executor, with no memory of earlier ticks). */
class ExecutorTick implements Cmd {
  constructor(
    readonly answer: "accepted" | "busy" | "throws",
    readonly restarted: boolean
  ) {}
  check(): boolean {
    return true;
  }
  async run(m: Model, r: Real): Promise<void> {
    const t = m.now;
    if (this.restarted) r.ctx = { request: r.ctx.request, notified: new Set() };
    const outcome = this.answer;
    const ctx: JobQueueTickContext = {
      request: async (): Promise<FeederAnswer> => {
        if (outcome === "throws") throw new Error("model: the dispatch broke");
        return outcome === "accepted" ? { status: "accepted" } : { status: "busy", detail: "model: busy" };
      },
      notified: r.ctx.notified,
    };
    const deployDue = (() => {
      const d = queuedDeploy(m);
      return d != null && waitState(m, d) === "free" && !stale(d, t);
    })();
    const deployRunning = liveRunning(m).some((j) => j.kind === "deploy");
    const runningBefore = new Set(allJobs().filter((row) => row.status === "running").map((row) => row.id));

    await jobQueueTick(new Date(t), ctx);

    // Model: lapsed leases are written off, stale jobs and deploys whose gate failed superseded (all
    // judged on the queue as it was), then the best due ingest run starts (a deploy is never
    // dispatched here: the agent claims it).
    const ends = m.jobs.map((j) =>
      j.status === "running" && lapsed(j, t) ? "lost" : j.status === "queued" && (staleNow(m, j) || waitState(m, j) === "orphaned") ? "superseded" : null
    );
    m.jobs.forEach((j, i) => {
      const end = ends[i];
      if (end) j.status = end;
    });
    const g = grant(m);
    if (g && isIngest(g.kind)) {
      if (outcome === "accepted") {
        g.status = "running";
        g.lastBeat = t;
        g.progress = null;
      } else {
        g.notBefore = t + (outcome === "throws" ? DISPATCH_FAILURE_RETRY_MS : RELEASE_RETRY_MS);
      }
    }
    if (deployDue || deployRunning) {
      // Nothing new starts while a deploy is due or running.
      expect(allJobs().filter((row) => row.status === "running" && !runningBefore.has(row.id))).toEqual([]);
    }
    checkInvariants(m);
  }
  toString(): string {
    return `tick(${this.answer}${this.restarted ? ", restarted" : ""})`;
  }
}

/** The deploy agent's claim of its deploy or of its test gate. */
class Claim implements Cmd {
  constructor(readonly kind: "deploy" | "deploy.gate") {}
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    const liveBefore = liveRunning(m).length;
    const answer = claimNextJob(this.kind, "deploy-agent", new Date(m.now));
    const g = grant(m);
    const queued = this.kind === "deploy" ? queuedDeploy(m) : queuedGate(m);
    if (g && g.kind === this.kind) {
      expect(answer.job?.id).toBe(g.id);
      // Both start only when nothing else runs.
      expect(liveBefore).toBe(0);
      g.status = "running";
      g.lastBeat = m.now;
      g.progress = null;
    } else {
      expect(answer.job).toBeNull();
      // A job the agent stopped asking for is never granted after 15 minutes.
      if (queued && staleNow(m, queued)) expect(answer.waiting).toBe("the queued job went stale");
    }
    checkInvariants(m);
  }
  toString(): string {
    return `claim(${this.kind})`;
  }
}

class Heartbeat implements Cmd {
  constructor(
    readonly index: number,
    readonly progress: string | undefined
  ) {}
  check(m: Readonly<Model>): boolean {
    return m.jobs.length > 0;
  }
  async run(m: Model): Promise<void> {
    const j = pick(m, this.index);
    const ok = heartbeatJob(j.id, new Date(m.now), this.progress);
    const expected = j.status === "running" && !lapsed(j, m.now);
    expect({ id: j.id, status: j.status, accepted: ok }).toEqual({ id: j.id, status: j.status, accepted: expected });
    if (expected) {
      j.lastBeat = m.now;
      // A heartbeat without progress keeps the last one.
      if (this.progress !== undefined) j.progress = this.progress;
    }
    checkInvariants(m);
  }
  toString(): string {
    return `heartbeat(#${this.index}${this.progress ? `, ${this.progress}` : ""})`;
  }
}

class Complete implements Cmd {
  constructor(
    readonly index: number,
    readonly ok: boolean
  ) {}
  check(m: Readonly<Model>): boolean {
    return m.jobs.length > 0;
  }
  async run(m: Model): Promise<void> {
    const j = pick(m, this.index);
    const now = new Date(m.now);
    const report = () =>
      j.kind === "deploy" || j.kind === "deploy.gate"
        ? completeClaimedJob(j.id, { ok: this.ok, result: null, error: this.ok ? null : "model: failed" }, now)
        : completeJob(j.id, { ok: this.ok, error: this.ok ? null : "model: failed" }, now);
    if (j.status === "running" || j.status === "lost" || j.status === "queued") {
      expect(report().status).toBe(this.ok ? "done" : "failed");
      j.status = this.ok ? "done" : "failed";
      // A gate that passed restarts the stale clock of the deploy waiting for it.
      if (this.ok && j.kind === "deploy.gate") {
        for (const d of m.jobs) if (d.status === "queued" && d.waitsFor === j.id && d.staleAfter != null) d.staleAfter = m.now + DEPLOY_STALE_AFTER_MS;
      }
    } else {
      expect(report).toThrow(/not waiting for a report/);
    }
    checkInvariants(m);
  }
  toString(): string {
    return `complete(#${this.index}, ${this.ok ? "ok" : "failed"})`;
  }
}

class Cancel implements Cmd {
  constructor(readonly index: number) {}
  check(m: Readonly<Model>): boolean {
    return m.jobs.length > 0;
  }
  async run(m: Model): Promise<void> {
    const j = pick(m, this.index);
    const out = cancelQueuedJob(j.id, new Date(m.now));
    expect(out.ok).toBe(j.status === "queued");
    if (j.status === "queued") j.status = "cancelled";
    checkInvariants(m);
  }
  toString(): string {
    return `cancel(#${this.index})`;
  }
}

class Retry implements Cmd {
  constructor(readonly index: number) {}
  check(m: Readonly<Model>): boolean {
    return m.jobs.length > 0;
  }
  async run(m: Model): Promise<void> {
    const j = pick(m, this.index);
    const out = retryJob(j.id, new Date(m.now));
    // A test gate only while no later gate or deploy arrived (its commit is still the one to test).
    const newestAgentJob = !m.jobs.some((o) => o.id > j.id && (o.kind === "deploy" || o.kind === "deploy.gate") && o.waitsFor !== j.id);
    const retried = j.kind !== "deploy" && (j.status === "failed" || j.status === "lost") && (j.kind !== "deploy.gate" || newestAgentJob);
    expect(out.ok).toBe(retried);
    if (retried) {
      // Queued again as a manual run of the same kind (into the queued one, if any): modelEnqueue
      // checks the id is the queued one or a new one. A gate is queued again for its commit, like
      // the agent's own enqueue.
      const queued = allJobs().find((r) => r.status === "queued" && r.kind === j.kind);
      if (!queued) throw new Error(`retry of job ${j.id} queued nothing`);
      if (j.kind === "deploy.gate") modelEnqueue(m, queued.id, j.kind, { notBefore: null, staleAfter: m.now + DEPLOY_STALE_AFTER_MS, manual: false });
      else modelEnqueue(m, queued.id, j.kind, { notBefore: m.now, staleAfter: null, manual: true });
    }
    checkInvariants(m);
  }
  toString(): string {
    return `retry(#${this.index})`;
  }
}

class Advance implements Cmd {
  constructor(readonly ms: number) {}
  check(): boolean {
    return true;
  }
  async run(m: Model): Promise<void> {
    m.now += this.ms;
    checkInvariants(m);
  }
  toString(): string {
    return `advance(${Math.round(this.ms / 1000)} s)`;
  }
}

const index = fc.nat({ max: 20 });
const commands = fc.commands(
  [
    fc.constant(new EnqueueDeploy()),
    fc.constant(new EnqueueGate()),
    fc.tuple(fc.constantFrom("ingest.nightly" as const, "ingest.hourly" as const), fc.boolean()).map(([k, manual]) => new EnqueueIngest(k, manual)),
    fc.constant(new EnqueueUnit()),
    fc.tuple(fc.constantFrom("accepted" as const, "busy" as const, "throws" as const), fc.boolean()).map(([a, restarted]) => new ExecutorTick(a, restarted)),
    fc.constantFrom("deploy" as const, "deploy.gate" as const).map((k) => new Claim(k)),
    fc.tuple(index, fc.constantFrom(undefined, "server tests", "client lint")).map(([i, p]) => new Heartbeat(i, p)),
    fc.tuple(index, fc.boolean()).map(([i, ok]) => new Complete(i, ok)),
    index.map((i) => new Cancel(i)),
    index.map((i) => new Retry(i)),
    // Small steps, steps past an ingest lease (5 min), past the deploy stale limit (15 min) and
    // past the deploy lease (20 min) and past a scheduled hourly's hour.
    fc
      .oneof(fc.integer({ min: 0, max: 90_000 }), fc.integer({ min: 4 * MIN, max: 6 * MIN }), fc.integer({ min: 14 * MIN, max: 21 * MIN }), fc.integer({ min: 55 * MIN, max: 65 * MIN }))
      .map((ms) => new Advance(ms)),
  ],
  { maxCommands: 40, size: "max" }
);

const previousSchedulerFlag = process.env.INGEST_SCHEDULER_ENABLED;

beforeAll(() => {
  // Retry needs the scheduler on (`retryJob`); the suite's setup restores env after the file.
  process.env.INGEST_SCHEDULER_ENABLED = "1";
  vi.spyOn(console, "log").mockImplementation(() => {});
  messageFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  cleanUp();
});

afterAll(() => {
  cleanUp();
  if (previousSchedulerFlag === undefined) delete process.env.INGEST_SCHEDULER_ENABLED;
  else process.env.INGEST_SCHEDULER_ENABLED = previousSchedulerFlag;
});

describe("job queue model", () => {
  it("agrees with the documented rules over random operation sequences", async () => {
    await fc.assert(
      fc.asyncProperty(commands, async (cmds) => {
        cleanUp();
        const setup = () => ({
          model: { now: T0, jobs: [] } satisfies Model,
          real: { ctx: { request: async (): Promise<FeederAnswer> => ({ status: "accepted" }), notified: new Set<string>() } } satisfies Real,
        });
        await fc.asyncModelRun(setup, cmds);
      }),
      { numRuns: 100 }
    );
  }, 30_000);
});
