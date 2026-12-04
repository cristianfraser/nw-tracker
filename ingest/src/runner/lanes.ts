import type { IngestRunPlannedUnit, IngestRunProgress, IngestRunRunningStep, IngestRunStep, IngestRunUnit, IngestRunUnitState, RunUnitDescription } from "nw-tracker-contracts";
import type { AtomResource, StepOutcome, StepRunner } from "./steps.js";

/**
 * Parallel lanes inside one run (docs/ingest-polls-plan.md, «Parallel lanes»).
 *
 * A poll declares its work as **units**, in today's order: each unit is a short chain of steps (its
 * own gates inside), and names the units it must wait for (`after`) — the data it reads that an
 * earlier unit brings in (`needs` / `provides` in `atoms.ts`; `lanes.test.ts` holds every poll to
 * them). Units without a path between them are lanes: with {@link LaneOptions.parallel} they run
 * at the same time, a unit starting once every unit it waits for has settled (a barrier); without,
 * the units run one after another in declared order — the sequence the polls ran before lanes.
 *
 * - **Resources.** At most one step at a time holds an exclusive resource: the inbox folder, and
 *   each browser session — Santander, Lider BCI and each portal; unless
 *   {@link LaneOptions.parallelBankSessions}, they all share one lock (one browser window at a
 *   time, taken in the order the units asked). Gmail, HTTP and the server are shared. A step's
 *   time limit starts when it spawns, after its wait for the lock.
 * - **Report order.** The run report lists the steps in declared order — each unit's steps in the
 *   order it ran them, units in the order the poll declared them — whatever finished first, so the
 *   report is the same with lanes on or off. Log lines are written as they happen.
 * - **Fail-soft.** A failed or timed-out step is an outcome, not a throw: the other lanes go on. A
 *   unit that throws (a bug) settles as failed; the units waiting for it do not start; the others
 *   finish, and {@link LanePlan.finish} then throws the first error in declared order, after
 *   every unit settled (the run's log stays open until then).
 * - **Gate values** come from the return value of a unit waited for, never a shared variable: a gate
 *   that read a lane's count before the lane settled would read nothing.
 * - **The run's shape.** Given a {@link RunShape}, the plan records each unit as declared (its name
 *   and stage from the poll's table, the units it waits for) and what became of it, into a list the
 *   caller holds — so a run whose poll throws still reports its shape — and tags each step with its
 *   unit (the record itself: `finish` matches records by identity), and each step a unit's gate
 *   skips (`skip`: label and reason) on the unit. When {@link LanePlan.finish} is
 *   called every unit has been declared, so it first hands the declared units, without outcomes,
 *   to {@link RunShape.onDeclared}: the run's planned shape, sent before anything settled.
 * - **Progress.** Given {@link RunShape.onProgress}, the plan hands it the run's whole state each
 *   time it changes — a unit starts or settles, a step starts (once it holds its lock) or ends:
 *   each started unit's state and the steps its gates skipped, the steps that ended in the order
 *   they ended, the steps running.
 *   The caller decides how often to send it; each call is a whole snapshot.
 */

/**
 * The poll's table of units (`runUnits.ts` in the contracts: name, stage, the units each waits for)
 * and, when the run's shape is recorded, where. The table is checked on every run.
 */
export type RunShape = {
  sink: IngestRunUnit[] | null;
  describe: Readonly<Record<string, RunUnitDescription>>;
  /** Called once, when declaration closes (`finish`), with every unit as declared (with a `sink` only). */
  onDeclared?: (units: IngestRunPlannedUnit[]) => void;
  /** Called with the run's whole state each time it changes: a unit or a step starts or ends, a step is skipped (with a `sink` only). */
  onProgress?: (progress: Omit<IngestRunProgress, "seq">) => void;
  /**
   * Solo mode (docs/ingest-diagnostics-plan.md, part 4): run only this unit, by hand. Every other
   * unit the poll declares is not run — it settles at once with its idle value (what its waiters
   * read when it did nothing), nothing recorded for it. The run's shape is the one unit, waiting
   * for nothing; the table check of the waits still applies to every unit, so a table that drifted
   * from the poll still throws. `finish` throws when the poll has no such unit.
   */
  solo?: string;
};

export type LaneOptions = {
  /** Units without a dependency between them run at the same time. */
  parallel: boolean;
  /** The browser sessions (Santander, Lider BCI, the portals) may overlap. */
  parallelBankSessions: boolean;
};

