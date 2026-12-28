import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LIDER_HAND_CHECK_COMMAND, SOURCE_IDS, ingestNoticeConditionKey, type IngestRunCompletion, type IngestRunStep, type IngestRunUnit, type SourceId, type SourceSwitches } from "nw-tracker-contracts";
import { appMessagesAttention, insertAppMessage, resolveAppMessagesByHand } from "./appMessages.js";
import { HOURLY_RUN_CONDITION_KEY, NIGHTLY_RUN_CONDITION_KEY } from "./dailyRunLog.js";
import { removeAccountPlacement } from "./accountPlacement.js";
import { db } from "./db.js";
import { applyDefaultColors } from "./defaultColors.js";
import { createImportedAccount } from "./importedAccounts.js";
import { bankLoginConditionKey, bankLoginPushes, ingestUnitConditionKey } from "./ingestRunConditions.js";
import { completeIngestRun, recordHandRun } from "./ingestRuns.js";
import { enqueueJob } from "./jobQueue.js";
import { clearJobs, setPersonJobHistoryAside } from "./test/jobQueueTestUtils.js";

// This file empties the queue and the run table around every test.
setPersonJobHistoryAside();

/** The person's open conditions of the families this file raises, set aside for the file. */
const FAMILIES = ["ingest:", "ingest-unit:", "ingest-notice:", "bank-login:"];
let setAside: number[] = [];
beforeAll(() => {
  const where = FAMILIES.map(() => `substr(condition_key, 1, length(?)) = ?`).join(" OR ");
  setAside = (
    db
      .prepare(`SELECT id FROM app_messages WHERE kind = 'notification' AND resolved_at IS NULL AND (${where})`)
      .all(...FAMILIES.flatMap((f) => [f, f])) as { id: number }[]
  ).map((r) => r.id);
  for (const id of setAside) db.prepare(`UPDATE app_messages SET resolved_at = datetime('now') WHERE id = ?`).run(id);
});
afterAll(() => {
  for (const id of setAside) db.prepare(`UPDATE app_messages SET resolved_at = NULL WHERE id = ?`).run(id);
});

let messageIdFloor = 0;
function clear() {
  clearJobs();
  db.prepare(`DELETE FROM ingest_runs`).run();
  db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(messageIdFloor);
}
beforeEach(() => {
  messageIdFloor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
  clear();
});
afterEach(() => {
  clear();
  db.prepare(`DELETE FROM source_switches`).run();
});

let slotMinute = 0;
/** A requested run of `kind`, as the scheduler leaves it before the report. */
function requested(kind: "nightly" | "hourly" | "mail" | "unit", unit: { poll: string; unit: string } | null = null): number {
  slotMinute += 1;
  const slot = new Date(Date.UTC(2099, 5, 1, 0, slotMinute)).toISOString();
  return (
    db
      .prepare(`INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, requested_at) VALUES (?, ?, ?, ?, 'requested', 'test', ?) RETURNING id`)
      .get(kind, unit?.poll ?? null, unit?.unit ?? null, slot, slot) as { id: number }
  ).id;
}

const NIGHTLY_UNITS = ["santander-session", "mail", "afc", "statement-json", "ledger-integrity", "cfraser-backup"] as const;

/** The nightly's units as declared (a slice of the table), each `ran` unless `outcomes` says otherwise. */
function nightlyUnits(outcomes: Partial<Record<(typeof NIGHTLY_UNITS)[number], IngestRunUnit["outcome"]>> = {}): IngestRunUnit[] {
  const after: Record<string, string[]> = { "statement-json": ["santander-session", "mail", "afc"], "ledger-integrity": ["statement-json"], "cfraser-backup": ["statement-json"] };
  const stage: Record<string, IngestRunUnit["stage"]> = { "santander-session": "start", mail: "start", afc: "brokers", "statement-json": "close", "ledger-integrity": "close", "cfraser-backup": "close" };
  return NIGHTLY_UNITS.map((id) => ({ id, label: id, stage: stage[id]!, after: after[id] ?? [], outcome: outcomes[id] ?? "ran" }));
}

