import { afterAll, describe, expect, it } from "vitest";
import { conditionFindingSubmitSchema } from "nw-tracker-contracts/requests/conditionFindings";
import { db } from "../../db.js";
import {
  cutIngestUnitSliceAt,
  explainIngestUnit,
  NEEDS_OWNER_FIX,
  REPEATED_RUNS,
  TRANSIENT_STREAK_CAP,
  type IngestUnitSlice,
} from "./ingestUnit.js";

type Step = IngestUnitSlice["runs"][number]["steps"][number];

const TIMEOUT = { class: "transient", kind: "timeout" } as const;
const PASSKEY = { class: "needs_owner", kind: "passkey" } as const;
const ok = (label: string): Step => ({ label, ok: true });
const failed = (label: string, failure_class?: Step["failure_class"]): Step => ({ label, ok: false, ...(failure_class ? { failure_class } : {}) });

/** A slice of the hourly poll's Racional unit; runs given newest first, one hour apart. */
function slice(runs: Step[][]): IngestUnitSlice {
  return {
    key: "ingest-unit:hourly:racional",
    poll: "hourly",
    unit: "racional",
    unit_label: "Racional",
    now: "2030-03-10T15:00:00.000Z",
    today: "2030-03-10",
    next_slot: "2030-03-10T15:30:00.000Z",
    runs: runs.map((steps, i) => ({ run_id: 1000 - i, kind: "hourly", recorded_at: new Date(Date.parse("2030-03-10T14:40:00.000Z") - i * 3_600_000).toISOString(), steps })),
  };
}

function expectValidShape(f: ReturnType<typeof explainIngestUnit>) {
  expect(f).not.toBeNull();
  const parsed = conditionFindingSubmitSchema.safeParse({
    ...f!.draft,
    condition_key: "ingest-unit:hourly:racional",
    episode_message_id: 1,
    basis_message_id: 1,
    answers_seen: f!.answers_seen,
    snapshot_at: "2030-03-10T15:00:00.000Z",
    job_id: 1,
  });
  expect(parsed.error?.issues ?? []).toEqual([]);
}

