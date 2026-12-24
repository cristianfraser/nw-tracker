import type { ActivityFeedLine, ActivityFeedResponse } from "nw-tracker-contracts/dto/sync";
import { describe, expect, it } from "vitest";
import { statusLine } from "./status.js";

const job = (over: Partial<Extract<ActivityFeedLine, { kind: "job" }>>): ActivityFeedLine => ({
  kind: "job",
  job_id: 1,
  kind_slug: "ingest_nightly",
  status: "running",
  subject: null,
  progress: null,
  waiting: null,
  at: "2030-01-01T00:00:00.000Z",
  failed_steps: null,
  step_count: null,
  rail: [],
  ...over,
});
const feed = (over: Partial<ActivityFeedResponse>): ActivityFeedResponse => ({ lines: [], lanes: 0, open_count: 0, running: 0, queued: 0, first_import: false, mail_first_read: null, ...over });

describe("npm start: the status line", () => {
  it("names the first import, its step and its count while it runs", () => {
    const line = statusLine(feed({ first_import: true, lines: [job({ progress: "Mail fetchers", step_count: { done: 3, total: 24 } })], queued: 1 }));
    expect(line).toBe("first import, full sources poll running: Mail fetchers (3 of 24 steps); 1 waiting");
  });

  it("says why nothing runs yet on a new installation, and that all is quiet on an old one", () => {
    expect(statusLine(feed({ first_import: true }))).toMatch(/^first import not started yet/);
    expect(statusLine(feed({ mail_first_read: { done: 38, total: 120 } }))).toContain("first read of your mail: 38 of 120 months done");
    expect(statusLine(feed({}))).toBe("idle, the next run starts on schedule");
  });

  it("names what needs the person", () => {
    const condition: ActivityFeedLine = { kind: "condition", key: "ingest:nightly:afc", title: "AFC sign-in needs a code", since: "2030-01-01 00:00:00", more: 1, rail: [] };
    expect(statusLine(feed({ open_count: 2, lines: [condition, job({ kind_slug: "ingest_unit", subject: "AFC", status: "running" })] }))).toBe(
      "AFC running; needs attention (2): AFC sign-in needs a code, and 1 more (see Activity in the app)"
    );
  });
});