function completion(steps: IngestRunStep[], over: Partial<IngestRunCompletion> = {}): IngestRunCompletion {
  slotMinute += 1;
  const at = new Date(Date.UTC(2099, 5, 1, 0, slotMinute)).toISOString();
  return {
    started_at: at,
    finished_at: at,
    exit_code: steps.filter((s) => !s.ok).length,
    steps,
    dry_run: false,
    activity: false,
    santander: null,
    santander_state: { last_attempt_at: null, last_success_at: null, login_latched: false },
    lider: null,
    lider_state: null,
    ...over,
  };
}

/** A report's switches with every source on but `off`. */
const switchesOff = (...off: SourceId[]): SourceSwitches => Object.fromEntries(SOURCE_IDS.map((s) => [s, !off.includes(s)])) as SourceSwitches;

const ok = (label: string, unit: string, extra: Partial<IngestRunStep> = {}): IngestRunStep => ({ label, ok: true, seconds: 1, unit, ...extra });
const failed = (label: string, unit: string, extra: Partial<IngestRunStep> = {}): IngestRunStep => ({ label, ok: false, seconds: 1, problems: ["boom"], unit, ...extra });

function written(): { kind: string; title: string; body: string; condition_key: string | null; resolved_at: string | null }[] {
  return db.prepare(`SELECT kind, title, body, condition_key, resolved_at FROM app_messages WHERE id > ? ORDER BY id`).all(messageIdFloor) as never;
}

function isOpen(key: string): boolean {
  return db.prepare(`SELECT 1 FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL AND id > ?`).get(key, messageIdFloor) != null;
}

