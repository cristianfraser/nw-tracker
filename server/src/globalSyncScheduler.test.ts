import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const staleSyncSources = vi.fn<() => string[]>(() => []);
const allSyncSourceStatuses = vi.fn(
  () =>
    [] as {
      source?: string;
      status: string;
      next_sync_imminent: boolean;
      next_sync: { ymd: string; hour: number; minute: number; timeZone: "America/Santiago" } | null;
    }[]
);
const runGlobalSyncAll = vi.fn(async () => 0);

vi.mock("./globalSyncStale.js", () => ({
  staleSyncSources: () => staleSyncSources(),
  allSyncSourceStatuses: () => allSyncSourceStatuses(),
}));

vi.mock("./globalSyncAll.js", () => ({
  runGlobalSyncAll: () => runGlobalSyncAll(),
}));

vi.mock("./globalSyncState.js", () => ({
  loadGlobalSyncState: () => ({}),
}));

vi.mock("./rootDotenv.js", () => ({
  loadRootDotenv: () => {},
}));

vi.mock("./chileDate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chileDate.js")>();
  return {
    ...actual,
    chileWallClockNow: () => ({
      ymd: "2026-05-27",
      year: 2026,
      month: 5,
      day: 27,
      hour: 10,
      minute: 0,
      monthKey: "2026-05",
    }),
  };
});

vi.mock("./equityEodSync.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./equityEodSync.js")>();
  return {
    ...actual,
    equityEodNyseSyncDue: vi.fn(() => null as string | null),
    equityNyseEodCaughtUp: vi.fn(() => false),
  };
});

import {
  getGlobalSyncSchedulerSnapshot,
  notifyGlobalSyncScheduler,
  pollIntervalMsForStaleSources,
  startGlobalSyncScheduler,
  stopGlobalSyncScheduler,
} from "./globalSyncScheduler.js";
import { equityEodNyseSyncDue, equityNyseEodCaughtUp } from "./equityEodSync.js";

