import fs from "node:fs";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SOURCE_IDS, type SourceSwitches } from "nw-tracker-contracts";
import { insertAppMessage } from "./appMessages.js";
import { db } from "./db.js";
import { allSyncSourceStatuses, staleSyncSources } from "./globalSyncStale.js";
import { chileWallClockNow } from "./chileDate.js";
import { loadGlobalSyncState } from "./globalSyncState.js";
import { sourceOffSkip, sourceStatedOn, sourceSwitchedOff, storeReportedSourceSwitches } from "./sourceSwitches.js";

const NOW = new Date("2099-06-01T12:00:00Z");
const allOnBut = (...off: (typeof SOURCE_IDS)[number][]): SourceSwitches => Object.fromEntries(SOURCE_IDS.map((s) => [s, !off.includes(s)])) as SourceSwitches;

const fintualStatus = () => allSyncSourceStatuses(chileWallClockNow(), loadGlobalSyncState()).find((r) => r.source === "fintual")?.status;

describe("the installation's source switches, as reported", () => {
  let floor = 0;
  afterEach(() => {
    storeReportedSourceSwitches(undefined, NOW);
    db.prepare(`DELETE FROM sync_source_failure_streaks WHERE last_error = 'vitest:switches'`).run();
    if (floor) db.prepare(`DELETE FROM app_messages WHERE id > ? AND body = 'vitest:switches'`).run(floor);
    floor = 0;
  });

  it("nothing stated yet: no source is known to be off, and the server reads none itself", () => {
    db.prepare(`DELETE FROM source_switches`).run();
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual([]);
    expect(sourceOffSkip("santander")).toBeNull();
    expect(SOURCE_IDS.filter(sourceStatedOn)).toEqual([]);
    expect(fintualStatus()).toBe("disabled");
    const forced = { ...loadGlobalSyncState(), userForcedStale: ["fintual" as const] };
    expect(staleSyncSources(chileWallClockNow(), forced, { force: true })).not.toContain("fintual");
  });

  it("keeps a report's switches whole, and a report without any is every source on", () => {
    storeReportedSourceSwitches(allOnBut("santander", "afc"), NOW);
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual(["santander", "afc"]);
    expect(sourceOffSkip("afc")).toBe("afc is switched off in the setup");
    storeReportedSourceSwitches(allOnBut("lider"), NOW);
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual(["lider"]);
    expect(SOURCE_IDS.filter((s) => !sourceStatedOn(s))).toEqual(["lider"]);
    storeReportedSourceSwitches(undefined, NOW);
    expect(SOURCE_IDS.filter(sourceStatedOn)).toEqual([...SOURCE_IDS]);
    expect(fintualStatus()).not.toBe("disabled");
  });

  it("Fintual off: the sync has no Fintual read, and its failing condition and streak end", () => {
    floor = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM app_messages`).get() as { m: number }).m;
    const before = fintualStatus();
    const hadStreak = db.prepare(`SELECT 1 FROM sync_source_failure_streaks WHERE source = 'fintual'`).get() != null;
    if (!hadStreak) {
      db.prepare(
        `INSERT INTO sync_source_failure_streaks (source, failing_since, last_failure_at, failures, last_error) VALUES ('fintual', '2099-05-31 00:00:00', '2099-06-01 00:00:00', 3, 'vitest:switches')`
      ).run();
    }
    const id = insertAppMessage("notification", "Sync source failing: Fintual", "vitest:switches", { conditionKey: "sync:fintual", jobId: null });
    const refused = insertAppMessage("notification", "Fintual sign-in refused", "vitest:switches", { conditionKey: "fintual-login", jobId: null });
    storeReportedSourceSwitches(allOnBut("fintual"), NOW);
    expect(fintualStatus()).toBe("disabled");
    for (const message of [id, refused]) {
      expect(db.prepare(`SELECT resolved_at FROM app_messages WHERE id = ?`).get(message)).toEqual({ resolved_at: expect.any(String) });
    }
    if (!hadStreak) expect(db.prepare(`SELECT 1 FROM sync_source_failure_streaks WHERE source = 'fintual'`).get()).toBeUndefined();
    storeReportedSourceSwitches(undefined, NOW);
    expect(fintualStatus()).toBe(before);
  });
});

describe("migration 495: an installation from before it that has no switches stored", () => {
  const migrated = (setup: string): { source: string; enabled: number }[] => {
    const dbi = new Database(":memory:");
    try {
      dbi.exec(fs.readFileSync(new URL("../migrations/474_source_switches.sql", import.meta.url), "utf8"));
      dbi.exec(`CREATE TABLE ingest_runs (id INTEGER PRIMARY KEY, status TEXT NOT NULL); ${setup}`);
      dbi.exec(fs.readFileSync(new URL("../migrations/495_source_switches_reported.sql", import.meta.url), "utf8"));
      return dbi.prepare(`SELECT source, enabled FROM source_switches ORDER BY rowid`).all() as { source: string; enabled: number }[];
    } finally {
      dbi.close();
    }
  };

  // Buda is a later source: the next run's report states it.
  it("has every source of its time on once a run has reported there, and nothing where none has", () => {
    expect(migrated(`INSERT INTO ingest_runs (status) VALUES ('lost'), ('failed')`)).toEqual(SOURCE_IDS.filter((source) => source !== "buda").map((source) => ({ source, enabled: 1 })));
    expect(migrated("")).toEqual([]);
    expect(migrated(`INSERT INTO ingest_runs (status) VALUES ('requested'), ('lost')`)).toEqual([]);
  });

  it("leaves stored switches as they are", () => {
    const stored = `INSERT INTO source_switches VALUES ('fintual', 0, '2099-01-01T00:00:00Z'); INSERT INTO ingest_runs (status) VALUES ('done')`;
    expect(migrated(stored)).toEqual([{ source: "fintual", enabled: 0 }]);
  });
});
