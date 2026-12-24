import { afterEach, describe, expect, it } from "vitest";
import { SOURCE_IDS, type SourceSwitches } from "nw-tracker-contracts";
import { insertAppMessage } from "./appMessages.js";
import { db } from "./db.js";
import { allSyncSourceStatuses } from "./globalSyncStale.js";
import { chileWallClockNow } from "./chileDate.js";
import { loadGlobalSyncState } from "./globalSyncState.js";
import { sourceOffSkip, sourceSwitchedOff, storeReportedSourceSwitches } from "./sourceSwitches.js";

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

  it("no report means every source is on", () => {
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual([]);
    expect(sourceOffSkip("santander")).toBeNull();
  });

  it("keeps a report's switches whole, and a report without any clears them", () => {
    storeReportedSourceSwitches(allOnBut("santander", "afc"), NOW);
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual(["santander", "afc"]);
    expect(sourceOffSkip("afc")).toBe("afc is switched off in the setup");
    storeReportedSourceSwitches(allOnBut("lider"), NOW);
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual(["lider"]);
    storeReportedSourceSwitches(undefined, NOW);
    expect(SOURCE_IDS.filter(sourceSwitchedOff)).toEqual([]);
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
    storeReportedSourceSwitches(allOnBut("fintual"), NOW);
    expect(fintualStatus()).toBe("disabled");
    expect(db.prepare(`SELECT resolved_at FROM app_messages WHERE id = ?`).get(id)).toEqual({ resolved_at: expect.any(String) });
    if (!hadStreak) expect(db.prepare(`SELECT 1 FROM sync_source_failure_streaks WHERE source = 'fintual'`).get()).toBeUndefined();
    storeReportedSourceSwitches(undefined, NOW);
    expect(fintualStatus()).toBe(before);
  });
});