describe("the default colours at the end of a run", () => {
  it("are dealt again over what is still on its default, and by no dry run", () => {
    const id = createImportedAccount({ assetGroupSlug: "cash_eqs__fondo_reserva", name: "vitest-run-colour", importKey: "import:vitest-run-colour" });
    const color = () => db.prepare(`SELECT color_rgb FROM accounts WHERE id = ?`).pluck().get(id);
    try {
      db.prepare(`UPDATE accounts SET color_rgb = '1,1,1', default_color_rgb = '1,1,1' WHERE id = ?`).run(id);
      completeIngestRun(requested("mail"), completion([ok("fetch mail", "mail")], { dry_run: true }));
      expect(color()).toBe("1,1,1");
      completeIngestRun(requested("mail"), completion([ok("fetch mail", "mail")]));
      expect(color()).not.toBe("1,1,1");
      db.prepare(`UPDATE accounts SET color_rgb = '1,1,1', default_color_rgb = '1,1,1' WHERE id = ?`).run(id);
      const at = "2099-06-01T00:00:00.000Z";
      recordHandRun({ command: "vitest:command", started_at: at, finished_at: at, exit_code: 0, dry_run: false, steps: [{ label: "vitest", ok: true, seconds: 1 }] });
      expect(color()).not.toBe("1,1,1");
      db.prepare(`UPDATE accounts SET color_rgb = '1,1,1', default_color_rgb = NULL WHERE id = ?`).run(id);
      completeIngestRun(requested("mail"), completion([ok("fetch mail", "mail")]));
      expect(color()).toBe("1,1,1");
    } finally {
      removeAccountPlacement(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
      applyDefaultColors(db);
    }
  });
});

describe("one key per failed unit", () => {
  it("a nightly with two failed units raises two unit keys and records the run as one keyless log", () => {
    const id = requested("nightly");
    completeIngestRun(
      id,
      completion([ok("fetch Santander", "santander-session"), failed("fetch mail", "mail"), failed("AFC (apply)", "afc", { timed_out: true }), ok("statement JSON", "statement-json")], {
        units: nightlyUnits(),
      })
    );
    const msgs = written();
    const keyed = msgs.filter((m) => m.condition_key != null);
    expect(keyed.map((m) => m.condition_key).sort()).toEqual([ingestUnitConditionKey("nightly", "afc"), ingestUnitConditionKey("nightly", "mail")]);
    expect(keyed.every((m) => m.kind === "notification")).toBe(true);
    const run = msgs.filter((m) => m.condition_key == null);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ kind: "log", title: "Sources poll (full) failed" });
    expect(isOpen(NIGHTLY_RUN_CONDITION_KEY)).toBe(false);
  });

  it("raises a unit key once while it is open", () => {
    for (let i = 0; i < 2; i++) {
      completeIngestRun(requested("nightly"), completion([failed("fetch mail", "mail")], { units: nightlyUnits() }));
    }
    expect(written().filter((m) => m.condition_key === ingestUnitConditionKey("nightly", "mail"))).toHaveLength(1);
  });

  it("a unit run that passes resolves its own key only", () => {
    completeIngestRun(requested("nightly"), completion([failed("fetch mail", "mail"), failed("AFC (apply)", "afc")], { units: nightlyUnits() }));
    completeIngestRun(requested("unit", { poll: "nightly", unit: "afc" }), completion([ok("AFC (apply)", "afc")]));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(false);
    expect(isOpen(ingestUnitConditionKey("nightly", "mail"))).toBe(true);
  });

  it("a failed step whose source was switched off since is settled by its skip; any other failed step still has to pass", () => {
    const skipped = (skips: IngestRunUnit["skipped"]) => nightlyUnits().map((u) => (u.id === "afc" ? { ...u, skipped: skips } : u));
    const off = { label: "AFC (apply)", reason: "afc is switched off (npm run setup)", source: "afc" as const };
    completeIngestRun(requested("nightly"), completion([failed("AFC (apply)", "afc"), failed("AFC mailed cartolas (apply)", "afc")], { units: nightlyUnits() }));
    // The AFC's sign-in is off, and the mailed cartolas' step fails again: the key stays.
    completeIngestRun(requested("nightly"), completion([failed("AFC mailed cartolas (apply)", "afc")], { units: skipped([off]), source_switches: switchesOff("afc") }));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(true);
    completeIngestRun(requested("nightly"), completion([ok("AFC mailed cartolas (apply)", "afc")], { units: skipped([off]), source_switches: switchesOff("afc") }));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(false);

    // A unit with nothing but switched-off steps: no step passes, and its key still ends.
    completeIngestRun(requested("nightly"), completion([failed("fetch Santander", "santander-session")], { units: nightlyUnits() }));
    const units = nightlyUnits().map((u) => (u.id === "santander-session" ? { ...u, skipped: [{ label: "fetch Santander", reason: "santander is switched off (npm run setup)", source: "santander" as const }] } : u));
    completeIngestRun(requested("nightly"), completion([], { units, source_switches: switchesOff("santander") }));
    expect(isOpen(ingestUnitConditionKey("nightly", "santander-session"))).toBe(false);
  });

  it("a skip resolves nothing: the unit must run its failed step again and pass", () => {
    completeIngestRun(requested("nightly"), completion([ok("AFC (fetch)", "afc"), failed("AFC (apply)", "afc")], { units: nightlyUnits() }));
    // The next nightly: the fetch passes, the apply is skipped by its gate (recorded on the unit, not as a step).
    const units = nightlyUnits().map((u) => (u.id === "afc" ? { ...u, skipped: [{ label: "AFC (apply)", reason: "nothing staged" }] } : u));
    completeIngestRun(requested("nightly"), completion([ok("AFC (fetch)", "afc")], { units }));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(true);
    // A unit whose every step was skipped is no pass either.
    completeIngestRun(requested("unit", { poll: "nightly", unit: "afc" }), completion([]));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(true);
    // Once the failed step passes, the unit's key resolves.
    completeIngestRun(requested("nightly"), completion([ok("AFC (fetch)", "afc"), ok("AFC (apply)", "afc")], { units: nightlyUnits() }));
    expect(isOpen(ingestUnitConditionKey("nightly", "afc"))).toBe(false);
  });

  it("a step the polls share ends its unit's key when another poll, or another unit, passes it", () => {
    const key = ingestUnitConditionKey("mail", "imports");
    const mailUnits: IngestRunUnit[] = [{ id: "imports", label: "Imports", stage: "feeds", after: [], outcome: "ran" }];
    const fail = () => {
      completeIngestRun(requested("mail"), completion([failed("inbox pipeline", "imports"), failed("Apple receipts", "imports")], { units: mailUnits }));
      expect(isOpen(key)).toBe(true);
    };
    fail();
    // The hourly passes one of the two: the other still stands.
    const hourlyUnits: IngestRunUnit[] = [{ id: "imports", label: "Imports", stage: "feeds", after: [], outcome: "ran" }];
    completeIngestRun(requested("hourly"), completion([ok("inbox pipeline", "imports")], { units: hourlyUnits }));
    expect(isOpen(key)).toBe(true);
    // The nightly runs them in units of its own; the inbox pipeline's newest record is a failure again.
    completeIngestRun(requested("nightly"), completion([failed("inbox pipeline", "mail"), ok("Apple receipts", "afc")], { units: nightlyUnits() }));
    expect(isOpen(key)).toBe(true);
    completeIngestRun(requested("nightly"), completion([ok("inbox pipeline", "mail")], { units: nightlyUnits() }));
    expect(isOpen(key)).toBe(false);
  });

  it("a pass that judges less than the failed step did ends nothing (the bills followed without the overdue alarm)", () => {
    const label = "Follow utility bills";
    const nightlyKey = ingestUnitConditionKey("nightly", "afc");
    completeIngestRun(requested("nightly"), completion([failed(label, "afc")], { units: nightlyUnits() }));
    const units: IngestRunUnit[] = [{ id: "utility-bills", label: "Utility bills", stage: "settle", after: [], outcome: "ran" }];
    completeIngestRun(requested("hourly"), completion([ok(label, "utility-bills")], { units }));
    expect(isOpen(nightlyKey)).toBe(true);
    completeIngestRun(requested("nightly"), completion([ok(label, "afc")], { units: nightlyUnits() }));
    expect(isOpen(nightlyKey)).toBe(false);
  });

  it("a step tried twice in one run counts by its last try", () => {
    const key = ingestUnitConditionKey("nightly", "afc");
    completeIngestRun(requested("nightly"), completion([failed("Santander movements", "afc")], { units: nightlyUnits() }));
    completeIngestRun(requested("nightly"), completion([ok("Santander movements", "afc"), failed("Santander movements", "afc")], { units: nightlyUnits() }));
    expect(isOpen(key)).toBe(true);
    completeIngestRun(requested("nightly"), completion([ok("Santander movements", "afc"), ok("Santander movements", "afc")], { units: nightlyUnits() }));
    expect(isOpen(key)).toBe(false);
  });

  it("a key of a unit no poll has any more is left alone and breaks no run", () => {
    insertAppMessage("notification", "vitest retired unit", "x", { conditionKey: "ingest-unit:hourly:vitest-retired" });
    completeIngestRun(requested("nightly"), completion([ok("fetch mail", "mail")], { units: nightlyUnits() }));
    expect(isOpen("ingest-unit:hourly:vitest-retired")).toBe(true);
  });

  it("a failed unit run raises nothing and resolves nothing", () => {
    completeIngestRun(requested("unit", { poll: "nightly", unit: "afc" }), completion([failed("AFC (apply)", "afc")]));
    expect(written().filter((m) => m.condition_key != null)).toEqual([]);
  });

  it("a runner crash still raises ingest:nightly, naming the unit that threw and the units not started", () => {
    completeIngestRun(
      requested("nightly"),
      completion([ok("fetch mail", "mail"), { label: "runner crashed", ok: false, seconds: 0 }], {
        exit_code: 70,
        units: nightlyUnits({ "statement-json": "threw", "ledger-integrity": "not_started", "cfraser-backup": "not_started" }),
      })
    );
    const run = written().find((m) => m.condition_key === NIGHTLY_RUN_CONDITION_KEY);
    expect(run).toMatchObject({ kind: "notification", title: "Sources poll (full) failed" });
    expect(run!.body).toContain("Unit(s) that threw: statement-json.");
    expect(run!.body).toContain("Not started, because a unit they wait for threw: ledger-integrity, cfraser-backup.");
    // A later run whose failures are all units' resolves the run's key.
    completeIngestRun(requested("nightly"), completion([failed("fetch mail", "mail")], { units: nightlyUnits() }));
    expect(isOpen(NIGHTLY_RUN_CONDITION_KEY)).toBe(false);
    expect(isOpen(ingestUnitConditionKey("nightly", "mail"))).toBe(true);
  });

  it("a failed run with units and no step keeps the run's key: no failure is a unit's", () => {
    completeIngestRun(requested("nightly"), completion([], { exit_code: 1, units: nightlyUnits() }));
    const msgs = written();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: "notification", title: "Sources poll (full) failed", condition_key: NIGHTLY_RUN_CONDITION_KEY });
  });

  it("an older feeder's report without units keeps the run's key for every failure", () => {
    completeIngestRun(requested("nightly"), completion([{ label: "fetch mail", ok: false, seconds: 1 }]));
    const msgs = written();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: "notification", condition_key: NIGHTLY_RUN_CONDITION_KEY });
  });

  it("the hourly poll raises a unit key only where its failure badges", () => {
    const units: IngestRunUnit[] = [{ id: "mail", label: "Mail fetchers", stage: "start", after: [], outcome: "ran" }];
    completeIngestRun(requested("mail"), completion([failed("fetch mail", "mail")], { units }));
    expect(isOpen(ingestUnitConditionKey("mail", "mail"))).toBe(true);
    expect(isOpen(HOURLY_RUN_CONDITION_KEY)).toBe(false);
    // Resolved by hand, the same outage the same Chile day does not badge again.
    db.prepare(`UPDATE app_messages SET resolved_at = datetime('now') WHERE condition_key = ?`).run(ingestUnitConditionKey("mail", "mail"));
    completeIngestRun(requested("mail"), completion([failed("fetch mail", "mail")], { units }));
    expect(isOpen(ingestUnitConditionKey("mail", "mail"))).toBe(false);
  });
});

