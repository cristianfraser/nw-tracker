import { DAILY_POLL_UNITS, HOURLY_POLL_UNITS } from "nw-tracker-contracts";
import { describe, expect, it } from "vitest";
import type { DailyRunStep } from "./dailyRunLog.js";
import { buildIngestCatalog } from "./ingestCatalog.js";
import type { IngestRunRow } from "./ingestRuns.js";

function run(id: number, finished: string, steps: DailyRunStep[]): IngestRunRow {
  return { id, kind: "nightly", slot_at: finished, status: steps.every((s) => s.ok) ? "done" : "failed", finished_at: finished, started_at: finished, steps_json: JSON.stringify(steps) } as IngestRunRow;
}

describe("buildIngestCatalog", () => {
  it("lists every declared unit, with no history when nothing ran", () => {
    const c = buildIngestCatalog({ nightly: [], hourly: [], mail: [] });
    expect(c.polls.map((p) => p.kind)).toEqual(["nightly", "hourly", "mail"]);
    expect(c.polls[0]!.units.map((u) => u.id)).toEqual(Object.keys(DAILY_POLL_UNITS));
    expect(c.polls[1]!.units.map((u) => u.id)).toEqual(Object.keys(HOURLY_POLL_UNITS));
    expect(c.polls[0]!.units.every((u) => u.last === null && u.last_ok === null && u.steps.length === 0)).toBe(true);
  });

  it("keeps the latest run and the latest pass apart, per unit and per step", () => {
    const newest = run(3, "2099-01-03T04:00:00Z", [
      { label: "Fetch A", ok: true, seconds: 4, unit: "mail" },
      { label: "Fetch B", ok: false, seconds: 6, unit: "mail" },
      { label: "Other", ok: true, seconds: 1, unit: "afc" },
    ]);
    const older = run(2, "2099-01-02T04:00:00Z", [
      { label: "Fetch A", ok: true, seconds: 3, unit: "mail" },
      { label: "Fetch B", ok: true, seconds: 5, unit: "mail" },
      { label: "Retired", ok: true, seconds: 1, unit: "no-such-unit" },
    ]);
    const mail = buildIngestCatalog({ nightly: [newest, older], hourly: [], mail: [] }).polls[0]!.units.find((u) => u.id === "mail")!;
    expect(mail.last).toMatchObject({ run_id: 3, ok: false, seconds: 10 });
    expect(mail.last_ok).toMatchObject({ run_id: 2, ok: true, seconds: 8 });
    const b = mail.steps.find((s) => s.label === "Fetch B")!;
    expect(b.last).toMatchObject({ run_id: 3, ok: false });
    expect(b.last_ok).toMatchObject({ run_id: 2, ok: true });
    expect(mail.steps.find((s) => s.label === "Fetch A")!.last_ok).toMatchObject({ run_id: 3 });
  });
});