describe("ingest-unit rules", () => {
  it("R1: a transient failure in the latest run expects the next run, on its Chile day", () => {
    const f = explainIngestUnit(slice([[failed("fetch Racional", TIMEOUT)], [ok("fetch Racional")]]));
    expectValidShape(f);
    expect(f!.draft.verdict).toBe("transient");
    expect(f!.draft.expect_by).toBe("2030-03-10");
  });

  it("R1 needs a recent failing run: a unit that has not run since is no transient", () => {
    const s = slice([[failed("fetch Racional", TIMEOUT)]]);
    s.now = "2030-03-12T15:00:00.000Z";
    s.today = "2030-03-12";
    expect(explainIngestUnit(s)).toBeNull();
  });

  it("R1 stops at the streak cap", () => {
    const runs = Array.from({ length: TRANSIENT_STREAK_CAP }, (_, i) => [failed(`step ${i}`, TIMEOUT)]);
    expect(explainIngestUnit(slice(runs))).toBeNull();
  });

  it("R1 needs every loud failure transient; a quiet failure beside it does not count", () => {
    expect(explainIngestUnit(slice([[failed("a", TIMEOUT), failed("b")]]))).toBeNull();
    const quiet: Step = { label: "b", ok: false, failure: "log" };
    expect(explainIngestUnit(slice([[failed("a", TIMEOUT), quiet]]))!.draft.verdict).toBe("transient");
  });

  it("R2: a step that needs the owner is a by-hand fix from the fixed table", () => {
    const f = explainIngestUnit(slice([[failed("fetch Racional", PASSKEY)]]));
    expectValidShape(f);
    expect(f!.draft.verdict).toBe("data_fix");
    expect(f!.draft.options).toHaveLength(1);
    expect(f!.draft.options[0]).toMatchObject({ actions: [], pattern: null, label: NEEDS_OWNER_FIX.passkey.label });
  });

  it("R2 comes before R3: a passkey asked run after run is still the owner's", () => {
    const runs = Array.from({ length: REPEATED_RUNS + 1 }, () => [failed("fetch Racional", PASSKEY)]);
    expect(explainIngestUnit(slice(runs))!.draft.verdict).toBe("data_fix");
  });

  it("R3: one step failing in its last runs, whatever its class, is a code bug with every run as evidence", () => {
    const runs = [[failed("fetch Racional")], [failed("fetch Racional", TIMEOUT)], [ok("other")], [failed("fetch Racional")], [ok("fetch Racional")]];
    const f = explainIngestUnit(slice(runs));
    expectValidShape(f);
    expect(f!.draft.verdict).toBe("code_bug");
    expect(f!.draft.evidence.map((e) => e.ref)).toEqual(["ingest_runs:1000", "ingest_runs:999", "ingest_runs:997"]);
    expect(f!.draft.options[0]?.code_pointers).toEqual([]);
  });

  it("R3 needs the streak to span time: three failures within minutes are no repeat", () => {
    const s = slice([[failed("x")], [failed("x")], [failed("x")]]);
    s.runs.forEach((r, i) => (r.recorded_at = new Date(Date.parse("2030-03-10T14:40:00.000Z") - i * 60_000).toISOString()));
    expect(explainIngestUnit(s)).toBeNull();
  });

  it("an unclassified single failure fires no rule, nor does a history without one", () => {
    expect(explainIngestUnit(slice([[failed("fetch Racional")], [ok("fetch Racional")]]))).toBeNull();
    expect(explainIngestUnit(slice([[ok("fetch Racional")]]))).toBeNull();
  });
});

describe("the ingest-unit slice", () => {
  const ids: number[] = [];
  afterAll(() => {
    for (const id of ids) db.prepare(`DELETE FROM ingest_runs WHERE id = ?`).run(id);
  });

  it("reads the unit's own steps from its poll's runs and its unit runs, newest first, with their classes", () => {
    const insert = (kind: string, poll: string | null, unit: string | null, at: string, steps: object[]) =>
      ids.push(
        Number(
          db
            .prepare(
              `INSERT INTO ingest_runs (kind, poll, unit, slot_at, status, reason, finished_at, recorded_at, steps_json, exit_code)
               VALUES (?, ?, ?, ?, 'failed', 'vitest-ingest-unit-triage', ?, ?, ?, 1) RETURNING id`
            )
            .pluck()
            .get(kind, poll, unit, at, at, at, JSON.stringify(steps))
        )
      );
    insert("hourly", null, null, "2098-04-01T10:30:00.000Z", [
      { label: "fetch Racional (triage test)", ok: false, unit: "racional", failure_class: TIMEOUT },
      { label: "mail", ok: true, unit: "mail" },
    ]);
    insert("unit", "hourly", "racional", "2098-04-01T11:00:00.000Z", [{ label: "fetch Racional (triage test)", ok: true }]);
    insert("hourly", null, null, "2098-04-01T11:30:00.000Z", [{ label: "mail", ok: true, unit: "mail" }]);
    const s = cutIngestUnitSliceAt("ingest-unit:hourly:racional", new Date("2098-04-01T12:00:00.000Z"));
    const mine = s.runs.filter((r) => ids.includes(r.run_id));
    expect(mine.map((r) => r.kind)).toEqual(["unit", "hourly"]);
    expect(mine[1]?.steps).toEqual([{ label: "fetch Racional (triage test)", ok: false, failure_class: TIMEOUT }]);
    expect(s.next_slot).toBe("2098-04-01T12:30:00.000Z");
    expect(() => cutIngestUnitSliceAt("ingest-unit:hourly:no-such-unit", new Date())).toThrow();
  });
});