describe("keyed notices", () => {
  const key = ingestNoticeConditionKey("santander-card-listing", "1234-clp");
  const judged = (notices: { key: string; text: string; facts?: string[] }[]) => ({ families: ["santander-card-listing" as const], notices });

  it("raises once while open, and resolves when the family's next judgment lacks it", () => {
    const step = (notices: { key: string; text: string }[], stepOk = true): IngestRunStep => ({
      label: "import Santander card movements",
      ok: stepOk,
      seconds: 1,
      ...(stepOk ? {} : { problems: ["x"] }),
      keyed_notices: judged(notices),
    });
    completeIngestRun(requested("nightly"), completion([step([{ key, text: "Listing short on card 1234" }])]));
    completeIngestRun(requested("nightly"), completion([step([{ key, text: "Listing short on card 1234" }])]));
    expect(written().filter((m) => m.condition_key === key)).toHaveLength(1);
    // A failed step's judgment resolves nothing; a step that judged nothing resolves nothing.
    completeIngestRun(requested("nightly"), completion([step([], false)]));
    completeIngestRun(requested("nightly"), completion([{ label: "import Santander card movements", ok: true, seconds: 1 }]));
    expect(isOpen(key)).toBe(true);
    completeIngestRun(requested("nightly"), completion([step([])]));
    expect(isOpen(key)).toBe(false);
    // A keyed notice is no run notice: the clean run that carried one was a log.
    expect(written().filter((m) => m.condition_key == null).every((m) => m.kind === "log" || m.title === "Sources poll (full) failed")).toBe(true);
  });

  it("one closed by hand comes back only when a fact is added, or after it ended", () => {
    const notice = (...facts: string[]) => ({ key, text: `${facts.length} missing`, ...(facts.length > 0 ? { facts } : {}) });
    const run = (notices: { key: string; text: string; facts?: string[] }[], stepOk = true) =>
      completeIngestRun(requested("nightly"), completion([{ label: "import Santander card movements", ok: stepOk, seconds: 1, keyed_notices: judged(notices) }]));
    const raised = () => written().filter((m) => m.condition_key === key).length;

    run([notice("a")]);
    run([notice("a", "b")]);
    expect(raised()).toBe(1);
    // Acknowledged as it stood when closed, «b» included.
    resolveAppMessagesByHand(key);
    // A failed run that listed a part of them forgets none.
    run([notice("a")], false);
    run([notice("b", "a")]);
    run([notice("b")]);
    expect(raised()).toBe(1);
    expect(isOpen(key)).toBe(false);
    // Closed everywhere, and still listed apart with what it holds now.
    const listing = () => {
      const { open, acknowledged } = appMessagesAttention();
      return { open: open.filter((c) => c.message.condition_key === key).length, acknowledged: acknowledged.filter((c) => c.condition_key === key).map((c) => c.facts) };
    };
    expect(listing()).toEqual({ open: 0, acknowledged: [["b"]] });
    // «a» left and came back: new again, as one open row.
    run([notice("a", "b")]);
    run([notice("a", "b", "c")]);
    expect(raised()).toBe(2);
    expect(isOpen(key)).toBe(true);
    expect(listing()).toEqual({ open: 1, acknowledged: [] });
    // Closed by hand and then over: the next one is raised whatever it holds.
    resolveAppMessagesByHand(key);
    run([]);
    expect(listing()).toEqual({ open: 0, acknowledged: [] });
    run([notice("a", "b")]);
    expect(raised()).toBe(3);
    // One that states no facts comes back on the next run, as before.
    run([]);
    run([notice()]);
    resolveAppMessagesByHand(key);
    run([notice()]);
    expect(raised()).toBe(5);
    run([]);
  });

  it("a judgment scoped to some subjects leaves the others' notices open", () => {
    const other = ingestNoticeConditionKey("santander-card-listing", "5678-usd");
    const step = (notices: { key: string; text: string }[], prefixes?: string[]): IngestRunStep => ({
      label: "import Santander card movements",
      ok: true,
      seconds: 1,
      keyed_notices: { ...judged(notices), ...(prefixes ? { scopes: [{ family: "santander-card-listing" as const, subject_prefixes: prefixes }] } : {}) },
    });
    completeIngestRun(requested("nightly"), completion([step([{ key, text: "short 1234" }, { key: other, text: "short 5678" }])]));
    // A listing of card 1234 alone, not short: 1234's notice ends, 5678's stands.
    completeIngestRun(requested("nightly"), completion([step([], ["1234-"])]));
    expect(isOpen(key)).toBe(false);
    expect(isOpen(other)).toBe(true);
  });
});

