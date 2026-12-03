import type { IngestRunProgress, IngestRunShape } from "nw-tracker-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRunStateReporter } from "./runStateReporter.js";

/** The reporter sends the shape first, then the newest progress at most every interval, one request at a time. */

const units = [{ id: "a", label: "A", stage: "start" as const, after: [] }];
const snap = (n: number): Omit<IngestRunProgress, "seq"> => ({
  units: [{ id: "a", state: "running" }],
  steps: Array.from({ length: n }, (_, i) => ({ label: `s${i}`, ok: true, seconds: 0, unit: "a" })),
  running: [],
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function harness(shapeFails = false) {
  const sent: (["shape", IngestRunShape] | ["progress", IngestRunProgress])[] = [];
  const logs: string[] = [];
  const r = createRunStateReporter({
    runId: 7,
    intervalMs: 2_000,
    sendShape: async (s) => {
      sent.push(["shape", s]);
      if (shapeFails) throw new Error("down");
    },
    sendProgress: async (p) => {
      sent.push(["progress", p]);
    },
    log: (m) => logs.push(m),
  });
  return { r, sent, logs };
}

describe("createRunStateReporter", () => {
  it("sends the shape, then the latest snapshot at most every interval with a growing seq", async () => {
    const { r, sent } = harness();
    r.shape(units);
    r.progress(snap(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map(([k]) => k)).toEqual(["shape", "progress"]);
    r.progress(snap(1));
    r.progress(snap(2));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(3);
    const [, last] = sent[2] as ["progress", IngestRunProgress];
    expect([last.seq, last.steps.length]).toEqual([1, 2]);
    await r.stop();
  });

  it("drops progress when the shape did not get through, and sends nothing after stop", async () => {
    const { r, sent, logs } = harness(true);
    r.shape(units);
    r.progress(snap(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.map(([k]) => k)).toEqual(["shape"]);
    expect(logs.join("\n")).toMatch(/run 7: shape not delivered — down/);
    await r.stop();
    r.progress(snap(2));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
  });
});