export type Unit<T> = {
  readonly id: string;
  /** Settles with the unit's return value once its steps are done. Await only the units in `after`. */
  readonly done: Promise<T>;
};

type UnitState = { id: string; done: Promise<unknown>; records: IngestRunStep[] };

/** A unit that did not start because a unit it waits for threw. */
class DependencyFailed extends Error {}

/** FIFO lock: `acquire` queues at the moment it is called. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  acquire(): Promise<() => void> {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const ready = this.tail.then(() => release);
    this.tail = this.tail.then(() => released);
    return ready;
  }
}

/**
 * The lock a step's resource takes, or null for a shared resource. The bank sessions and the
 * portals each open a browser window; until a supervised trial allows overlapping ones
 * (`parallelBankSessions`), they share one lock — one window at a time, so a Turnstile check never
 * meets a second window (a failed one latches Lider for 20 h).
 */
export function exclusiveLockKey(resource: AtomResource | undefined, parallelBankSessions: boolean): string | null {
  const browser = resource === "santander-session" || resource === "lider-session" || resource?.startsWith("portal:") === true;
  if (browser) return parallelBankSessions ? resource! : "browser-session";
  if (resource === "inbox") return resource;
  return null;
}

export class LanePlan {
  private readonly units: UnitState[] = [];
  private readonly locks = new Map<string, Mutex>();
  private readonly base: number;
  private finished = false;
  private soloDeclared = false;
  /** Progress: each started unit's state, the steps that ended (in that order), the steps running. */
  private readonly states = new Map<string, IngestRunUnitState>();
  private readonly ended: IngestRunStep[] = [];
  private readonly running = new Set<IngestRunRunningStep>();

  constructor(
    private readonly x: StepRunner,
    private readonly opts: LaneOptions,
    private readonly shape: RunShape
  ) {
    this.base = x.steps.length;
  }

  /**
   * Declare a unit: `run` gets a runner whose steps are this unit's. It starts when the units in
   * `after` have settled (lanes on), or when the unit declared before it has (lanes off).
   */
  unit<T>(
    id: string,
    after: readonly Unit<unknown>[],
    run: (y: StepRunner) => Promise<T>,
    // A unit whose value is read by another's gate says what that gate reads when the unit did not run (solo mode).
    ...idle: undefined extends T ? [idle?: T] : [T] extends [never] ? [idle?: T] : [idle: T]
  ): Unit<T> {
    if (this.finished) throw new Error(`lanes: unit ${id} declared after finish()`);
    const solo = this.shape.solo;
    if (solo !== undefined && id !== solo) {
      this.declare(id, after, false);
      return { id, done: Promise.resolve(idle[0] as T) };
    }
    if (solo !== undefined) this.soloDeclared = true;
    const records: IngestRunStep[] = [];
    const entry = this.declare(id, after, true);
    const waitFor = this.opts.parallel ? after.map((u) => u.done) : this.units.map((u) => u.done);
    const start = Promise.allSettled(waitFor).then((settled) => {
      const failed = settled.find((s) => s.status === "rejected");
      if (failed) throw new DependencyFailed(`${id}: not started, a unit before it failed`);
    });
    const y = this.unitRunner(records, entry);
    const done = start.then(() => {
      if (entry) this.progress(id, "running");
      return run(y);
    });
    // The plan reads every outcome in finish(); a rejection is never unhandled meanwhile. Attached
    // before finish() waits, so the outcome is recorded by the time the plan settles.
    done.then(
      () => {
        if (entry) this.progress(id, "ran");
      },
      (err: unknown) => {
        if (!entry) return;
        entry.outcome = err instanceof DependencyFailed ? "not_started" : "threw";
        this.progress(id, entry.outcome);
      }
    );
    this.units.push({ id, done, records });
    return { id, done };
  }