describe("bank login latches", () => {
  const santander = (latched: boolean): IngestRunCompletion["santander_state"] => ({
    last_attempt_at: null,
    last_success_at: null,
    login_latched: latched,
    ...(latched ? { login_latch: "credentials" as const } : {}),
  });
  const lider = (latched: "hand_check" | "turnstile" | "login_rejected" | null) => ({ last_attempt_at: null, last_success_at: null, latched });

  it("a rejected clave raises at once, and a report with the latch cleared resolves it", () => {
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(true) }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(true);
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(true) }));
    expect(written().filter((m) => m.condition_key === bankLoginConditionKey("santander"))).toHaveLength(1);
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(false) }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(false);
  });

  it("a bank switched off in the setup: its open latch resolves and a latched state raises nothing", () => {
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(true) }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(true);
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(true), source_switches: switchesOff("santander") }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(false);
    expect(written().filter((m) => m.condition_key === bankLoginConditionKey("santander"))).toHaveLength(1);
    // Switched back on (a report with no switches): the latch is a condition again.
    completeIngestRun(requested("hourly"), completion([], { santander_state: santander(true) }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(true);
  });

  it("a Lider site that waits for a person raises at once, with the command, and ends once someone signed in", () => {
    const key = bankLoginConditionKey("lider");
    completeIngestRun(requested("hourly"), completion([], { lider: { mode: "poll", outcome: "failed", note: null }, lider_state: lider("hand_check") }));
    completeIngestRun(requested("nightly"), completion([], { lider: { mode: "nightly", outcome: "failed", note: null }, lider_state: lider("hand_check") }));
    const raised = written().filter((m) => m.condition_key === key);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.body).toContain(LIDER_HAND_CHECK_COMMAND);
    expect(isOpen(key)).toBe(true);
    completeIngestRun(requested("hourly"), completion([], { lider_state: lider(null) }));
    expect(isOpen(key)).toBe(false);
  });

  describe("the wait for a person pushes once a Chile day", () => {
    const key = bankLoginConditionKey("lider");
    /** A run of the queue that reports `latched`, its notification (if it wrote one) dated `writtenAt`. */
    const report = (latched: Parameters<typeof lider>[0], writtenAt?: string) => {
      const run = requested("hourly");
      const { job } = enqueueJob({ kind: "ingest.hourly", payload: {}, reason: "test", enqueued_by: "vitest", dedupe_key: `vitest-latch-${run}` }, new Date());
      db.prepare(`UPDATE ingest_runs SET job_id = ? WHERE id = ?`).run(job.id, run);
      completeIngestRun(run, completion([], { lider_state: lider(latched) }));
      if (writtenAt) db.prepare(`UPDATE app_messages SET created_at = ? WHERE job_id = ? AND condition_key = ?`).run(writtenAt, job.id, key);
    };
    // Chile is UTC−4 on these days: May 9 there ends at 04:00Z of May 10.
    const sameDay = new Date("2030-05-10T03:59:00Z");
    const nextDay = new Date("2030-05-10T04:00:00Z");

    it("however often the session ends, and the condition is raised unread each time", () => {
      report("hand_check", "2030-05-10 02:30:00");
      report(null);
      expect(bankLoginPushes("lider", "hand_check", sameDay)).toBe(false);
      expect(bankLoginPushes("lider", "hand_check", nextDay)).toBe(true);
      expect(bankLoginPushes("lider", "login_rejected", sameDay)).toBe(true);
      report("hand_check");
      expect(isOpen(key)).toBe(true);
      expect(db.prepare(`SELECT read_at FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(key)).toEqual({ read_at: null });
    });

    it("an earlier rejected clave that day does not silence it, before or after its own push", () => {
      report("login_rejected", "2030-05-10 01:00:00");
      report(null);
      expect(bankLoginPushes("lider", "hand_check", sameDay)).toBe(true);
      report("hand_check", "2030-05-10 02:00:00");
      report(null);
      report("login_rejected", "2030-05-10 03:00:00");
      report(null);
      expect(bankLoginPushes("lider", "hand_check", sameDay)).toBe(false);
    });

    it("a latch that stood since the day before is no push of the day", () => {
      report("hand_check", "2030-05-09 02:00:00");
      report("hand_check");
      report(null);
      expect(bankLoginPushes("lider", "hand_check", sameDay)).toBe(true);
    });
  });

  it("a Turnstile latch raises only when a second one follows the first with no clean read between", () => {
    const turnstile = { mode: "nightly" as const, outcome: "turnstile" as const, note: null };
    const clean = { mode: "nightly" as const, outcome: "ok" as const, note: null };
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(false);
    completeIngestRun(requested("nightly"), completion([], { lider: clean, lider_state: lider(null) }));
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(false);
    // A vetoed hourly between them is no read.
    completeIngestRun(requested("hourly"), completion([], { lider: { mode: "poll", outcome: "vetoed", note: null }, lider_state: lider("turnstile") }));
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(true);
    completeIngestRun(requested("nightly"), completion([], { lider: clean, lider_state: lider(null) }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(false);
  });

  it("a lapsed Turnstile latch resolves bank-login:lider only on a clean Lider read", () => {
    const turnstile = { mode: "nightly" as const, outcome: "turnstile" as const, note: null };
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(true);
    // 20 h later the latch lapses: a report without a latch but no Lider read leaves it open…
    completeIngestRun(requested("hourly"), completion([], { lider_state: lider(null) }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(true);
    // …and so does a read that failed for another reason.
    completeIngestRun(requested("hourly"), completion([], { lider: { mode: "poll", outcome: "failed", note: null }, lider_state: lider(null) }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(true);
    // The next night's Turnstile failure does not notify again: the key never closed.
    completeIngestRun(requested("nightly"), completion([], { lider: turnstile, lider_state: lider("turnstile") }));
    expect(written().filter((m) => m.condition_key === bankLoginConditionKey("lider"))).toHaveLength(1);
    completeIngestRun(requested("hourly"), completion([], { lider: { mode: "poll", outcome: "ok", note: null }, lider_state: lider(null) }));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(false);
  });

  it("a Santander session failed by the latch raises bank-login:santander alone, and is no pass of its step", () => {
    const session = "fetch Santander";
    // A loud failure first: the unit's key opens.
    completeIngestRun(requested("nightly"), completion([failed(session, "santander-session")], { units: nightlyUnits() }));
    const unitKey = ingestUnitConditionKey("nightly", "santander-session");
    expect(isOpen(unitKey)).toBe(true);
    db.prepare(`UPDATE app_messages SET resolved_at = datetime('now') WHERE condition_key = ?`).run(unitKey);
    // A latched failure: the bank-login key, no unit key, and the run is a keyless log.
    const before = written().length;
    completeIngestRun(
      requested("nightly"),
      completion([failed(session, "santander-session", { failure: "latched" }), ok("fetch mail", "mail")], { units: nightlyUnits(), santander_state: santander(true) })
    );
    const added = written().slice(before);
    expect(added.filter((m) => m.condition_key != null).map((m) => m.condition_key)).toEqual([bankLoginConditionKey("santander")]);
    const run = added.filter((m) => m.condition_key == null);
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ kind: "log", title: "Sources poll (full) failed" });
    expect(run[0]!.body).toContain(`FAIL  ${session} (1s) — login latched`);
    expect(isOpen(NIGHTLY_RUN_CONDITION_KEY)).toBe(false);
  });

  it("a latched step never covers its unit's open failure", () => {
    const session = "fetch Santander";
    completeIngestRun(requested("nightly"), completion([ok("Santander docs", "santander-session"), failed(session, "santander-session")], { units: nightlyUnits() }));
    const unitKey = ingestUnitConditionKey("nightly", "santander-session");
    expect(isOpen(unitKey)).toBe(true);
    // The unit ran a passing step beside the latched one: still not covered.
    completeIngestRun(
      requested("nightly"),
      completion([ok("Santander docs", "santander-session"), failed(session, "santander-session", { failure: "latched" })], { units: nightlyUnits(), santander_state: santander(true) })
    );
    expect(isOpen(unitKey)).toBe(true);
    completeIngestRun(requested("nightly"), completion([ok("Santander docs", "santander-session"), ok(session, "santander-session")], { units: nightlyUnits() }));
    expect(isOpen(unitKey)).toBe(false);
  });

  it("a rejected Lider clave raises at once; a report without Lider state leaves it", () => {
    completeIngestRun(requested("hourly"), completion([], { lider_state: lider("login_rejected") }));
    completeIngestRun(requested("hourly"), completion([]));
    expect(isOpen(bankLoginConditionKey("lider"))).toBe(true);
  });

  it("a dry run raises nothing", () => {
    completeIngestRun(requested("hourly"), completion([], { dry_run: true, santander_state: santander(true) }));
    expect(isOpen(bankLoginConditionKey("santander"))).toBe(false);
  });
});

describe("conditions the old rule opened", () => {
  it("a passing unit run no longer resolves ingest:nightly", () => {
    insertAppMessage("notification", "Sources poll (full) failed", "old", { conditionKey: NIGHTLY_RUN_CONDITION_KEY });
    completeIngestRun(requested("unit", { poll: "nightly", unit: "afc" }), completion([ok("AFC (apply)", "afc")]));
    expect(isOpen(NIGHTLY_RUN_CONDITION_KEY)).toBe(true);
  });
});
