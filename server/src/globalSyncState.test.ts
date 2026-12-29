import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fintualValuationStateFingerprint, loadGlobalSyncState, saveGlobalSyncState, saveGlobalSyncStateChanges, type GlobalSyncStateFile } from "./globalSyncState.js";

describe("fintualValuationStateFingerprint", () => {
  const base: GlobalSyncStateFile = {
    fintualLastAppliedPublishYmd: "2026-10-30",
    fintualLastAppliedSig: "a",
    fintualLastCheckSig: "a",
    fintualLastCheckYmd: "2026-11-02",
    fintualLastPublishYmd: "2026-10-30",
  };

  it("changes when the evening poll settles the day without writing a row", () => {
    expect(fintualValuationStateFingerprint({ ...base, fintualEveningSettledYmd: "2026-11-02" })).not.toBe(
      fintualValuationStateFingerprint(base)
    );
  });

  it("changes when a poll reads a new goals NAV", () => {
    expect(fintualValuationStateFingerprint({ ...base, fintualLastCheckSig: "b" })).not.toBe(
      fintualValuationStateFingerprint(base)
    );
  });

  it("ignores fields valuation does not read", () => {
    expect(
      fintualValuationStateFingerprint({ ...base, fintualOfficialSerieLastCheckedAt: "2026-11-02T15:00:00Z" })
    ).toBe(fintualValuationStateFingerprint(base));
  });
});

describe("saveGlobalSyncStateChanges", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps what another writer saved while the run went on, and saves only what the run changed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-sync-state-"));
    vi.stubEnv("NW_TRACKER_SYNC_FILES_DIR", dir);
    try {
      saveGlobalSyncState({ sbifUfMonth: "2030-01", sbifUsdLastErrorAt: "x", fintualLastCheckSig: "old", userForcedStale: ["fintual", "afp_uno"] });
      const before = loadGlobalSyncState();
      const run = loadGlobalSyncState();
      // The goals arrive meanwhile.
      saveGlobalSyncState({ ...loadGlobalSyncState(), fintualLastCheckSig: "new", fintualEveningSettledYmd: "2030-01-16", userForcedStale: ["afp_uno"] });
      run.sbifUfMonth = "2030-02";
      delete run.sbifUsdLastErrorAt;
      run.userForcedStale = ["fintual"];
      saveGlobalSyncStateChanges(before, run);
      expect(loadGlobalSyncState()).toEqual({ sbifUfMonth: "2030-02", fintualLastCheckSig: "new", fintualEveningSettledYmd: "2030-01-16" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
