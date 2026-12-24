import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ingestHandRunReportSchema, SOURCE_IDS, type IngestHandRunReport } from "nw-tracker-contracts";
import { db } from "./db.js";
import { recordHandRun } from "./ingestRuns.js";

/**
 * A command run by hand reports itself as a run does: the same keyed notices open and end, and the
 * switches it states are stored. The notices are scoped to this file's own subjects, and the
 * switches on file are put back after each test.
 */
const KEY = "ingest-notice:inbox-pdf-unplaced:vitesthandrun0001";
const SCOPE = [{ family: "inbox-pdf-unplaced" as const, subject_prefixes: ["vitesthandrun"] }];

function report(fields: Partial<IngestHandRunReport> & { listed: boolean; ok?: boolean }): IngestHandRunReport {
  const { listed, ok = true, ...rest } = fields;
  return ingestHandRunReportSchema.parse({
    command: "import:cfraser-inbox",
    started_at: "2099-03-01T10:00:00.000Z",
    finished_at: "2099-03-01T10:01:00.000Z",
    exit_code: ok ? 0 : 1,
    dry_run: false,
    steps: [
      {
        label: "import:cfraser-inbox",
        ok,
        seconds: 60,
        keyed_notices: { families: ["inbox-pdf-unplaced"], scopes: SCOPE, notices: listed ? [{ key: KEY, text: "DOC.pdf: no rule places it" }] : [] },
      },
    ],
    ...rest,
  });
}

const openCount = () => (db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE condition_key = ? AND resolved_at IS NULL`).get(KEY) as { n: number }).n;

describe("a hand run's report", () => {
  let switches: { source: string; enabled: number; reported_at: string }[] = [];
  let floor = 0;
  beforeEach(() => {
    switches = db.prepare(`SELECT source, enabled, reported_at FROM source_switches`).all() as typeof switches;
    floor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM app_messages`).get() as { id: number }).id;
  });
  afterEach(() => {
    db.prepare(`DELETE FROM app_messages WHERE id > ?`).run(floor);
    db.prepare(`DELETE FROM source_switches`).run();
    const insert = db.prepare(`INSERT INTO source_switches (source, enabled, reported_at) VALUES (?, ?, ?)`);
    for (const s of switches) insert.run(s.source, s.enabled, s.reported_at);
  });

  it("opens a keyed notice once, keeps it while listed, and ends it when a passing run no longer lists it", () => {
    expect(recordHandRun(report({ listed: true })).raised).toEqual([KEY]);
    expect(recordHandRun(report({ listed: true })).raised).toEqual([]);
    expect(openCount()).toBe(1);
    // A failed run that no longer lists it judged nothing: the key stands.
    expect(recordHandRun(report({ listed: false, ok: false })).resolved).toEqual([]);
    expect(openCount()).toBe(1);
    expect(recordHandRun(report({ listed: false })).resolved).toEqual([KEY]);
    expect(openCount()).toBe(0);
  });

  it("logs what ran, as a log and never under a poll's key", () => {
    recordHandRun(report({ listed: false, ok: false }));
    const rows = db.prepare(`SELECT kind, title, condition_key FROM app_messages WHERE id > ? ORDER BY id`).all(floor) as { kind: string; title: string; condition_key: string | null }[];
    expect(rows).toEqual([{ kind: "log", title: "Run by hand failed: import:cfraser-inbox", condition_key: null }]);
  });

  it("records nothing of a dry run, and stores the switches it states", () => {
    const off = Object.fromEntries(SOURCE_IDS.map((s) => [s, s !== "afc"])) as NonNullable<IngestHandRunReport["source_switches"]>;
    expect(recordHandRun(report({ listed: true, dry_run: true, source_switches: off }))).toEqual({ raised: [], resolved: [] });
    expect(openCount()).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE id > ?`).get(floor) as { n: number }).n).toBe(0);
    expect((db.prepare(`SELECT enabled FROM source_switches WHERE source = 'afc'`).get() as { enabled: number }).enabled).toBe(0);
    expect((db.prepare(`SELECT enabled FROM source_switches WHERE source = 'mail'`).get() as { enabled: number }).enabled).toBe(1);
  });

  it("stores the switches of a command a switch left out, which ran no step", () => {
    const off = Object.fromEntries(SOURCE_IDS.map((s) => [s, false]));
    recordHandRun(ingestHandRunReportSchema.parse({ ...report({ listed: false }), steps: [], source_switches: off }));
    expect((db.prepare(`SELECT COUNT(*) AS n FROM source_switches WHERE enabled = 0`).get() as { n: number }).n).toBe(SOURCE_IDS.length);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM app_messages WHERE id > ?`).get(floor) as { n: number }).n).toBe(0);
  });
});
