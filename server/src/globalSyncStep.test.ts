import { afterEach, describe, expect, it } from "vitest";
import { chileWallClockNow } from "./chileDate.js";
import { cacheEpoch, ensureCacheFresh } from "./cacheRegistry.js";
import { db } from "./db.js";
import type { GlobalSyncStateFile } from "./globalSyncState.js";
import {
  prepareSyncStepIfStale,
  runSyncStep,
  runSyncStepIfStale,
  syncErrorMessage,
  takeSyncStepOutcomes,
  writePreparedSyncSteps,
  type PreparedSyncStep,
  type SyncStepRecords,
} from "./globalSyncStep.js";
import type { SyncStepError } from "./syncRunLog.js";

const cl = chileWallClockNow();

describe("syncErrorMessage", () => {
  it("uses Error messages and stringifies everything else", () => {
    expect(syncErrorMessage(new Error("boom"))).toBe("boom");
    expect(syncErrorMessage("raw")).toBe("raw");
    expect(syncErrorMessage(42)).toBe("42");
  });
});

describe("runSyncStep", () => {
  it("records a throwing step as a SyncStepError without rethrowing", async () => {
    const errors: SyncStepError[] = [];
    await runSyncStep("Yahoo USD/CLP", errors, async () => {
      throw new Error("HTTP 503");
    });
    expect(errors).toEqual([{ step: "Yahoo USD/CLP", message: "HTTP 503" }]);
  });

  it("records nothing for a successful step", async () => {
    const errors: SyncStepError[] = [];
    await runSyncStep("AFP UNO", errors, async () => {});
    expect(errors).toEqual([]);
  });
});

describe("runSyncStepIfStale", () => {
  it("skips sources that are not stale", async () => {
    const errors: SyncStepError[] = [];
    let ran = false;
    const state: GlobalSyncStateFile = {};
    await runSyncStepIfStale("afp_uno", ["fintual"], errors, state, cl, async () => {
      ran = true;
    });
    expect(ran).toBe(false);
    expect(errors).toEqual([]);
  });

  it("one failing source does not stop later sources (continue-on-error contract)", async () => {
    const errors: SyncStepError[] = [];
    const state: GlobalSyncStateFile = {};
    const stale = ["afp_uno", "sbif_uf"] as const;
    const ran: string[] = [];

    await runSyncStepIfStale("afp_uno", stale, errors, state, cl, async () => {
      ran.push("afp_uno");
      throw new Error("uno.cl timeout");
    });
    await runSyncStepIfStale("sbif_uf", stale, errors, state, cl, async () => {
      ran.push("sbif_uf");
    });

    expect(ran).toEqual(["afp_uno", "sbif_uf"]);
    expect(errors).toEqual([{ step: "AFP UNO", message: "uno.cl timeout" }]);
  });

  it("keeps the user-forced-stale flag when the step fails", async () => {
    const errors: SyncStepError[] = [];
    const state: GlobalSyncStateFile = { userForcedStale: ["afp_uno"] };
    await runSyncStepIfStale("afp_uno", ["afp_uno"], errors, state, cl, async () => {
      throw new Error("down");
    });
    expect(state.userForcedStale).toEqual(["afp_uno"]);
    expect(errors).toHaveLength(1);
  });

  it("clears only the succeeding source's user-forced-stale flag", async () => {
    const errors: SyncStepError[] = [];
    const state: GlobalSyncStateFile = { userForcedStale: ["afp_uno", "sbif_uf"] };
    await runSyncStepIfStale("afp_uno", ["afp_uno"], errors, state, cl, async () => {});
    expect(errors).toEqual([]);
    expect(state.userForcedStale).toEqual(["sbif_uf"]);
  });

  it("drops the userForcedStale key entirely when the last flag clears", async () => {
    const errors: SyncStepError[] = [];
    const state: GlobalSyncStateFile = { userForcedStale: ["sbif_uf"] };
    await runSyncStepIfStale("sbif_uf", ["sbif_uf"], errors, state, cl, async () => {});
    expect(state.userForcedStale).toBeUndefined();
  });
});

