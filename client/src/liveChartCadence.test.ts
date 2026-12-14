import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  installLiveChartCadence,
  liveChartClock,
  nextHeldLive,
  onLiveChartRefresh,
  openLiveChartWindow,
  resetLiveChartCadenceForTests,
  WRITE_WINDOW_MIN_MS,
  type HeldLive,
} from "./liveChartCadence";

const CLOSED = { pulse: 0, open: false };

describe("nextHeldLive", () => {
  const a = { n: 1 };
  const b = { n: 2 };
  const held: HeldLive<{ n: number }> = { value: a, key: "month|clp", live: true, pulse: 0 };

  it("holds a price-only change until the clock ticks", () => {
    expect(nextHeldLive(held, b, "month|clp", true, CLOSED)).toBe(held);
    expect(nextHeldLive(held, b, "month|clp", true, { pulse: 1, open: false })).toEqual({
      value: b,
      key: "month|clp",
      live: true,
      pulse: 1,
    });
  });

  it("takes one change per tick: the one after the tick is held again", () => {
    const afterTick = nextHeldLive(held, b, "month|clp", true, { pulse: 1, open: false });
    expect(nextHeldLive(afterTick, a, "month|clp", true, { pulse: 1, open: false })).toBe(afterTick);
  });

  it("passes a change of the surface's own state, and every change while it loads", () => {
    expect(nextHeldLive(held, b, "year|clp", true, CLOSED).value).toBe(b);
    expect(nextHeldLive(held, b, "month|clp", false, CLOSED).value).toBe(b);
  });

  it("passes every change while a write is being followed", () => {
    const open = { pulse: 0, open: true };
    const first = nextHeldLive(held, b, "month|clp", true, open);
    expect(first.value).toBe(b);
    // The refetch the write caused lands after a price move was already taken.
    expect(nextHeldLive(first, a, "month|clp", true, open).value).toBe(a);
  });

  it("passes the first change after a load, when the held payload was kept on screen meanwhile", () => {
    // A held surface draws the old value while the new range or mode loads: same value, same key.
    const loading = nextHeldLive(held, a, "month|clp", false, CLOSED);
    expect(loading.value).toBe(a);
    expect(nextHeldLive(loading, b, "month|clp", true, CLOSED).value).toBe(b);
  });

  it("keeps the held value when only the key moved, so the next change passes", () => {
    const rekeyed = nextHeldLive(held, a, "year|clp", true, CLOSED);
    expect(rekeyed).toEqual({ value: a, key: "year|clp", live: true, pulse: 0 });
    expect(nextHeldLive(held, a, "month|clp", true, CLOSED)).toBe(held);
  });
});

describe("the charts' clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLiveChartCadenceForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetLiveChartCadenceForTests();
  });

  it("a write opens the window until the queries are idle, never before its minimum", async () => {
    const queryClient = new QueryClient();
    installLiveChartCadence(queryClient);
    let release = (): void => {};
    openLiveChartWindow();
    // The refetch the write causes starts after the signal.
    void queryClient.fetchQuery({
      queryKey: ["slow"],
      queryFn: () => new Promise<number>((resolve) => (release = () => resolve(1))),
    });
    expect(liveChartClock().open).toBe(true);
    await vi.advanceTimersByTimeAsync(WRITE_WINDOW_MIN_MS + 2_000);
    expect(liveChartClock().open).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(liveChartClock().open).toBe(false);
  });

  it("a second write while open restarts the minimum", async () => {
    openLiveChartWindow();
    await vi.advanceTimersByTimeAsync(WRITE_WINDOW_MIN_MS - 1_000);
    openLiveChartWindow();
    await vi.advanceTimersByTimeAsync(WRITE_WINDOW_MIN_MS - 1_000);
    expect(liveChartClock().open).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(liveChartClock().open).toBe(false);
  });

  it("this tab's own successful mutation opens the window", async () => {
    const queryClient = new QueryClient();
    installLiveChartCadence(queryClient);
    await queryClient
      .getMutationCache()
      .build(queryClient, { mutationFn: () => Promise.resolve(1) })
      .execute(undefined);
    expect(liveChartClock().open).toBe(true);
  });

  it("tells the deferred chart queries when a window opens, once per opening", async () => {
    const refresh = vi.fn();
    onLiveChartRefresh(refresh);
    openLiveChartWindow();
    expect(refresh).toHaveBeenCalledTimes(1);
    // Already open: no new refresh.
    openLiveChartWindow();
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WRITE_WINDOW_MIN_MS + 1_000);
    expect(liveChartClock().open).toBe(false);
    openLiveChartWindow();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
