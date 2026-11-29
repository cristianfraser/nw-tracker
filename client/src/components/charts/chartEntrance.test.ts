import { describe, expect, it } from "vitest";
import { entranceFrameProps, entranceJoinDelayMs, entranceShouldStart, initialEntrancePhase } from "./chartEntrance";

describe("chart entrance", () => {
  it("starts drawn with reduced motion, else waits", () => {
    expect(initialEntrancePhase(true)).toBe("done");
    expect(initialEntrancePhase(false)).toBe("pending");
  });

  it("starts only with real values and an open gate", () => {
    expect(entranceShouldStart("pending", true, true)).toBe(true);
    expect(entranceShouldStart("pending", false, true)).toBe(false);
    // The demo preview's fade-in is not over yet.
    expect(entranceShouldStart("pending", true, false)).toBe(false);
    // Once started or done it never restarts.
    expect(entranceShouldStart("running", true, true)).toBe(false);
    expect(entranceShouldStart("done", true, true)).toBe(false);
  });

  it("marks the frame only while the entrance is pending or running", () => {
    expect(entranceFrameProps("pending", 400).className).toContain("chart-entrance--pending");
    expect(entranceFrameProps("running", 3000).className).toContain("chart-entrance--running");
    expect(entranceFrameProps("running", 3000).style["--chart-entrance-ms"]).toBe("3000ms");
    expect(entranceFrameProps("done", 400).className).toBe("app-chart-frame");
  });

  it("joins a running entrance where it is", () => {
    // A bar remounted 250 ms into the entrance starts its grow 250 ms in.
    expect(entranceJoinDelayMs(1000, 1250)).toBe(-250);
    expect(entranceJoinDelayMs(null, 1250)).toBe(0);
    expect(entranceJoinDelayMs(1000, 990)).toBe(-0);
  });
});