describe("prepareSyncStepIfStale and writePreparedSyncSteps", () => {
  const SERIES = "zz_step_test";
  const put = (day: string) =>
    db.prepare(`INSERT INTO fx_rates (base, quote, date, mid, source) VALUES ('eur', 'usd', ?, 1, ?)`).run(day, SERIES);
  const stored = () =>
    (db.prepare(`SELECT date FROM fx_rates WHERE source = ? ORDER BY date`).all(SERIES) as { date: string }[]).map((r) => r.date);
  const newRun = (state: GlobalSyncStateFile = {}) => ({
    errors: [] as SyncStepError[],
    prepared: [] as PreparedSyncStep[],
    records: { state, changes: [], notes: [] } as SyncStepRecords,
  });
  const STALE = ["afp_uno", "fx_pairs", "crypto_eod"] as const;

  afterEach(() => {
    db.prepare(`DELETE FROM fx_rates WHERE source = ?`).run(SERIES);
  });

  it("writes nothing until every source has fetched, then drops the caches once", async () => {
    const { errors, prepared, records } = newRun();
    const days = ["2031-01-06", "2031-01-07", "2031-01-08"];
    for (const [i, source] of STALE.entries()) {
      await prepareSyncStepIfStale(source, STALE, errors, records.state, cl, prepared, async () => () => void put(days[i]!));
    }
    expect(stored()).toEqual([]);
    ensureCacheFresh();
    const epoch = cacheEpoch();

    await writePreparedSyncSteps(prepared, errors, records, cl, { dryRun: false });

    expect(stored()).toEqual(days);
    ensureCacheFresh();
    expect(cacheEpoch()).toBe(epoch + 1);
    expect(errors).toEqual([]);
  });

  it("takes back a throwing source alone: its rows, state, notes and success", async () => {
    const { errors, prepared, records } = newRun({ userForcedStale: ["fx_pairs", "crypto_eod"] });
    await prepareSyncStepIfStale("afp_uno", STALE, errors, records.state, cl, prepared, async () => {
      throw new Error("down");
    });
    await prepareSyncStepIfStale("fx_pairs", STALE, errors, records.state, cl, prepared, async () => () => {
      put("2031-01-06");
      records.state.equityEodLastNySessionYmd = "2031-01-06";
      records.notes.push({ step: "x", message: "stored" });
      ensureCacheFresh();
      throw new Error("bad close");
    });
    await prepareSyncStepIfStale("crypto_eod", STALE, errors, records.state, cl, prepared, async () => () => void put("2031-01-07"));

    await writePreparedSyncSteps(prepared, errors, records, cl, { dryRun: false });

    expect(stored()).toEqual(["2031-01-07"]);
    expect(records.state).toEqual({ userForcedStale: ["fx_pairs"] });
    expect(records.notes).toEqual([]);
    expect(errors.map((e) => e.message)).toEqual(["down", "bad close"]);
    expect(takeSyncStepOutcomes(errors).map((o) => [o.source, o.ok])).toEqual([
      ["afp_uno", false],
      ["fx_pairs", false],
      ["crypto_eod", true],
    ]);
  });

  it("keeps the rows of a source that returns its failure", async () => {
    const { errors, prepared, records } = newRun();
    await prepareSyncStepIfStale("fx_pairs", STALE, errors, records.state, cl, prepared, async () => () => {
      put("2031-01-06");
      return new Error("one pair failed");
    });
    await writePreparedSyncSteps(prepared, errors, records, cl, { dryRun: false });
    expect(stored()).toEqual(["2031-01-06"]);
    expect(errors.map((e) => e.message)).toEqual(["one pair failed"]);
  });

  it("fails every source when the transaction itself ends", async () => {
    const { errors, prepared, records } = newRun();
    await prepareSyncStepIfStale("fx_pairs", STALE, errors, records.state, cl, prepared, async () => () => void put("2031-01-06"));
    await prepareSyncStepIfStale("crypto_eod", STALE, errors, records.state, cl, prepared, async () => () => {
      records.state.equityEodLastCryptoUtcYmd = "2031-01-07";
      db.exec("ROLLBACK");
      throw new Error("disk full");
    });
    await writePreparedSyncSteps(prepared, errors, records, cl, { dryRun: false });
    expect(stored()).toEqual([]);
    expect(records.state).toEqual({});
    expect(takeSyncStepOutcomes(errors).map((o) => o.ok)).toEqual([false, false]);
  });
});