  /** Wait for every unit, put the report's steps in declared order, and throw the first error. */
  async finish(): Promise<void> {
    this.finished = true;
    if (this.shape.solo !== undefined && !this.soloDeclared) throw new Error(`lanes: the poll has no unit ${this.shape.solo}`);
    const sink = this.shape.sink;
    if (sink) this.shape.onDeclared?.(sink.map(({ id, label, stage, after }) => ({ id, label, stage, after: [...after] })));
    const settled = await Promise.allSettled(this.units.map((u) => u.done));
    const errors = settled.flatMap((s) => (s.status === "rejected" ? [s.reason as unknown] : []));
    // A unit's own error first: it is the cause, a dependency failure only its consequence.
    const first = errors.find((e) => !(e instanceof DependencyFailed)) ?? errors[0];
    const ordered = this.units.flatMap((u) => u.records);
    const ran = this.x.steps.slice(this.base);
    if (ran.length !== ordered.length || ordered.some((r) => !ran.includes(r))) {
      throw first ?? new Error(`lanes: ${ran.length} step(s) recorded but ${ordered.length} ran inside units — a step ran outside a unit`);
    }
    this.x.steps.splice(this.base, ran.length, ...ordered);
    if (first !== undefined) throw first;
  }

  /** Checks the unit against the poll's table (always) and records it when the run's shape is kept. */
  private declare(id: string, after: readonly Unit<unknown>[], record: boolean): IngestRunUnit | null {
    const d = this.shape.describe[id];
    if (!d) throw new Error(`lanes: unit ${id} is not in the poll's unit table`);
    const waits = after.map((u) => u.id);
    const declared = new Set(d.after);
    if (waits.length !== declared.size || !waits.every((w) => declared.has(w))) {
      throw new Error(`lanes: unit ${id} waits for [${waits.join(", ")}] but the poll's unit table says [${d.after.join(", ")}]`);
    }
    if (!record || !this.shape.sink) return null;
    // A solo run waits for nothing: the units it would wait for were not run.
    const entry: IngestRunUnit = { id, label: d.label, stage: d.stage, after: this.shape.solo !== undefined ? [] : waits, outcome: "ran" };
    this.shape.sink.push(entry);
    return entry;
  }

  private unitRunner(records: IngestRunStep[], entry: IngestRunUnit | null): StepRunner {
    const x = this.x;
    const unitId = entry?.id ?? null;
    return {
      steps: records,
      note: (message) => x.note(message),
      skip: (label, reason) => {
        x.skip(label, reason);
        if (entry) {
          (entry.skipped ??= []).push({ label, reason });
          this.progress();
        }
      },
      step: async (label, command): Promise<StepOutcome> => {
        const key = this.opts.parallel ? exclusiveLockKey(command.resource, this.opts.parallelBankSessions) : null;
        const release = key ? await this.lock(key).acquire() : null;
        const now: IngestRunRunningStep | null = unitId !== null ? { unit: unitId, label, started_at: new Date().toISOString() } : null;
        if (now) {
          this.running.add(now);
          this.progress();
        }
        try {
          const outcome = await x.step(label, command);
          // An import that found nothing staged did nothing: a skip on the unit, not a passed step.
          const nothing = outcome.ok ? outcome.result.nothing_to_do : undefined;
          if (nothing && !outcome.record.notices?.length) {
            const at = x.steps.indexOf(outcome.record);
            if (at >= 0) x.steps.splice(at, 1);
            this.unitRunner(records, entry).skip(label, nothing);
            return outcome;
          }
          if (unitId !== null) outcome.record.unit = unitId;
          records.push(outcome.record);
          if (now) this.ended.push(outcome.record);
          return outcome;
        } finally {
          release?.();
          if (now) {
            this.running.delete(now);
            this.progress();
          }
        }
      },
    };
  }

  /** Record a unit's new state (if any) and hand the whole state to `onProgress`. */
  private progress(unitId?: string, state?: IngestRunUnitState): void {
    if (unitId !== undefined && state !== undefined) this.states.set(unitId, state);
    const onProgress = this.shape.onProgress;
    const sink = this.shape.sink;
    if (!onProgress || !sink) return;
    const skippedOf = new Map(sink.map((u) => [u.id, u.skipped]));
    onProgress({
      units: [...this.states].map(([id, st]) => {
        const skipped = skippedOf.get(id);
        return skipped?.length ? { id, state: st, skipped: skipped.map((k) => ({ ...k })) } : { id, state: st };
      }),
      steps: this.ended.map((r) => ({ ...r, unit: r.unit! })),
      running: [...this.running].map((r) => ({ ...r })),
    });
  }

  private lock(key: string): Mutex {
    let m = this.locks.get(key);
    if (!m) this.locks.set(key, (m = new Mutex()));
    return m;
  }
}