describe("globalSyncScheduler", () => {
  beforeEach(() => {
    stopGlobalSyncScheduler();
    vi.useFakeTimers({ now: new Date("2026-05-27T14:00:00Z") });
    staleSyncSources.mockReturnValue([]);
    allSyncSourceStatuses.mockReturnValue([]);
    runGlobalSyncAll.mockClear();
    runGlobalSyncAll.mockResolvedValue(0);
    vi.mocked(equityEodNyseSyncDue).mockReturnValue(null);
    vi.mocked(equityNyseEodCaughtUp).mockReturnValue(false);
    process.env.GLOBAL_SYNC_ENABLED = "1";
    process.env.GLOBAL_SYNC_INTERVAL_MS = "60000";
    process.env.GLOBAL_SYNC_NYSE_STALE_INTERVAL_MS = "120000";
  });

  afterEach(() => {
    stopGlobalSyncScheduler();
    vi.useRealTimers();
    delete process.env.GLOBAL_SYNC_INTERVAL_MS;
    delete process.env.GLOBAL_SYNC_NYSE_STALE_INTERVAL_MS;
  });

  it("does not poll on a timer when all sources are fresh", async () => {
    allSyncSourceStatuses.mockReturnValue([
      {
        status: "ok",
        next_sync_imminent: false,
        next_sync: {
          ymd: "2026-05-27",
          hour: 23,
          minute: 55,
          timeZone: "America/Santiago" as const,
        },
      },
    ]);
    startGlobalSyncScheduler();
    await Promise.resolve();
    await Promise.resolve();
    expect(runGlobalSyncAll).not.toHaveBeenCalled();
    expect(getGlobalSyncSchedulerSnapshot().next_check_at).not.toBeNull();
  });

  it("starts polling immediately when a source is stale", async () => {
    staleSyncSources.mockReturnValue(["crypto_eod"]);
    startGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
  });

  it("polls again on interval while still stale", async () => {
    staleSyncSources.mockReturnValue(["crypto_eod"]);
    startGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
  });

  it("stops polling and schedules wake when sources become fresh", async () => {
    staleSyncSources.mockImplementation(() =>
      runGlobalSyncAll.mock.calls.length === 0 ? ["crypto_eod"] : []
    );
    startGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
    // Let the run finish (and find every source fresh) before forgetting its call.
    await vi.advanceTimersByTimeAsync(0);
    runGlobalSyncAll.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runGlobalSyncAll).not.toHaveBeenCalled();
  });

  it("while polling for a stale source, wakes when a fresh source falls due before the next poll", async () => {
    process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
    staleSyncSources.mockReturnValue(["afp_uno"]);
    allSyncSourceStatuses.mockReturnValue([
      { source: "afp_uno", status: "stale", next_sync_imminent: true, next_sync: null },
      {
        source: "stocks_nyse",
        status: "ok",
        next_sync_imminent: false,
        next_sync: { ymd: "2026-05-27", hour: 10, minute: 5, timeZone: "America/Santiago" as const },
      },
    ]);
    startGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
  });

  it("notify starts polling when force-stale while idle", async () => {
    startGlobalSyncScheduler();
    await Promise.resolve();
    expect(runGlobalSyncAll).not.toHaveBeenCalled();
    staleSyncSources.mockReturnValue(["fintual"]);
    notifyGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
  });

  it("uses faster poll interval when NYSE EOD is due but stale", () => {
    process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
    process.env.GLOBAL_SYNC_NYSE_STALE_INTERVAL_MS = "180000";
    startGlobalSyncScheduler();
    expect(pollIntervalMsForStaleSources(["crypto_eod"])).toBe(900_000);
    vi.mocked(equityEodNyseSyncDue).mockReturnValue("2026-06-17");
    expect(pollIntervalMsForStaleSources(["stocks_nyse", "crypto_eod"])).toBe(180_000);
  });

  it("re-asks an unsettled NYSE close at the base interval once the evening's row is on file", () => {
    process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
    process.env.GLOBAL_SYNC_NYSE_STALE_INTERVAL_MS = "180000";
    vi.mocked(equityEodNyseSyncDue).mockReturnValue("2026-06-17");
    vi.mocked(equityNyseEodCaughtUp).mockReturnValue(true);
    expect(pollIntervalMsForStaleSources(["stocks_nyse"])).toBe(900_000);
  });

  it("polls on NYSE stale interval while still stale", async () => {
    vi.mocked(equityEodNyseSyncDue).mockReturnValue("2026-06-17");
    staleSyncSources.mockReturnValue(["stocks_nyse"]);
    startGlobalSyncScheduler();
    await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
    // Let the run finish (and find every source fresh) before forgetting its call.
    await vi.advanceTimersByTimeAsync(0);
    runGlobalSyncAll.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runGlobalSyncAll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
  });

  describe("post-wake handling", () => {
    // Simulates a suspend: wall time jumps while the (faked) monotonic clock does not.
    const suspendFor = (ms: number) => vi.setSystemTime(Date.now() + ms);

    async function startPolling() {
      staleSyncSources.mockReturnValue(["fintual"]);
      startGlobalSyncScheduler();
      await vi.waitFor(() => expect(runGlobalSyncAll).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      runGlobalSyncAll.mockClear();
    }

    it("waits 10 s for the network when the poll fires after a suspend", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      suspendFor(20 * 60_000);
      await vi.advanceTimersByTimeAsync(900_000 - 1);
      expect(runGlobalSyncAll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(runGlobalSyncAll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_001);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
    });

    it("does not wait on an ordinary poll tick", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      await vi.advanceTimersByTimeAsync(900_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
    });

    it("retries after 60 s then 180 s when the post-wake sync fails, then stops", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      runGlobalSyncAll.mockResolvedValue(1);
      suspendFor(20 * 60_000);
      await vi.advanceTimersByTimeAsync(900_000 + 10_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(179_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(3);
      // Budget spent: nothing more until the next regular poll.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(3);
    });

    it("a retry that succeeds ends the sequence", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      runGlobalSyncAll.mockResolvedValueOnce(1).mockResolvedValue(0);
      suspendFor(20 * 60_000);
      await vi.advanceTimersByTimeAsync(900_000 + 10_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
    });

    it("a thrown sync counts as a failure", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      runGlobalSyncAll.mockRejectedValueOnce(new Error("boom")).mockResolvedValue(0);
      suspendFor(20 * 60_000);
      await vi.advanceTimersByTimeAsync(900_000 + 10_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(2);
    });

    it("does not retry a failure that did not follow a wake", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      runGlobalSyncAll.mockResolvedValue(1);
      await vi.advanceTimersByTimeAsync(900_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
    });

    it("covers the fresh-source wake timer firing after a suspend (no poll loop)", async () => {
      allSyncSourceStatuses.mockReturnValue([
        {
          source: "crypto_eod",
          status: "ok",
          next_sync_imminent: false,
          next_sync: { ymd: "2026-05-27", hour: 11, minute: 0, timeZone: "America/Santiago" as const },
        },
      ]);
      startGlobalSyncScheduler();
      await vi.advanceTimersByTimeAsync(0);
      expect(runGlobalSyncAll).not.toHaveBeenCalled();
      // The source falls due; the timer fires late because the machine was asleep.
      staleSyncSources.mockReturnValue(["crypto_eod"]);
      suspendFor(2 * 60 * 60_000);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(runGlobalSyncAll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runGlobalSyncAll).toHaveBeenCalledTimes(1);
    });

    it("stopping during the network wait does not strand the scheduler", async () => {
      process.env.GLOBAL_SYNC_INTERVAL_MS = "900000";
      await startPolling();
      suspendFor(20 * 60_000);
      await vi.advanceTimersByTimeAsync(900_000);
      stopGlobalSyncScheduler();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runGlobalSyncAll).not.toHaveBeenCalled();
    });
  });
});
