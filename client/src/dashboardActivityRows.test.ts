import { describe, expect, it } from "vitest";
import { activityFeedRows } from "./dashboardActivityRows";
import type { AppMessageOpenCondition, IngestRunSummary, JobView } from "./types";

const condition = (id: number, key: string | null, title: string): AppMessageOpenCondition =>
  ({
    message: { id, kind: "notification", created_at: "2026-12-18 10:00:00", read_at: null, title, body: "", condition_key: key, resolved_at: null, job_id: null },
    open_count: 1,
    since: "2026-12-18 09:00:00",
    finding: null,
    triageable: false,
    triage: null,
  }) as unknown as AppMessageOpenCondition;

const run = (kind: "nightly" | "hourly", status: IngestRunSummary["status"]): IngestRunSummary => ({
  id: kind === "nightly" ? 1 : 2,
  kind,
  poll: null,
  unit: null,
  status,
  reason: "",
  requested_at: "2026-12-18 01:00:00",
  finished_at: status === "requested" ? null : "2026-12-18 01:30:00",
  failed_steps: null,
  error: null,
});

const job = (id: number, kind_slug: string, status: JobView["status"]): JobView =>
  ({ id, kind_slug, status, created_at: `2026-12-1${id} 00:00:00`, started_at: null, finished_at: null }) as unknown as JobView;

describe("activityFeedRows", () => {
  it("lists the open conditions first, then each poll's latest run and the newest deploy", () => {
    const rows = activityFeedRows(
      { open: [condition(9, "bank-login:lider", "Bank login latched"), condition(8, null, "One-off")] },
      { kinds: [{ kind: "nightly", latest: run("nightly", "failed"), next_slot_at: "" }, { kind: "hourly", latest: null, next_slot_at: "" }] },
      { running: [], queued: [], recent: [job(3, "deploy", "done"), job(5, "deploy", "failed"), job(6, "deploy_gate", "done")], order: [6, 5, 3] },
      10
    );
    expect(rows.map((r) => r.key)).toEqual(["condition:bank-login:lider", "condition:8", "run:nightly", "deploy"]);
    expect(rows[3]).toMatchObject({ kind: "deploy", status: "failed" });
  });

  it("cuts the list at the cap, conditions taking the room first", () => {
    const open = [1, 2, 3, 4].map((i) => condition(i, `c:${i}`, `C${i}`));
    const rows = activityFeedRows({ open }, { kinds: [{ kind: "nightly", latest: run("nightly", "done"), next_slot_at: "" }, { kind: "hourly", latest: run("hourly", "done"), next_slot_at: "" }] }, undefined, 5);
    expect(rows.map((r) => r.key)).toEqual(["condition:c:1", "condition:c:2", "condition:c:3", "condition:c:4", "run:nightly"]);
  });

  it("shows nothing while no payload has answered", () => {
    expect(activityFeedRows(undefined, undefined, undefined)).toEqual([]);
  });
});
